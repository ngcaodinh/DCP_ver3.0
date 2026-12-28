import { id } from 'ethers';
import type { ClientSession } from 'mongoose';
import { ApplicationError } from '../utils/applicationError';
import type { TreasuryChainSnapshot } from './treasuryChainSnapshot.service';
import { TreasuryMongoSnapshotReader } from './treasuryMongoSnapshot.service';
import { readTreasuryPayoutPage, type TreasuryPayoutCursor, type PayoutIssue } from './treasuryPayoutPage.service';

export interface TreasuryPayoutSnapshot {
  observedAt: Date; treasuryAccountHash: string; unfinalizedPayoutsVnd: string | null;
  evidenceComplete: boolean; sourceCount: number; issues: PayoutIssue[];
}

/** Gom các trang cùng mốc cho worker hiện hành; kiểm trùng mã ngân hàng xuyên mọi trang/luồng. */
export async function readTreasuryPayoutSnapshot(chain: TreasuryChainSnapshot, deadlineAt = Date.now() + 45000, sharedSession?: ClientSession): Promise<TreasuryPayoutSnapshot> {
  const account = process.env.PAYOS_TREASURY_ACCOUNT_NUMBER?.trim() || '';
  if (!account || !Number.isSafeInteger(deadlineAt)) throw new ApplicationError('Thiếu tài khoản hoặc hạn đọc đối soát.', 503, 'PAYOUT_UNVERIFIED');
  const reader = await TreasuryMongoSnapshotReader.open({ sharedSession });
  const issues = new Set<PayoutIssue>();
  const providerKeys = new Set<string>();
  let sourceCount = 0;
  let pending = 0n;
  let cursor: TreasuryPayoutCursor | undefined;
  try {
    while (!cursor || cursor.phase !== 'DONE') {
      if (Date.now() >= deadlineAt) { issues.add('PAYOUT_READ_DEADLINE'); break; }
      const page = await readTreasuryPayoutPage(chain, reader, cursor, deadlineAt);
      sourceCount += page.sourceCount;
      for (const issue of page.issues) issues.add(issue);
      for (const transfer of page.transfers) {
        if (providerKeys.has(transfer.providerKey)) issues.add('PAYOUT_DUPLICATE_SOURCE');
        providerKeys.add(transfer.providerKey);
      }
      if (page.unfinalizedPayoutsVnd !== null) pending += BigInt(page.unfinalizedPayoutsVnd);
      cursor = page.nextCursor;
      if (issues.has('PAYOUT_READ_DEADLINE')) break;
    }
  } finally { await reader.close(); }
  if (Date.now() >= deadlineAt) issues.add('PAYOUT_READ_DEADLINE');
  if (process.env.PAYOS_TREASURY_ACCOUNT_NUMBER?.trim() !== account) throw new ApplicationError('Tài khoản đối soát thay đổi.', 409, 'CHAIN_UNCONFIRMED');
  const evidenceComplete = cursor?.phase === 'DONE' && issues.size === 0;
  return { observedAt: new Date(), treasuryAccountHash: id(account), sourceCount,
    unfinalizedPayoutsVnd: evidenceComplete ? pending.toString() : null, evidenceComplete, issues: [...issues].sort() };
}
