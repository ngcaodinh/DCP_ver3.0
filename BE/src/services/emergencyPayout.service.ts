import { Contract, Interface, Wallet, id } from 'ethers';
import { withFinalizerExecutionLock } from './finalizerExecutionLock.service';
import { findEmergencyFinalizationHash } from './emergencyFinalizationRecovery.service';
import { findEmergencyDisbursementById, markEmergencyDisbursementPaid } from '../models/emergencyDisbursementModel';
import { findEmergencyExecution, updateEmergencyExecution, saveEmergencyFinalizationSubmission, clearFailedEmergencyFinalizationSubmission, type EmergencyExecutionRecord } from '../models/emergencyExecutionModel';
import { findEmergencyVendorById } from '../models/emergencyVendorModel';
import { ApplicationError } from '../utils/applicationError';
import { ensureCerfTimeCriticalWindow } from '../utils/cerfPolicy';
import { createPayosTransfer, getPayosTransferStatusByReferenceId, inspectPayosEmergencyTransfer, verifyPayosEmergencyTransfer } from './payosService';
import { EMERGENCY_EXECUTOR_ABI, EMERGENCY_VAULT_ABI, encodeEmergencyTransaction, ensureEmergencyChainUnpaused, ensureEmergencyOperatorRole, getEmergencyChainContext, getEmergencyReceipt, readEmergencyChainRequest, type EmergencyTransactionPayload } from './emergencyChain.service';
import { assertEmergencyChainBinding, computeEmergencyVendorReference, getAuthorizedEmergencyRecord, getEmergencyGovernanceWallet } from './emergencyWorkflow.service';
import { ensureEmergencyDisasterEligibility, isEmergencyVendorEligible } from './emergencyDisbursement.service';
import { claimEmergencyPayoutWithOperatingFees } from './operatingFeeReservation.service';

/** Chuyển mã ngân hàng sang uint256 ổn định; không sinh mã giả theo thời gian khi thiếu bằng chứng. */
export function emergencyProviderTransactionId(value: string): bigint {
  if (!value.trim()) throw new ApplicationError('Thiếu mã giao dịch ngân hàng.', 409, 'PAYOUT_UNVERIFIED');
  const result = /^\d+$/.test(value) ? BigInt(value) : BigInt(id(value));
  if (result <= 0n || result >= 2n ** 256n) throw new ApplicationError('Mã giao dịch ngân hàng không hợp lệ.', 409, 'PAYOUT_UNVERIFIED');
  return result;
}

/** Đối soát request, event duyệt và whitelist trước mọi lần tương tác tiền thật. */
async function getVerifiedPayoutContext(execution: EmergencyExecutionRecord) {
  const record = await findEmergencyDisbursementById(execution.emergencyRequestId);
  if (!record || !execution.approvalTransactionHash) throw new ApplicationError('Hồ sơ chưa có giao dịch duyệt xác nhận.', 409, 'APPROVAL_REQUIRED');
  const context = await getEmergencyChainContext();
  const request = await readEmergencyChainRequest(context, execution.onChainRequestId);
  assertEmergencyChainBinding(context, execution, request, record);
  if (request.expired || (!request.approved && !request.executed)) throw new ApplicationError('Khoản ứng chưa được duyệt hoặc đã hủy.', 409, 'APPROVAL_REQUIRED');
  const receipt = await getEmergencyReceipt(context, execution.approvalTransactionHash);
  const abi = new Interface(EMERGENCY_VAULT_ABI);
  const approved = receipt.logs.some(log => {
    if (log.address.toLowerCase() !== context.vaultAddress.toLowerCase()) return false;
    try {
      const parsed = abi.parseLog(log);
      return parsed?.name === 'EmergencyApproved' && String(parsed.args.requestId) === execution.onChainRequestId && String(parsed.args.projectId) === record.projectId && BigInt(parsed.args.amount) === BigInt(record.amount) && String(parsed.args.vendorRef).toLowerCase() === execution.vendorRef.toLowerCase();
    } catch { return false; }
  });
  const vendor = await findEmergencyVendorById(record.vendorId);
  if (!approved || !vendor || await computeEmergencyVendorReference(record) !== execution.vendorRef) throw new ApplicationError('Event hoặc nhà cung cấp không khớp khoản đã duyệt.', 409, 'PAYOUT_UNVERIFIED');
  const payment = { requestId: `CERF-${record.emergencyRequestId}`, amountVnd: record.amount, bankCode: vendor.bankCode, bankAccountNumber: vendor.bankAccountNumber };
  return { record, context, request, vendor, payment };
}

