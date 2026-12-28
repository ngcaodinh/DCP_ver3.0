import mongoose, { type ClientSession } from 'mongoose';
import { id } from 'ethers';
import { getPayosBankCode } from '../config/payosBankCodes';
import { DisbursementMongoModel, type DisbursementRecord } from '../models/disbursementModel';
import { EmergencyDisbursementMongoModel, type EmergencyDisbursementRecord } from '../models/emergencyDisbursementModel';
import { EMERGENCY_EXECUTION_COLLECTION, type EmergencyExecutionRecord } from '../models/emergencyExecutionModel';
import { EMERGENCY_VENDOR_COLLECTION, type EmergencyVendorRecord } from '../models/emergencyVendorModel';
import { ApplicationError } from '../utils/applicationError';
import { emergencyVendorCommitment } from '../utils/emergencyEvidenceCommitment';
import { getPayosTransferStatusByReferenceId, inspectPayosEmergencyTransfer } from './payosService';

interface FeeRequestIdentity {
  disbursementRequestId: string;
  providerTransferId: string;
  approvedAmountVnd: string;
  organizationOwnerId: string;
  organizationTreasuryAccountHash: string;
  systemTreasuryAccountHash: string;
}

interface FeeRequestBinding {
  commitment: string;
  payment: { requestId: string; amountVnd: number; bankCode: string; bankAccountNumber: string };
}

/** Đọc tuple từ hồ sơ thật; ID trùng giữa hai luồng hoặc sai chủ tiền đều bị từ chối. */
async function readFeeRequestBinding(input: FeeRequestIdentity, session?: ClientSession): Promise<FeeRequestBinding> {
  const treasuryAccount = process.env.PAYOS_TREASURY_ACCOUNT_NUMBER?.trim();
  if (!treasuryAccount) throw new ApplicationError('Chưa cấu hình tài khoản nguồn phí.', 503, 'SIGNING_UNAVAILABLE');
  const accountHash = id(treasuryAccount);
  if (input.organizationTreasuryAccountHash !== accountHash || input.systemTreasuryAccountHash !== accountHash) {
    throw new ApplicationError('Chứng từ phí không thuộc tài khoản nền tảng.', 409, 'CONFLICT');
  }
  // Hai truy vấn cần cùng session; không chạy song song trong Mongo transaction.
  const normal = await DisbursementMongoModel.findOne({ requestId: input.disbursementRequestId })
    .select('requestId organizationId amount beneficiaryBankAccount transferIdempotencyKey payosTransferAttemptCount chainId executorAddress onChainRequestId status')
    .session(session ?? null).lean<Pick<DisbursementRecord, 'requestId' | 'organizationId' | 'amount' | 'beneficiaryBankAccount'
      | 'transferIdempotencyKey' | 'payosTransferAttemptCount' | 'chainId' | 'executorAddress' | 'onChainRequestId' | 'status'>>().exec();
  const emergency = await EmergencyDisbursementMongoModel.findOne({ emergencyRequestId: input.disbursementRequestId })
    .select('emergencyRequestId createdBy amount vendorId projectId status')
    .session(session ?? null).lean<Pick<EmergencyDisbursementRecord, 'emergencyRequestId' | 'createdBy' | 'amount' | 'vendorId' | 'projectId' | 'status'>>().exec();
  if (Boolean(normal) === Boolean(emergency)) {
    throw new ApplicationError('Không xác định được duy nhất hồ sơ giải ngân của phí.', 409, 'CONFLICT');
  }

  let ownerId: string;
  let payment: FeeRequestBinding['payment'];
  let chainBinding: unknown[];
  if (normal) {
    if (!['APPROVED', 'EXECUTING', 'COMPLETED'].includes(normal.status) || !normal.executorAddress || !normal.chainId || !Number.isSafeInteger(normal.onChainRequestId) || normal.onChainRequestId <= 0
      || (!normal.transferIdempotencyKey && !(normal.payosTransferAttemptCount > 0))) {
      throw new ApplicationError('Hồ sơ chưa có liên kết Executor hoặc ý định chi.', 409, 'CONFLICT');
    }
    ownerId = normal.organizationId;
    payment = { requestId: normal.requestId, amountVnd: normal.amount,
      bankCode: getPayosBankCode(normal.beneficiaryBankAccount?.bankName), bankAccountNumber: normal.beneficiaryBankAccount?.bankAccountNumber };
    chainBinding = ['NORMAL', normal.chainId, normal.executorAddress, normal.onChainRequestId];
  } else {
    const record = emergency!;
    const execution = await mongoose.connection.collection<EmergencyExecutionRecord>(EMERGENCY_EXECUTION_COLLECTION)
      .findOne({ emergencyRequestId: record.emergencyRequestId }, { session, projection: {
        chainId: 1, vaultAddress: 1, onChainRequestId: 1, vendorRef: 1, payoutStartedAt: 1, approvalTransactionHash: 1
      } });
    const vendor = await mongoose.connection.collection<EmergencyVendorRecord>(EMERGENCY_VENDOR_COLLECTION)
      .findOne({ vendorId: record.vendorId }, { session, projection: {
        vendorId: 1, bankCode: 1, bankAccountNumber: 1, accountHolderName: 1, taxIdentificationNumber: 1
      } });
    if (!['APPROVED', 'PAID'].includes(record.status) || !execution?.payoutStartedAt || !execution.approvalTransactionHash || !vendor
      || emergencyVendorCommitment(record.emergencyRequestId, vendor) !== execution.vendorRef) {
      throw new ApplicationError('Hồ sơ CERF chưa có ý định chi hoặc vendor không khớp commitment.', 409, 'CONFLICT');
    }
    ownerId = record.createdBy;
    payment = { requestId: `CERF-${record.emergencyRequestId}`, amountVnd: record.amount,
      bankCode: vendor.bankCode, bankAccountNumber: vendor.bankAccountNumber };
    chainBinding = ['CERF', execution.chainId, execution.vaultAddress, execution.onChainRequestId, execution.vendorRef, record.projectId];
  }
  if (ownerId !== input.organizationOwnerId || !Number.isSafeInteger(payment.amountVnd) || payment.amountVnd <= 0
    || String(payment.amountVnd) !== input.approvedAmountVnd || !payment.bankCode || !payment.bankAccountNumber) {
    throw new ApplicationError('Chủ tiền, tiền gốc hoặc tài khoản nhận không khớp hồ sơ.', 409, 'CONFLICT');
  }
  return { payment, commitment: id(JSON.stringify([accountHash, ownerId, payment, chainBinding])) };
}

