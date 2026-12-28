import mongoose from 'mongoose';
import { findUserById } from '../models/authModel';
import { DisbursementMongoModel } from '../models/disbursementModel';
import { EmergencyDisbursementMongoModel } from '../models/emergencyDisbursementModel';
import { OperatingFeeEvidenceModel, OperatingFeeLedgerAccountModel, type OperatingFeeEvidenceRecord,
  type OperatingFeeLedgerAccountRecord } from '../models/operatingFeeEvidenceModel';
import { allocateDisbursementTransferFee, allocateDisbursementTransferFeeRefund } from '../utils/disbursementTransferFee';
import { ApplicationError } from '../utils/applicationError';

interface FeeOwnerSummary { chargedVnd: string; refundedVnd: string; netVnd: string; }
export interface OperatingFeeSummary {
  requestId: string;
  status: 'UNVERIFIED' | 'RECORDED';
  actualFeeVnd: string | null;
  refundedFeeVnd: string | null;
  organization: FeeOwnerSummary | null;
  system: FeeOwnerSummary | null;
}

/** Lỗi sổ không được biến thành phí 0 hoặc trả một phần số liệu có vẻ đã khớp. */
function inconsistentLedger(): ApplicationError {
  return new ApplicationError('Sổ phí chưa đủ dữ liệu nhất quán; cần đối soát.', 409, 'FEE_LEDGER_INCONSISTENT');
}

/** Chỉ trả tổng phí của hồ sơ thuộc tổ chức hoặc admin; đọc cùng snapshot để không trộn trước/sau hoàn. */
export async function getOperatingFeeSummary(userId: string, requestId: string): Promise<OperatingFeeSummary> {
  if (typeof requestId !== 'string' || !requestId || requestId.length > 200 || requestId.trim() !== requestId) {
    throw new ApplicationError('Mã hồ sơ không hợp lệ.', 400, 'VALIDATION_ERROR');
  }
  const user = await findUserById(userId);
  if (!user || user.accountStatus !== 'ACTIVE' || user.isSybil || !['admin', 'organizations'].includes(user.role)) {
    throw new ApplicationError('Không có quyền xem sổ phí.', 403, 'FORBIDDEN');
  }
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(async () => {
      // Thao tác trong session phải tuần tự; lấy tối thiểu thông tin để kiểm ownership.
      const normal = await DisbursementMongoModel.findOne({ requestId }).select('organizationId amount')
        .session(session).lean<{ organizationId: string; amount: number }>().exec();
      const emergency = await EmergencyDisbursementMongoModel.findOne({ emergencyRequestId: requestId }).select('createdBy amount')
        .session(session).lean<{ createdBy: string; amount: number }>().exec();
      if (Boolean(normal) === Boolean(emergency)) {
        throw new ApplicationError('Không tìm thấy duy nhất hồ sơ giải ngân.', 404, 'NOT_FOUND');
      }
      const ownerId = normal?.organizationId ?? emergency!.createdBy;
      if (user.role !== 'admin' && user.id !== ownerId) {
        throw new ApplicationError('Không tìm thấy hồ sơ thuộc tổ chức này.', 404, 'NOT_FOUND');
      }
      const principal = normal?.amount ?? emergency!.amount;
      const settlement = await OperatingFeeEvidenceModel.findOne({ disbursementRequestId: requestId, event: 'FEE_SETTLED' })
        .select('approvedAmountVnd actualFeeVnd').session(session)
        .lean<Pick<OperatingFeeEvidenceRecord, 'approvedAmountVnd' | 'actualFeeVnd'>>().exec();
      const accounts = await OperatingFeeLedgerAccountModel.find({ disbursementRequestId: requestId })
        .select('ownerKind ownerId treasuryAccountHash chargedVnd refundedVnd').limit(3).session(session)
        .lean<OperatingFeeLedgerAccountRecord[]>().exec();
      if (!settlement && accounts.length === 0) {
        return { requestId, status: 'UNVERIFIED' as const, actualFeeVnd: null, refundedFeeVnd: null, organization: null, system: null };
      }
      const organization = accounts.find(account => account.ownerKind === 'ORGANIZATION');
      const system = accounts.find(account => account.ownerKind === 'SYSTEM');
      if (!settlement || accounts.length !== 2 || !organization || !system || organization.ownerId !== ownerId
        || system.ownerId !== 'SYSTEM' || !organization.treasuryAccountHash
        || organization.treasuryAccountHash !== system.treasuryAccountHash
        || !Number.isSafeInteger(principal) || String(principal) !== settlement.approvedAmountVnd) throw inconsistentLedger();
      try {
        const allocation = allocateDisbursementTransferFee(settlement.approvedAmountVnd, settlement.actualFeeVnd);
        if (organization.chargedVnd !== allocation.organizationFeeVnd || system.chargedVnd !== allocation.systemFeeVnd) throw inconsistentLedger();
        // Hàm pure kiểm dạng canonical/uint256 trước khi cộng BigInt; không ép dữ liệu lỗi thành 0.
        allocateDisbursementTransferFeeRefund(settlement.actualFeeVnd, '0', organization.refundedVnd);
        allocateDisbursementTransferFeeRefund(settlement.actualFeeVnd, '0', system.refundedVnd);
        const refundedFeeVnd = (BigInt(organization.refundedVnd) + BigInt(system.refundedVnd)).toString();
        const refund = allocateDisbursementTransferFeeRefund(settlement.actualFeeVnd, '0', refundedFeeVnd);
        if (organization.refundedVnd !== refund.cumulativeOrganizationRefundVnd
          || system.refundedVnd !== refund.cumulativeSystemRefundVnd) throw inconsistentLedger();
        return { requestId, status: 'RECORDED' as const, actualFeeVnd: allocation.actualFeeVnd, refundedFeeVnd,
          organization: { chargedVnd: organization.chargedVnd, refundedVnd: organization.refundedVnd, netVnd: refund.remainingOrganizationFeeVnd },
          system: { chargedVnd: system.chargedVnd, refundedVnd: system.refundedVnd, netVnd: refund.remainingSystemFeeVnd } };
      } catch { throw inconsistentLedger(); }
    }, { readConcern: { level: 'snapshot' } });
  } finally { await session.endSession(); }
}