/** Chỉ tạo lệnh lần đầu; khóa hủy chặn dispatch nhưng vẫn GET để phát hiện giao dịch ngân hàng bất thường. */
export async function reconcileEmergencyPayout(execution: EmergencyExecutionRecord): Promise<void> {
  await updateEmergencyExecution(execution.emergencyRequestId, {});
  const { record, context, request, vendor, payment } = await getVerifiedPayoutContext(execution);
  const snapshot = await getPayosTransferStatusByReferenceId(payment.requestId);
  if (snapshot.found) {
    const verified = inspectPayosEmergencyTransfer(snapshot.rawPayload, payment);
    if (verified.transferStatus === 'SUCCESS') {
      await updateEmergencyExecution(execution.emergencyRequestId, { payoutStatus: 'SUCCESS', providerTransactionId: verified.providerTransactionId });
    } else {
      await updateEmergencyExecution(execution.emergencyRequestId, { payoutStatus: verified.transferStatus });
    }
    return;
  }
  if (execution.payoutStartedAt || execution.cancellation || request.executed) return;
  ensureCerfTimeCriticalWindow(record.timeCriticalAt);
  await ensureEmergencyChainUnpaused(context);
  if (!isEmergencyVendorEligible(vendor)) throw new ApplicationError('Nhà cung cấp không còn đủ điều kiện nhận tiền.', 409, 'VENDOR_INELIGIBLE');
  await ensureEmergencyDisasterEligibility(record);
  // Không chiếm lệnh chi mới nếu cửa sổ cứu sinh đóng trong lúc chờ GDACS hoặc RPC.
  ensureCerfTimeCriticalWindow(record.timeCriticalAt);
  if (!await claimEmergencyPayoutWithOperatingFees(execution.emergencyRequestId, record.createdBy)) return;
  // Claim được lưu trước POST: nếu tiến trình chết hoặc timeout, không được tự phát POST mới với khóa khác.
  await createPayosTransfer({ ...payment, accountHolderName: vendor.accountHolderName, description: 'Chi cuu tro khan cap', idempotencyKey: payment.requestId });
}

/** Chỉ cấp giao dịch finalize sau khi GET PayOS xác nhận khoản chi đúng người nhận và đúng số tiền. */
export async function prepareEmergencyFinalization(userId: string, emergencyRequestId: string): Promise<EmergencyTransactionPayload> {
  const { user } = await getAuthorizedEmergencyRecord(userId, emergencyRequestId);
  if (user.role !== 'admin') throw new ApplicationError('Chỉ vận hành đối soát được chốt khoản chi.', 403, 'FORBIDDEN');
  const execution = await findEmergencyExecution(emergencyRequestId);
  if (!execution) throw new ApplicationError('Thiếu liên kết blockchain.', 409, 'CONFLICT');
  if (execution.finalizationSubmittedHash && !execution.finalizedTransactionHash) {
    throw new ApplicationError('Đã gửi giao dịch chốt; hãy đối soát hash đang chờ, không ký thêm.', 409, 'CHAIN_UNCONFIRMED');
  }
  const { context, payment } = await getVerifiedPayoutContext(execution);
  await ensureEmergencyOperatorRole(context, getEmergencyGovernanceWallet(user), 'FINALIZER_ROLE');
  const snapshot = await getPayosTransferStatusByReferenceId(payment.requestId);
  const providerTransactionId = verifyPayosEmergencyTransfer(snapshot.rawPayload, payment);
  await updateEmergencyExecution(emergencyRequestId, { payoutStatus: 'SUCCESS', providerTransactionId });
  return encodeEmergencyTransaction(context, 'finalizeEmergencyRequest', [execution.onChainRequestId, emergencyProviderTransactionId(providerTransactionId)]);
}

