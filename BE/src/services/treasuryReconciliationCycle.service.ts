import mongoose from 'mongoose';
import { ApplicationError } from '../utils/applicationError';
import { getEmergencyChainContext } from './emergencyChain.service';
import { readTreasuryChainSnapshot, type TreasuryChainAnchor } from './treasuryChainSnapshot.service';
import { acquireTreasuryReconciliationRun, invalidateTreasuryReconciliationRun } from './treasuryReconciliationRun.service';
import { advanceTreasuryIncomingCheckpoint, getTreasuryIncomingCheckpoint, releaseTreasuryCheckpointLease } from './treasuryIncomingCheckpoint.service';
import { advanceTreasuryMintCheckpoint } from './treasuryMintCheckpoint.service';
import { advanceTreasuryPayoutCheckpoint } from './treasuryPayoutCheckpoint.service';
import { publishTreasuryReconciliationRun } from './treasuryReconciliationPublish.service';

interface CycleOptions { maxSteps?: number; budgetMs?: number; }
interface CycleResult { status: 'IDLE' | 'PROGRESSED' | 'PUBLISHED' | 'INVALIDATED'; steps: number; }

/** CHAIN_UNCONFIRMED còn gồm thiếu confirmations/null RPC; chỉ hash khác tại đúng block mới chứng minh reorg. */
async function hasConfirmedReorg(anchor: TreasuryChainAnchor): Promise<boolean> {
  try {
    const context = await getEmergencyChainContext();
    if (context.chainId !== anchor.chainId || context.vaultAddress.toLowerCase() !== anchor.vaultAddress.toLowerCase()
      || (await context.executor.getAddress()).toLowerCase() !== anchor.executorAddress.toLowerCase()) return false;
    const block = await context.provider.getBlock(anchor.blockNumber);
    return block?.number === anchor.blockNumber && typeof block.hash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(block.hash)
      && block.hash.toLowerCase() !== anchor.blockHash.toLowerCase();
  } catch { return false; }
}

/**
 * Tiếp tục tiến độ từ Mongo mỗi chu kỳ; không giữ cursor trong process và không công bố tổng đang dở.
 * Budget là giới hạn mở bước mới, không dùng Promise.race bỏ rơi IO/transaction đang chạy.
 */
export async function advanceTreasuryReconciliationCycle(options: CycleOptions = {}): Promise<CycleResult> {
  const maxSteps = options.maxSteps ?? 12; const budgetMs = options.budgetMs ?? 90000;
  if (!Number.isSafeInteger(maxSteps) || maxSteps < 1 || maxSteps > 12
    || !Number.isSafeInteger(budgetMs) || budgetMs < 1 || budgetMs > 90000) {
    throw new ApplicationError('Giới hạn chu kỳ đối soát không hợp lệ.', 400, 'VALIDATION_ERROR');
  }
  const deadlineAt = Date.now() + budgetMs;
  const chain = await readTreasuryChainSnapshot([], Math.min(deadlineAt, Date.now() + 45000));
  if (Date.now() >= deadlineAt || chain.issues.includes('MINT_READ_DEADLINE')) return { status: 'IDLE', steps: 0 };
  const acquired = await acquireTreasuryReconciliationRun(chain);
  if (!acquired) return { status: 'IDLE', steps: 0 };
  const { lease } = acquired; let steps = 0;
  try {
    while (steps < maxSteps && Date.now() < deadlineAt) {
      const run = await getTreasuryIncomingCheckpoint(lease.runId);
      const stepDeadline = Math.min(deadlineAt, Date.now() + 45000);
      if (Date.now() >= stepDeadline) break;
      if (run.phase === 'PAYOUT_COMPLETE') {
        const published = await publishTreasuryReconciliationRun(lease, stepDeadline);
        return { status: published ? 'PUBLISHED' : steps ? 'PROGRESSED' : 'IDLE', steps: steps + (published ? 1 : 0) };
      }
      if (run.phase === 'INCOMING') await advanceTreasuryIncomingCheckpoint(lease);
      else if (run.phase === 'INCOMING_COMPLETE' || run.phase === 'MINT') await advanceTreasuryMintCheckpoint(lease, stepDeadline);
      else if (run.phase === 'MINT_COMPLETE' || run.phase === 'PAYOUT') await advanceTreasuryPayoutCheckpoint(lease, stepDeadline);
      else throw new ApplicationError('Pha checkpoint không hợp lệ.', 409, 'PAYOUT_UNVERIFIED');
      steps += 1;
    }
    return { status: steps ? 'PROGRESSED' : 'IDLE', steps };
  } catch (error) {
    const expired = error instanceof mongoose.mongo.MongoServerError && error.code === 239;
    const reorg = error instanceof ApplicationError && error.errorCode === 'CHAIN_UNCONFIRMED'
      && Date.now() < deadlineAt && await hasConfirmedReorg(acquired.checkpoint.chain);
    if (expired || reorg) {
      await invalidateTreasuryReconciliationRun(lease, expired ? 'MONGO_SNAPSHOT_EXPIRED' : 'CHAIN_REORG');
      return { status: 'INVALIDATED', steps };
    }
    throw error;
  } finally { await releaseTreasuryCheckpointLease(lease); }
}