/** GET xác minh giao dịch gốc trước transaction; không suy diễn phí đã thu từ trạng thái payout. */
export async function verifyOperatingFeeRequestBinding(input: FeeRequestIdentity): Promise<string> {
  const binding = await readFeeRequestBinding(input);
  try {
    const snapshot = await getPayosTransferStatusByReferenceId(binding.payment.requestId);
    if (!snapshot.found) throw new Error('Không có payout.');
    const verified = inspectPayosEmergencyTransfer(snapshot.rawPayload, binding.payment);
    if (verified.providerTransactionId !== input.providerTransferId) throw new Error('Mã giao dịch không khớp.');
  } catch {
    // Không trả raw provider response hoặc thông tin tài khoản ra webhook.
    throw new ApplicationError('Chưa xác minh được giao dịch ngân hàng gốc của phí.', 409, 'PAYOUT_UNVERIFIED');
  }
  return binding.commitment;
}

/** Kiểm lại binding trong mỗi lần retry transaction, không dùng tuple cũ nếu hồ sơ đã đổi khi chờ GET. */
export async function assertOperatingFeeRequestBinding(input: FeeRequestIdentity, commitment: string, session: ClientSession): Promise<void> {
  if ((await readFeeRequestBinding(input, session)).commitment !== commitment) {
    throw new ApplicationError('Hồ sơ giải ngân thay đổi trong lúc xác minh phí.', 409, 'CONFLICT');
  }
}
