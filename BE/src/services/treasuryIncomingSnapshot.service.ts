import { id } from 'ethers';
import type { ClientSession } from 'mongoose';
import { ApplicationError } from '../utils/applicationError';
import type { TreasuryMintSource } from './treasuryChainSnapshot.service';
import { TreasuryMongoSnapshotReader, type TreasuryMongoSnapshotAnchor } from './treasuryMongoSnapshot.service';
import { readTreasuryIncomingPage, type TreasuryIncomingCursor, type TreasuryIncomingIssue, type TreasuryIncomingScope } from './treasuryIncomingPage.service';

const SOURCE_READ_BUDGET_MS = 45000;
export interface TreasuryIncomingSnapshot {
  treasuryAccountHash: string; observedAt: Date; cutoff: Date;
  mongoAnchor: TreasuryMongoSnapshotAnchor | null;
  daoCapitalVnd: string | null; mintSources: TreasuryMintSource[];
  sourceCount: number; evidenceComplete: boolean; issues: TreasuryIncomingIssue[];
}

/**
 * Gom các trang cùng mốc cho caller hiện hành; hết giờ không công bố tổng hoặc danh sách mint một phần.
 * Đầy đủ ở đây chỉ là năm luồng tiền vào đã biết, chưa phải sao kê/phí/tiền ra toàn tài khoản.
 */
export async function readTreasuryIncomingSnapshot(scope: TreasuryIncomingScope, deadlineAt = Date.now() + SOURCE_READ_BUDGET_MS,
  sharedSession?: ClientSession, mongoAnchor?: TreasuryMongoSnapshotAnchor): Promise<TreasuryIncomingSnapshot> {
  const account = process.env.PAYOS_TREASURY_ACCOUNT_NUMBER?.trim() || '';
  const configuredToken = process.env.CHARITY_TOKEN_CONTRACT_ADDRESS?.trim().toLowerCase() || '';
  if (!account || !Number.isSafeInteger(deadlineAt) || !(scope.cutoff instanceof Date)
    || !Number.isFinite(scope.cutoff.getTime()) || scope.cutoff.getTime() > Date.now()) {
    throw new ApplicationError('Phạm vi nguồn tiền vào chưa hợp lệ.', 503, 'PAYOUT_UNVERIFIED');
  }
  const issues = new Set<TreasuryIncomingIssue>();
  let sourceCount = 0;
  let capital = 0n;
  const mintSources: TreasuryMintSource[] = [];
  let cursor: TreasuryIncomingCursor | undefined;
  const startedAt = new Date();
  const reader = await TreasuryMongoSnapshotReader.open({ sharedSession, anchor: mongoAnchor });
  const observedAt = reader.anchor ? new Date(reader.anchor.seconds * 1000) : startedAt;
  try {
    while (!cursor || cursor.phase !== 'DONE') {
      if (Date.now() >= deadlineAt) { issues.add('SOURCE_READ_DEADLINE'); break; }
      // Trang sau phụ thuộc cursor của trang trước và cùng snapshot reader.
      const page = await readTreasuryIncomingPage(scope, reader, cursor);
      sourceCount += page.sourceCount;
      if (page.daoCapitalVnd !== null) capital += BigInt(page.daoCapitalVnd);
      mintSources.push(...page.mintSources);
      for (const issue of page.issues) issues.add(issue);
      cursor = page.nextCursor;
    }
  } finally { await reader.close(); }
  if (Date.now() >= deadlineAt) issues.add('SOURCE_READ_DEADLINE');
  if (process.env.PAYOS_TREASURY_ACCOUNT_NUMBER?.trim() !== account
    || (process.env.CHARITY_TOKEN_CONTRACT_ADDRESS?.trim().toLowerCase() || '') !== configuredToken) {
    throw new ApplicationError('Tài khoản hoặc token đổi trong lúc đọc nguồn.', 409, 'CONFLICT');
  }
  return { treasuryAccountHash: id(account), observedAt, cutoff: scope.cutoff, mongoAnchor: reader.anchor,
    daoCapitalVnd: issues.size || cursor?.phase !== 'DONE' ? null : capital.toString(),
    mintSources: issues.has('SOURCE_READ_DEADLINE') ? [] : mintSources, sourceCount,
    evidenceComplete: cursor?.phase === 'DONE' && issues.size === 0, issues: [...issues].sort() };
}
