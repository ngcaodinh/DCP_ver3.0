import mongoose from 'mongoose';
import { TreasuryIncomingCheckpointModel, TreasuryIncomingCheckpointPageModel, type TreasuryIncomingCheckpoint, type TreasuryIncomingCheckpointPage } from '../models/treasuryReconciliationCheckpointModel';
import { ApplicationError } from '../utils/applicationError';
import { getTreasuryIncomingCheckpoint, type TreasuryCheckpointLease } from './treasuryIncomingCheckpoint.service';
import { readTreasuryChainSnapshot } from './treasuryChainSnapshot.service';

const MINT_GROUP_SIZE = 25;

/**
 * Kiểm một nhóm nguồn đã lưu, cùng mốc chain; không giữ transaction trong lúc gọi RPC.
 * Checkpoint cũ chưa có tiến độ mint phải được đóng/tạo lại theo vòng đời run, không suy đoán cursor.
 */
export async function advanceTreasuryMintCheckpoint(lease: TreasuryCheckpointLease, deadlineAt = Date.now() + 45000): Promise<TreasuryIncomingCheckpoint> {
  if (!Number.isSafeInteger(deadlineAt) || deadlineAt <= Date.now()) throw new ApplicationError('Đã hết thời gian kiểm mint.', 503, 'TRANSACTION_TIMEOUT');
  const before = await getTreasuryIncomingCheckpoint(lease.runId);
  if (before.leaseId !== lease.leaseId || before.fencingToken !== lease.fencingToken) throw new ApplicationError('Worker không còn giữ lease checkpoint.', 409, 'CONFLICT');
  if (['MINT_COMPLETE', 'PAYOUT', 'PAYOUT_COMPLETE'].includes(before.phase)) return before;
  const progress = before.mint;
  if (!['INCOMING_COMPLETE', 'MINT'].includes(before.phase) || before.cursor?.phase !== 'DONE'
    || !Number.isSafeInteger(before.incomingPageCount) || before.incomingPageCount < 1 || !progress
    || !Number.isSafeInteger(progress.pageOrdinal) || progress.pageOrdinal < 0 || progress.pageOrdinal >= before.incomingPageCount
    || !Number.isSafeInteger(progress.offset) || progress.offset < 0 || progress.offset % MINT_GROUP_SIZE !== 0) {
    throw new ApplicationError('Chưa đủ trang nguồn hoặc tiến độ mint không hợp lệ.', 409, 'PAYOUT_UNVERIFIED');
  }
  const page = await TreasuryIncomingCheckpointPageModel.findOne({ runId: before.runId, ordinal: progress.pageOrdinal }).lean<TreasuryIncomingCheckpointPage>().exec();
  if (!page || !Array.isArray(page.result.mintSources) || page.result.mintSources.length > 250
    || (page.result.done !== (progress.pageOrdinal === before.incomingPageCount - 1))
    || (progress.offset > 0 && progress.offset >= page.result.mintSources.length)
    || (page.mintChecks?.length ?? 0) !== progress.offset / MINT_GROUP_SIZE) {
    throw new ApplicationError('Trang nguồn bị thiếu hoặc không khớp tiến độ mint.', 409, 'PAYOUT_UNVERIFIED');
  }
  const sources = page.result.mintSources.slice(progress.offset, progress.offset + MINT_GROUP_SIZE);
  const chain = await readTreasuryChainSnapshot(sources, deadlineAt, before.chain);
  if (chain.issues.includes('MINT_READ_DEADLINE') || Date.now() >= deadlineAt) {
    throw new ApplicationError('Chưa kiểm hết nhóm mint trong thời gian cho phép.', 503, 'TRANSACTION_TIMEOUT');
  }
  // Cùng block/hash phải có cùng supply/limit/thời điểm. Không cộng các giá trị tổng giữa nhóm.
  if ((progress.dctSupplyVnd !== null && progress.dctSupplyVnd !== chain.dctSupplyVnd)
    || (progress.vaultLimitVnd !== null && progress.vaultLimitVnd !== chain.vaultLimitVnd)
    || (progress.observedAt !== null && progress.observedAt.getTime() !== chain.observedAt.getTime())) {
    throw new ApplicationError('Dữ liệu tổng tại cùng mốc chain không nhất quán.', 409, 'CHAIN_UNCONFIRMED');
  }
  await getTreasuryIncomingCheckpoint(lease.runId);
  const pageDone = progress.offset + sources.length === page.result.mintSources.length;
  const pageOrdinal = progress.pageOrdinal + (pageDone ? 1 : 0);
  const unmintedDepositsVnd = before.issues.length || before.daoCapitalVnd === null || progress.unmintedDepositsVnd === null || chain.unmintedDepositsVnd === null
    ? null : (BigInt(progress.unmintedDepositsVnd) + BigInt(chain.unmintedDepositsVnd)).toString();
  const next = { pageOrdinal, offset: pageDone ? 0 : progress.offset + sources.length, unmintedDepositsVnd,
    dctSupplyVnd: chain.dctSupplyVnd, vaultLimitVnd: chain.vaultLimitVnd, observedAt: chain.observedAt,
    issues: [...new Set([...progress.issues, ...chain.issues])].sort() };
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const updated = await TreasuryIncomingCheckpointModel.updateOne({ ...lease, active: true, revision: before.revision,
        phase: before.phase, bindingKey: before.bindingKey, $expr: { $gt: ['$leaseExpiresAt', '$$NOW'] } }, {
        $set: { mint: next, phase: pageOrdinal === before.incomingPageCount ? 'MINT_COMPLETE' : 'MINT' }, $inc: { revision: 1 }
      }, { session, runValidators: true }).exec();
      if (updated.modifiedCount !== 1) throw new ApplicationError('Lease hoặc nhóm mint đã được xử lý.', 409, 'CONFLICT');
      const recorded = await TreasuryIncomingCheckpointPageModel.updateOne({ runId: before.runId, ordinal: progress.pageOrdinal,
        'mintChecks.offset': { $ne: progress.offset }, result: page.result }, {
        $push: { mintChecks: { offset: progress.offset, count: sources.length, unmintedDepositsVnd: chain.unmintedDepositsVnd, issues: chain.issues } }
      }, { session, runValidators: true }).exec();
      if (recorded.modifiedCount !== 1) throw new ApplicationError('Trang nguồn đã thay đổi trong lúc kiểm mint.', 409, 'CONFLICT');
    }, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' }, readPreference: 'primary' });
  } finally { await session.endSession(); }
  return getTreasuryIncomingCheckpoint(lease.runId);
}
