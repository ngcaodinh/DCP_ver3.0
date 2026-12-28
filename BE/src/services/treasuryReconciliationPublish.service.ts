import { randomUUID } from 'node:crypto';
import { id } from 'ethers';
import mongoose from 'mongoose';
import { TreasuryIncomingCheckpointModel, TreasuryIncomingCheckpointPageModel, TreasuryPayoutCheckpointPageModel,
  type TreasuryIncomingCheckpoint } from '../models/treasuryReconciliationCheckpointModel';
import { TreasuryReconciliationSnapshotModel, TREASURY_SNAPSHOT_MAX_AGE_MS,
  type TreasuryReconciliationSnapshotRecord } from '../models/treasuryReconciliationSnapshotModel';
import { claimTechnicalSignerExecutionLock, releaseTechnicalSignerExecutionLock,
  type TechnicalSignerExecutionLock } from '../models/technicalSignerExecutionLockModel';
import { ApplicationError } from '../utils/applicationError';
import { getTreasuryIncomingCheckpoint, type TreasuryCheckpointLease } from './treasuryIncomingCheckpoint.service';
import { readTreasuryChainSnapshot } from './treasuryChainSnapshot.service';
import { getPayosPayoutAccountBalance } from './payosService';

function assertComplete(run: TreasuryIncomingCheckpoint): void {
  if (run.formatVersion !== 1 || run.phase !== 'PAYOUT_COMPLETE' || run.cursor?.phase !== 'DONE'
    || !Number.isSafeInteger(run.incomingPageCount) || run.incomingPageCount < 1
    || run.mint?.pageOrdinal !== run.incomingPageCount || run.mint.offset !== 0 || !run.mint.observedAt
    || run.payout?.cursor?.phase !== 'DONE' || !Number.isSafeInteger(run.payout.pageCount) || run.payout.pageCount < 2
    || !run.payout.observedFromAt || !run.payout.observedToAt || run.payout.observedFromAt > run.payout.observedToAt) {
    throw new ApplicationError('Chưa đủ tiến độ để công bố đối soát.', 409, 'PAYOUT_UNVERIFIED');
  }
}

/**
 * Chỉ công bố dữ liệu đã đọc đủ pha; thiếu sao kê/phí vẫn INCOMPLETE.
 * Lease run chống sửa tiến độ; fencing theo scope dùng chung với publisher cũ để không ghi đè kết quả mới hơn.
 */