/** Chốt PAID sau khi cả ngân hàng và receipt finalize được xác minh; hạn hậu kiểm lấy từ khóa của Executor. */
export async function confirmEmergencyFinalization(userId: string, emergencyRequestId: string, transactionHash: string): Promise<void> {
  await getAuthorizedEmergencyRecord(userId, emergencyRequestId);
  await recordEmergencyFinalization(emergencyRequestId, transactionHash);
}

/** Đối chiếu lại cả hai nguồn trước ghi sổ, dùng chung cho xác nhận ví và worker phục hồi. */
async function recordEmergencyFinalization(emergencyRequestId: string, transactionHash: string): Promise<void> {
  const execution = await findEmergencyExecution(emergencyRequestId);
  if (!execution) throw new ApplicationError('Thiếu liên kết blockchain.', 409, 'CONFLICT');
  const { context, request, payment } = await getVerifiedPayoutContext(execution);
  const snapshot = await getPayosTransferStatusByReferenceId(payment.requestId);
  const providerTransactionId = verifyPayosEmergencyTransfer(snapshot.rawPayload, payment);
  const receipt = await getEmergencyReceipt(context, transactionHash);
  const abi = new Interface(EMERGENCY_VAULT_ABI);
  const valid = receipt.logs.some(log => {
    if (log.address.toLowerCase() !== context.vaultAddress.toLowerCase()) return false;
    try {
      const event = abi.parseLog(log);
      return event?.name === 'EmergencyFinalized' && String(event.args.requestId) === execution.onChainRequestId
        && BigInt(event.args.projectId) === request.projectId && BigInt(event.args.amount) === request.amount
        && BigInt(event.args.transactionId) === emergencyProviderTransactionId(providerTransactionId) && String(event.args.vendorRef).toLowerCase() === execution.vendorRef.toLowerCase();
    } catch { return false; }
  });
  if (!valid || !request.executed) throw new ApplicationError('Chưa có giao dịch chốt khớp khoản chuyển ngân hàng.', 409, 'PAYOUT_UNVERIFIED');
  const executorAddress = (await context.executor.getAddress()).toLowerCase();
  const executorAbi = new Interface(EMERGENCY_EXECUTOR_ABI);
  const locks = receipt.logs.flatMap(log => {
    if (log.address.toLowerCase() !== executorAddress) return [];
    try {
      const event = executorAbi.parseLog(log);
      return event?.name === 'EvidenceLockOpened' && BigInt(event.args.projectId) === request.projectId
        && BigInt(event.args.amount) === request.amount ? [BigInt(event.args.lockId)] : [];
    } catch { return []; }
  });
  if (locks.length !== 1) throw new ApplicationError('Thiếu khóa chứng từ đúng khoản ứng trong receipt finalize.', 409, 'PAYOUT_UNVERIFIED');
  const lock = await context.executor.getEvidenceLock(request.projectId, locks[0], { blockTag: receipt.blockNumber }) as { amount: bigint; deadline: bigint };
  if (BigInt(lock.amount) !== request.amount || BigInt(lock.deadline) <= 0n) throw new ApplicationError('Khóa chứng từ không khớp khoản ứng.', 409, 'PAYOUT_UNVERIFIED');
  const block = await receipt.getBlock();
  const paidAt = new Date(block.timestamp * 1000);
  const deadline = new Date(Number(lock.deadline) * 1000);
  if (!await markEmergencyDisbursementPaid(emergencyRequestId, paidAt, deadline)) {
    const current = await findEmergencyDisbursementById(emergencyRequestId);
    if (!current || !['PAID', 'POST_AUDIT_SUBMITTED'].includes(current.status)
      || current.paidAt?.getTime() !== paidAt.getTime() || current.postAuditDeadline?.getTime() !== deadline.getTime()) {
      throw new ApplicationError('Sổ CERF chưa ghi đúng khoản đã chốt; giữ hàng đợi để đối soát.', 409, 'CONFLICT');
    }
  }
  await updateEmergencyExecution(emergencyRequestId, { payoutStatus: 'SUCCESS', providerTransactionId, finalizedTransactionHash: transactionHash, evidenceLockId: locks[0].toString() });
}

