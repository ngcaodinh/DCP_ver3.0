import { getAddress, id, isAddress, ZeroAddress } from 'ethers';
import { randomUUID } from 'node:crypto';
import mongoose, { type ClientSession } from 'mongoose';
import { claimTechnicalSignerExecutionLock, releaseTechnicalSignerExecutionLock, renewTechnicalSignerExecutionLock } from '../models/technicalSignerExecutionLockModel';
import { TreasuryReconciliationSnapshotModel, TREASURY_SNAPSHOT_MAX_AGE_MS, type TreasuryReconciliationSnapshotRecord } from '../models/treasuryReconciliationSnapshotModel';
import { ApplicationError } from '../utils/applicationError';
import { getPayosPayoutAccountBalance } from './payosService';
import { readTreasuryIncomingSnapshot } from './treasuryIncomingSnapshot.service';
import { readTreasuryChainSnapshot } from './treasuryChainSnapshot.service';
import { readTreasuryPayoutSnapshot } from './treasuryPayoutSnapshot.service';

export { TREASURY_SNAPSHOT_MAX_AGE_MS } from '../models/treasuryReconciliationSnapshotModel';
const SOURCE_COLLECTION_BUDGET_MS = 90000;
const SNAPSHOT_LEASE_MS = 180000;
type Scope = { scopeKey: string; accountHash: string; chainId: number; vaultAddress: string };

/** Namespace snapshot theo tài khoản và deployment; đổi cấu hình không hiển thị số của phạm vi cũ. */
function scope(): Scope {
  const account = process.env.PAYOS_TREASURY_ACCOUNT_NUMBER?.trim() || '';
  const chainId = Number(process.env.BLOCKCHAIN_CHAIN_ID);
  const vault = process.env.EMERGENCY_RESERVE_VAULT_ADDRESS?.trim() || '';
  const token = process.env.CHARITY_TOKEN_CONTRACT_ADDRESS?.trim() || '';
  const executor = process.env.DISBURSEMENT_EXECUTOR_ADDRESS?.trim() || '';
  if (!account || !Number.isSafeInteger(chainId) || chainId <= 0 || [vault, token, executor].some(address => !isAddress(address) || address === ZeroAddress)) {
    throw new ApplicationError('Chưa cấu hình đủ phạm vi đối soát.', 503, 'BLOCKCHAIN_UNAVAILABLE');
  }
  return { scopeKey: id(JSON.stringify(['DCP:TREASURY:SNAPSHOT:V1', id(account), chainId, vault.toLowerCase(), token.toLowerCase(), executor.toLowerCase()])),
    accountHash: id(account), chainId, vaultAddress: getAddress(vault) };
}

/** Fencing token tăng tại Mongo chống holder cũ ghi đè chu kỳ mới, không phụ thuộc đồng hồ hai process. */
async function publish(record: TreasuryReconciliationSnapshotRecord): Promise<void> {
  try {
    await TreasuryReconciliationSnapshotModel.updateOne({ scopeKey: record.scopeKey,
      $or: [{ fencingToken: { $lt: record.fencingToken } }, { fencingToken: { $exists: false } }] },
      // Publisher một lần chưa có run/window; không giữ metadata của snapshot checkpoint trước đó.
      { $set: record, $unset: { runId: '', observationWindow: '' } }, { upsert: true, runValidators: true }).exec();
  } catch (error) {
    if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 11000) throw error;
    // Chu kỳ mới hơn đã công bố cùng scopeKey; unique index ngăn bản cũ chèn thêm.
  }
}

/**
 * Job chỉ đọc, gom các nguồn đã xác minh và công khai thiếu hụt chứng cứ.
 * Chưa có adapter sao kê đầy đủ/phí thực thu thì không cấp trạng thái MATCHED hoặc chênh lệch giả.
 */