export async function publishTreasuryReconciliationRun(lease: TreasuryCheckpointLease, deadlineAt = Date.now() + 45000): Promise<boolean> {
  if (!Number.isSafeInteger(deadlineAt) || deadlineAt <= Date.now()) throw new ApplicationError('Đã hết thời gian công bố.', 503, 'TRANSACTION_TIMEOUT');
  const run = await getTreasuryIncomingCheckpoint(lease.runId);
  if (run.leaseId !== lease.leaseId || run.fencingToken !== lease.fencingToken) throw new ApplicationError('Không còn giữ lease run.', 409, 'CONFLICT');
  assertComplete(run);
  const lockName = `treasury-reconciliation:${run.scopeKey}`; const publicationId = randomUUID();
  const publicationLease = await claimTechnicalSignerExecutionLock(publicationId, new Date(Date.now() + 180000), lockName);
  if (!publicationLease) return false;
  try {
    const accountHash = id(process.env.PAYOS_TREASURY_ACCOUNT_NUMBER?.trim() || '');
    let bank: Awaited<ReturnType<typeof getPayosPayoutAccountBalance>> | null = null;
    try { bank = await getPayosPayoutAccountBalance(); } catch { /* Thiếu số dư vẫn công bố được trạng thái thiếu chứng cứ. */ }
    // Kiểm chain sau IO ngân hàng để không dùng kết quả kiểm mốc đã cũ vì chờ provider.
    if (Date.now() >= deadlineAt) throw new ApplicationError('Hết thời gian đọc số dư.', 503, 'TRANSACTION_TIMEOUT');
    const chain = await readTreasuryChainSnapshot([], deadlineAt, run.chain);
    if (Date.now() >= deadlineAt || chain.issues.includes('MINT_READ_DEADLINE')) throw new ApplicationError('Hết thời gian xác minh trước công bố.', 503, 'TRANSACTION_TIMEOUT');
    if (chain.dctSupplyVnd !== run.mint.dctSupplyVnd || chain.vaultLimitVnd !== run.mint.vaultLimitVnd
      || chain.observedAt.getTime() !== run.mint.observedAt!.getTime()) {
      throw new ApplicationError('Tổng chain cùng block không nhất quán.', 409, 'CHAIN_UNCONFIRMED');
    }
    await getTreasuryIncomingCheckpoint(run.runId);
    const completedAt = new Date();
    const validBank = bank !== null && bank.treasuryAccountHash === accountHash
      && /^(0|[1-9][0-9]*)$/.test(bank.balanceVnd) && bank.observedAt instanceof Date && Number.isFinite(bank.observedAt.getTime());
    const issues = new Set(['BANK_STATEMENT_COVERAGE_UNVERIFIED', 'ACTUAL_FEES_UNVERIFIED', ...run.issues, ...run.mint.issues, ...run.payout.issues]);
    if (!validBank) issues.add('BANK_BALANCE_UNAVAILABLE');
    const observedAt = { bank: validBank && bank ? bank.observedAt : null,
      chain: run.mint.observedAt, ledger: new Date(run.mongo.seconds * 1000), payouts: run.payout.observedToAt };
    const times = [run.cutoff, run.payout.observedFromAt!, ...Object.values(observedAt).filter((value): value is Date => value !== null)].map(value => value.getTime());
    const observationWindow = { from: new Date(Math.min(...times)), to: new Date(Math.max(...times)) };
    if (times.some(time => time > completedAt.getTime() || completedAt.getTime() - time > TREASURY_SNAPSHOT_MAX_AGE_MS)
      || observationWindow.to.getTime() - observationWindow.from.getTime() > 120000) issues.add('OBSERVATIONS_OUT_OF_SYNC');
    const stale = completedAt.getTime() - run.cutoff.getTime() > TREASURY_SNAPSHOT_MAX_AGE_MS || run.cutoff > completedAt;
    const snapshot: TreasuryReconciliationSnapshotRecord = { runId: run.runId, scopeKey: run.scopeKey, fencingToken: publicationLease.fencingToken,
      startedAt: run.cutoff, completedAt, status: stale ? 'STALE' : 'INCOMPLETE', chainId: run.chain.chainId,
      blockNumber: run.chain.blockNumber, blockHash: run.chain.blockHash,
      bankBalanceVnd: validBank && bank ? bank.balanceVnd : null,
      daoCapitalVnd: run.issues.length ? null : run.daoCapitalVnd, dctSupplyVnd: run.mint.dctSupplyVnd, vaultLimitVnd: run.mint.vaultLimitVnd,
      unmintedDepositsVnd: run.issues.length || run.daoCapitalVnd === null || run.mint.issues.length ? null : run.mint.unmintedDepositsVnd,
      unfinalizedPayoutsVnd: run.payout.issues.length ? null : run.payout.unfinalizedPayoutsVnd,
      expectedBankBalanceVnd: null, differenceVnd: null, uncoveredVaultLimitVnd: null, observedAt, observationWindow, issues: [...issues].sort() };
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        // Chạm đúng lease công bố trong transaction để takeover đồng thời phải xung đột ghi.
        const held = await mongoose.model<TechnicalSignerExecutionLock>('TechnicalSignerExecutionLock').updateOne({ lockName,
          leaseId: publicationId, fencingToken: publicationLease.fencingToken, $expr: { $gt: ['$leaseExpiresAt', '$$NOW'] } },
        { $currentDate: { updatedAt: true } }, { session }).exec();
        if (held.matchedCount !== 1) throw new ApplicationError('Đã mất lease công bố.', 409, 'CONFLICT');
        // Unique ordinal + số trang trong miền [0, count) chứng minh không có lỗ trang đã commit.
        for (const [model, count] of [[TreasuryIncomingCheckpointPageModel, run.incomingPageCount], [TreasuryPayoutCheckpointPageModel, run.payout.pageCount]] as const) {
          const actual = await model.countDocuments({ runId: run.runId, ordinal: { $gte: 0, $lt: count } }).session(session).maxTimeMS(5000).exec();
          if (actual !== count) throw new ApplicationError('Thiếu trang bằng chứng đã commit.', 409, 'PAYOUT_UNVERIFIED');
        }
        const closed = await TreasuryIncomingCheckpointModel.updateOne({ ...lease, active: true, revision: run.revision,
          phase: 'PAYOUT_COMPLETE', bindingKey: run.bindingKey, $expr: { $gt: ['$leaseExpiresAt', '$$NOW'] } }, {
          $set: { active: false, closeReason: 'PUBLISHED', leaseId: null, leaseExpiresAt: null }, $currentDate: { closedAt: true }, $inc: { revision: 1 }
        }, { session, runValidators: true }).exec();
        if (closed.modifiedCount !== 1) throw new ApplicationError('Run đã đổi lease hoặc tiến độ.', 409, 'CONFLICT');
        await TreasuryReconciliationSnapshotModel.updateOne({ scopeKey: run.scopeKey,
          $or: [{ fencingToken: { $lt: publicationLease.fencingToken } }, { fencingToken: { $exists: false } }] },
        { $set: snapshot }, { session, upsert: true, runValidators: true }).exec();
      }, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' }, readPreference: 'primary' });
    } finally { await session.endSession(); }
    return true;
  } finally { await releaseTechnicalSignerExecutionLock(publicationId, publicationLease.fencingToken, lockName); }
}