/** Tự chốt khoản đã chuyển hoặc phục hồi receipt; không tạo lệnh ngân hàng, không ký thay người duyệt. */
export async function reconcileEmergencyFinalization(execution: EmergencyExecutionRecord): Promise<void> {
  await updateEmergencyExecution(execution.emergencyRequestId, {});
  const { context, payment } = await getVerifiedPayoutContext(execution);
  const snapshot = await getPayosTransferStatusByReferenceId(payment.requestId);
  if (!snapshot.found) return;
  const verified = inspectPayosEmergencyTransfer(snapshot.rawPayload, payment);
  if (verified.transferStatus !== 'SUCCESS') return;
  await updateEmergencyExecution(execution.emergencyRequestId, { payoutStatus: 'SUCCESS', providerTransactionId: verified.providerTransactionId });
  const recoveredHash = await findEmergencyFinalizationHash(context, execution);
  if (recoveredHash) {
    await recordEmergencyFinalization(execution.emergencyRequestId, recoveredHash);
    return;
  }
  const key = process.env.DISBURSEMENT_FINALIZER_PRIVATE_KEY?.trim();
  if (!key) throw new ApplicationError('Chưa cấu hình ví chốt CERF tự động.', 503, 'BLOCKCHAIN_UNAVAILABLE');
  const signer = new Wallet(key, context.provider);
  const [seats] = await context.governance.getSeats() as [string[], bigint[]];
  if (seats.some(seat => seat.toLowerCase() === signer.address.toLowerCase())
    || await context.vault.hasRole(id('REGULATORY_APPROVER_ROLE'), signer.address)) {
    throw new ApplicationError('Ví chốt kỹ thuật không được là người phê duyệt.', 403, 'FORBIDDEN');
  }
  await ensureEmergencyOperatorRole(context, signer.address, 'FINALIZER_ROLE');
  await withFinalizerExecutionLock(context.chainId, signer.address, async assertLease => {
    // Kiểm lại sau khi giữ khóa: tiến trình khác có thể đã chốt trong lúc đọc PayOS.
    const confirmedHash = await findEmergencyFinalizationHash(context, execution);
    if (confirmedHash) { await recordEmergencyFinalization(execution.emergencyRequestId, confirmedHash); return; }
    const current = await findEmergencyExecution(execution.emergencyRequestId);
    if (!current || current.finalizedTransactionHash) return;
    if (current.finalizationSubmittedHash) {
      const receipt = await context.provider.getTransactionReceipt(current.finalizationSubmittedHash);
      if (!receipt) return;
      if (receipt.status === 1) { await recordEmergencyFinalization(execution.emergencyRequestId, current.finalizationSubmittedHash); return; }
      if (receipt.status !== 0 || receipt.to?.toLowerCase() !== context.vaultAddress.toLowerCase()
        || await receipt.confirmations() < context.confirmations
        || (await context.provider.getBlock(receipt.blockNumber))?.hash !== receipt.blockHash) {
        throw new ApplicationError('Receipt lỗi chưa đủ bằng chứng để gửi lại bước chốt.', 409, 'CHAIN_UNCONFIRMED');
      }
      await clearFailedEmergencyFinalizationSubmission(execution.emergencyRequestId, current.finalizationSubmittedHash);
      return;
    }
    await ensureEmergencyChainUnpaused(context);
    await assertLease();
    const writable = context.vault.connect(signer) as Contract;
    const transaction = await writable.finalizeEmergencyRequest(execution.onChainRequestId, emergencyProviderTransactionId(verified.providerTransactionId));
    if (!await saveEmergencyFinalizationSubmission(execution.emergencyRequestId, verified.providerTransactionId, transaction.hash)) {
      throw new ApplicationError('Hash chốt đang cần đối soát; không gửi thêm.', 409, 'CONFLICT');
    }
    // Giới hạn chờ; nếu đã gửi nhưng mất receipt, vòng sau đọc executed/event để phục hồi, không POST PayOS.
    const receipt = await transaction.wait(context.confirmations, 60_000);
    if (!receipt || receipt.status !== 1) throw new ApplicationError('Giao dịch chốt chưa xác nhận thành công.', 409, 'CHAIN_UNCONFIRMED');
    await recordEmergencyFinalization(execution.emergencyRequestId, transaction.hash);
  });
}
