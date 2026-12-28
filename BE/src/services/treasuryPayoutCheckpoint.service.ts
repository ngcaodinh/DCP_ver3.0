import mongoose from 'mongoose';
import { TreasuryIncomingCheckpointModel, TreasuryPayoutCheckpointPageModel, TreasuryPayoutSeenSourceModel,
  type TreasuryIncomingCheckpoint, type TreasuryPayoutSeenSource } from '../models/treasuryReconciliationCheckpointModel';
import { ApplicationError } from '../utils/applicationError';
import { getTreasuryIncomingCheckpoint, type TreasuryCheckpointLease } from './treasuryIncomingCheckpoint.service';
import { TreasuryMongoSnapshotReader } from './treasuryMongoSnapshot.service';
import { readTreasuryPayoutPage } from './treasuryPayoutPage.service';

/**
 * Đọc trang tiền ra ngoài transaction; commit cursor/tổng/trang và mã đã nhận trong cùng transaction majority.
 * Mã ngân hàng hoặc nguồn xuất hiện lần hai làm tổng null, giữ nguyên bản ghi nhận đầu và lưu cả trang để đối soát.
 */
export async function advanceTreasuryPayoutCheckpoint(lease: TreasuryCheckpointLease, deadlineAt = Date.now() + 45000): Promise<TreasuryIncomingCheckpoint> {
  if (!Number.isSafeInteger(deadlineAt) || deadlineAt <= Date.now()) throw new ApplicationError('Đã hết thời gian đọc tiền ra.', 503, 'TRANSACTION_TIMEOUT');
  const before = await getTreasuryIncomingCheckpoint(lease.runId);
  if (before.leaseId !== lease.leaseId || before.fencingToken !== lease.fencingToken) throw new ApplicationError('Worker không còn giữ lease checkpoint.', 409, 'CONFLICT');
  if (before.phase === 'PAYOUT_COMPLETE') return before;
  const progress = before.payout;
  if (!['MINT_COMPLETE', 'PAYOUT'].includes(before.phase) || before.cursor?.phase !== 'DONE'
    || before.mint?.pageOrdinal !== before.incomingPageCount || !progress
    || !Number.isSafeInteger(progress.pageCount) || progress.pageCount < 0
    || (progress.pageCount === 0 ? progress.cursor !== null : !progress.cursor || progress.cursor.phase === 'DONE')) {
    throw new ApplicationError('Chưa đủ các pha trước hoặc tiến độ tiền ra không hợp lệ.', 409, 'PAYOUT_UNVERIFIED');
  }
  const reader = await TreasuryMongoSnapshotReader.open({ anchor: before.mongo });
  let page;
  try { page = await readTreasuryPayoutPage(before.chain, reader, progress.cursor ?? undefined, deadlineAt); }
  finally { await reader.close(); }
  if (page.issues.includes('PAYOUT_READ_DEADLINE') || Date.now() >= deadlineAt) {
    throw new ApplicationError('Chưa đọc hết trang tiền ra trong thời gian cho phép.', 503, 'TRANSACTION_TIMEOUT');
  }
  await getTreasuryIncomingCheckpoint(lease.runId);
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const seen = page.transfers.length ? await TreasuryPayoutSeenSourceModel.find({ runId: before.runId, $or: [
        { providerKey: { $in: page.transfers.map(transfer => transfer.providerKey) } },
        { sourceKey: { $in: page.transfers.map(transfer => transfer.sourceKey) } }
      ] }).session(session).maxTimeMS(5000).limit(51).lean<TreasuryPayoutSeenSource[]>().exec() : [];
      if (seen.length > 50) throw new ApplicationError('Sổ nguồn tiền ra có khóa trùng.', 409, 'PAYOUT_UNVERIFIED');
      const providerKeys = new Set(seen.map(source => source.providerKey));
      const sourceKeys = new Set(seen.map(source => source.sourceKey));
      const issues = new Set([...progress.issues, ...page.issues]);
      const additions: TreasuryPayoutSeenSource[] = [];
      for (const transfer of page.transfers) {
        if (providerKeys.has(transfer.providerKey) || sourceKeys.has(transfer.sourceKey)) { issues.add('PAYOUT_DUPLICATE_SOURCE'); continue; }
        providerKeys.add(transfer.providerKey); sourceKeys.add(transfer.sourceKey);
        additions.push({ ...transfer, runId: before.runId, ordinal: progress.pageCount });
      }
      const unfinalizedPayoutsVnd = issues.size || progress.unfinalizedPayoutsVnd === null || page.unfinalizedPayoutsVnd === null ? null
        : (BigInt(progress.unfinalizedPayoutsVnd) + BigInt(page.unfinalizedPayoutsVnd)).toString();
      const next = { cursor: page.nextCursor, pageCount: progress.pageCount + 1,
        sourceCount: progress.sourceCount + page.sourceCount, scannedCount: progress.scannedCount + page.scannedCount,
        unfinalizedPayoutsVnd, issues: [...issues].sort(),
        observedFromAt: new Date(Math.min(progress.observedFromAt?.getTime() ?? page.startedAt.getTime(), page.startedAt.getTime())),
        observedToAt: new Date(Math.max(progress.observedToAt?.getTime() ?? page.observedAt.getTime(), page.observedAt.getTime())) };
      const updated = await TreasuryIncomingCheckpointModel.updateOne({ ...lease, active: true, revision: before.revision,
        phase: before.phase, bindingKey: before.bindingKey, $expr: { $gt: ['$leaseExpiresAt', '$$NOW'] } }, {
        $set: { payout: next, phase: page.done ? 'PAYOUT_COMPLETE' : 'PAYOUT' }, $inc: { revision: 1 }
      }, { session, runValidators: true }).exec();
      if (updated.modifiedCount !== 1) throw new ApplicationError('Lease hoặc trang tiền ra đã thay đổi.', 409, 'CONFLICT');
      if (additions.length) await TreasuryPayoutSeenSourceModel.insertMany(additions, { session });
      await TreasuryPayoutCheckpointPageModel.create([{ runId: before.runId, ordinal: progress.pageCount,
        inputCursor: progress.cursor, result: page }], { session });
    }, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' }, readPreference: 'primary' });
  } finally { await session.endSession(); }
  return getTreasuryIncomingCheckpoint(lease.runId);
}
