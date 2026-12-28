import { TreasuryIncomingCheckpointModel, type TreasuryIncomingCheckpoint,
  type TreasuryCheckpointInvalidationReason } from '../models/treasuryReconciliationCheckpointModel';
import { ApplicationError } from '../utils/applicationError';
import type { TreasuryChainAnchor } from './treasuryChainSnapshot.service';
import { claimTreasuryCheckpointLease, createTreasuryIncomingCheckpoint, getTreasuryCheckpointScopeKey,
  getTreasuryIncomingCheckpoint, releaseTreasuryCheckpointLease, type TreasuryCheckpointLease } from './treasuryIncomingCheckpoint.service';

/** Giữ chứng từ cũ; chỉ giải phóng scope của run không còn worker giữ lease hợp lệ. */
async function retireAbandonedRun(record: TreasuryIncomingCheckpoint, reason: TreasuryCheckpointInvalidationReason): Promise<void> {
  await TreasuryIncomingCheckpointModel.updateOne({ runId: record.runId, scopeKey: record.scopeKey, active: true,
    revision: record.revision, fencingToken: record.fencingToken, leaseId: record.leaseId,
    $or: [{ leaseId: null }, { $expr: { $lte: ['$leaseExpiresAt', '$$NOW'] } }] }, {
    $set: { active: false, closeReason: reason, leaseId: null, leaseExpiresAt: null },
    $currentDate: { closedAt: true }, $inc: { revision: 1 }
  }, { runValidators: true, writeConcern: { w: 'majority' } }).exec();
}

/**
 * Caller lấy anchor từ bộ đọc chain đã xác minh. Anchor mới chỉ dùng khi chưa có run;
 * run đang mở luôn giữ mốc Mongo/chain cũ. Không tự thay mốc trong tiến độ đã cộng.
 */
export async function acquireTreasuryReconciliationRun(chain: TreasuryChainAnchor): Promise<{
  checkpoint: TreasuryIncomingCheckpoint; lease: TreasuryCheckpointLease;
} | null> {
  const scopeKey = getTreasuryCheckpointScopeKey(chain);
  const findActive = () => TreasuryIncomingCheckpointModel.findOne({ scopeKey, active: true }).maxTimeMS(5000).lean<TreasuryIncomingCheckpoint>().exec();
  let record = await findActive();
  if (!record) {
    try { record = await createTreasuryIncomingCheckpoint(chain); }
    catch (error) {
      if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 11000) throw error;
      // Unique scope phân xử hai process tạo cùng lúc; không nuốt lỗi nếu không có run thắng.
      record = await findActive();
      if (!record) throw error;
    }
  }
  if (getTreasuryCheckpointScopeKey(chain) !== scopeKey) throw new ApplicationError('Phạm vi đối soát đổi khi chọn run.', 409, 'CONFLICT');
  if (record.formatVersion !== 1) {
    await retireAbandonedRun(record, 'CHECKPOINT_INCOMPATIBLE');
    return null;
  }
  try { await getTreasuryIncomingCheckpoint(record.runId); }
  catch (error) {
    if (!(error instanceof ApplicationError) || error.errorCode !== 'PAYOUT_UNVERIFIED') throw error;
    if (getTreasuryCheckpointScopeKey(chain) !== scopeKey) throw error;
    await retireAbandonedRun(record, 'CONFIGURATION_CHANGED');
    return null;
  }
  const lease = await claimTreasuryCheckpointLease(record.runId);
  if (!lease) return null;
  try { return { checkpoint: await getTreasuryIncomingCheckpoint(record.runId), lease }; }
  catch (error) { await releaseTreasuryCheckpointLease(lease); throw error; }
}

/** Chỉ dùng sau bằng chứng reorg/hết lịch sử; lỗi RPC/timeout không phải lý do hủy run. */
export async function invalidateTreasuryReconciliationRun(lease: TreasuryCheckpointLease,
  reason: 'CHAIN_REORG' | 'MONGO_SNAPSHOT_EXPIRED'): Promise<void> {
  if (!['CHAIN_REORG', 'MONGO_SNAPSHOT_EXPIRED'].includes(reason)) throw new ApplicationError('Lý do vô hiệu run không hợp lệ.', 400, 'VALIDATION_ERROR');
  const record = await getTreasuryIncomingCheckpoint(lease.runId);
  const result = await TreasuryIncomingCheckpointModel.updateOne({ ...lease, active: true, revision: record.revision,
    bindingKey: record.bindingKey, $expr: { $gt: ['$leaseExpiresAt', '$$NOW'] } }, {
    $set: { active: false, closeReason: reason, leaseId: null, leaseExpiresAt: null },
    $currentDate: { closedAt: true }, $inc: { revision: 1 }
  }, { runValidators: true, writeConcern: { w: 'majority' } }).exec();
  if (result.modifiedCount !== 1) throw new ApplicationError('Lease hoặc tiến độ run đã thay đổi.', 409, 'CONFLICT');
}