export async function refreshTreasuryReconciliationSnapshot(): Promise<void> {
  const current = scope(); const startedAt = new Date();
  // Tái dùng lease Mongo có namespace riêng, không giữ khóa của signer giao dịch.
  const leaseId = randomUUID(); const lockName = `treasury-reconciliation:${current.scopeKey}`;
  const lease = await claimTechnicalSignerExecutionLock(leaseId, new Date(startedAt.getTime() + SNAPSHOT_LEASE_MS), lockName);
  if (!lease) return;
  let sourceSession: ClientSession | null = null;
  try {
    sourceSession = await mongoose.startSession({ snapshot: true, causalConsistency: false });
    const deadlineAt = startedAt.getTime() + SOURCE_COLLECTION_BUDGET_MS;
    const record: TreasuryReconciliationSnapshotRecord = {
      scopeKey: current.scopeKey, fencingToken: lease.fencingToken, startedAt, completedAt: startedAt, status: 'INCOMPLETE', chainId: current.chainId, blockNumber: null, blockHash: null,
      bankBalanceVnd: null, daoCapitalVnd: null, dctSupplyVnd: null, vaultLimitVnd: null, unmintedDepositsVnd: null, unfinalizedPayoutsVnd: null,
      expectedBankBalanceVnd: null, differenceVnd: null, uncoveredVaultLimitVnd: null,
      observedAt: { bank: null, chain: null, ledger: null, payouts: null }, issues: ['BANK_STATEMENT_COVERAGE_UNVERIFIED', 'ACTUAL_FEES_UNVERIFIED']
    };
    const [bank, incoming] = await Promise.allSettled([getPayosPayoutAccountBalance(), readTreasuryIncomingSnapshot({ ...current, cutoff: startedAt }, deadlineAt, sourceSession)]);
    if (bank.status === 'fulfilled' && bank.value.treasuryAccountHash === current.accountHash) {
      record.bankBalanceVnd = bank.value.balanceVnd; record.observedAt.bank = bank.value.observedAt;
    } else record.issues.push('BANK_BALANCE_UNAVAILABLE');
    if (incoming.status === 'fulfilled' && incoming.value.treasuryAccountHash === current.accountHash) {
      record.daoCapitalVnd = incoming.value.daoCapitalVnd; record.observedAt.ledger = incoming.value.observedAt; record.issues.push(...incoming.value.issues);
    } else record.issues.push('INCOMING_SOURCES_UNAVAILABLE');
    try {
      const chain = await readTreasuryChainSnapshot(incoming.status === 'fulfilled' ? incoming.value.mintSources : [], deadlineAt);
      if (chain.chainId !== current.chainId || chain.vaultAddress.toLowerCase() !== current.vaultAddress.toLowerCase()) throw new Error('Phạm vi chain đổi.');
      record.blockNumber = chain.blockNumber; record.blockHash = chain.blockHash; record.dctSupplyVnd = chain.dctSupplyVnd;
      record.vaultLimitVnd = chain.vaultLimitVnd; record.observedAt.chain = chain.observedAt; record.issues.push(...chain.issues);
      if (incoming.status === 'fulfilled' && incoming.value.treasuryAccountHash === current.accountHash && incoming.value.evidenceComplete) record.unmintedDepositsVnd = chain.unmintedDepositsVnd;
      try {
        const payouts = await readTreasuryPayoutSnapshot(chain, deadlineAt, sourceSession);
        if (payouts.treasuryAccountHash !== current.accountHash) throw new Error('Phạm vi ngân hàng đổi.');
        record.unfinalizedPayoutsVnd = payouts.unfinalizedPayoutsVnd; record.observedAt.payouts = payouts.observedAt; record.issues.push(...payouts.issues);
      } catch { record.issues.push('PAYOUT_SOURCES_UNAVAILABLE'); }
    } catch { record.issues.push('CHAIN_SNAPSHOT_UNAVAILABLE'); }
    if (scope().scopeKey !== current.scopeKey) return;
    record.completedAt = new Date(); record.issues = [...new Set(record.issues)].sort();
    const times = Object.values(record.observedAt).filter((value): value is Date => value !== null).map(value => value.getTime());
    if (times.some(time => time > record.completedAt.getTime() || record.completedAt.getTime() - time > TREASURY_SNAPSHOT_MAX_AGE_MS)
      || (times.length > 1 && Math.max(...times) - Math.min(...times) > 120000)) record.issues.push('OBSERVATIONS_OUT_OF_SYNC');
    if (!await renewTechnicalSignerExecutionLock(leaseId, lease.fencingToken, new Date(Date.now() + 10000), lockName)) return;
    await publish(record);
  } finally {
    try { await sourceSession?.endSession(); }
    finally { await releaseTechnicalSignerExecutionLock(leaseId, lease.fencingToken, lockName); }
  }
}

/** DTO tổng hợp tường minh; không xuất scope hash, mã nguồn, tài khoản, người nhận hay HMAC. */
export async function getPublicTreasuryReconciliationSnapshot() {
  let current: Scope;
  try { current = scope(); } catch { return { available: false as const, status: 'INCOMPLETE' as const }; }
  const record = await TreasuryReconciliationSnapshotModel.findOne({ scopeKey: current.scopeKey }).lean<TreasuryReconciliationSnapshotRecord>().exec();
  if (!record) return { available: false as const, status: 'INCOMPLETE' as const };
  const stale = Date.now() - record.startedAt.getTime() > TREASURY_SNAPSHOT_MAX_AGE_MS || record.startedAt.getTime() > Date.now();
  return { available: true as const, status: stale ? 'STALE' as const : record.status, updatedAt: record.completedAt,
    chainId: record.chainId, blockNumber: record.blockNumber, blockHash: record.blockHash,
    bankBalanceVnd: record.bankBalanceVnd, daoCapitalVnd: record.daoCapitalVnd, dctSupplyVnd: record.dctSupplyVnd, vaultLimitVnd: record.vaultLimitVnd,
    unmintedDepositsVnd: record.unmintedDepositsVnd, unfinalizedPayoutsVnd: record.unfinalizedPayoutsVnd,
    expectedBankBalanceVnd: stale ? null : record.expectedBankBalanceVnd, differenceVnd: stale ? null : record.differenceVnd,
    uncoveredVaultLimitVnd: stale ? null : record.uncoveredVaultLimitVnd, observedAt: record.observedAt,
    ...(record.observationWindow ? { observationWindow: { from: record.observationWindow.from, to: record.observationWindow.to } } : {}), issues: record.issues };
}
