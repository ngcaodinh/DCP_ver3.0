import mongoose, { Schema } from 'mongoose';
import type { TreasuryChainAnchor, TreasuryChainSnapshot } from '../services/treasuryChainSnapshot.service';
import type { TreasuryMongoSnapshotAnchor } from '../services/treasuryMongoSnapshot.service';
import type { TreasuryIncomingCursor, TreasuryIncomingIssue, TreasuryIncomingPage } from '../services/treasuryIncomingPage.service';
import type { TreasuryPayoutCursor, TreasuryPayoutPage, TreasuryPayoutTransfer, PayoutIssue } from '../services/treasuryPayoutPage.service';

export interface TreasuryIncomingCheckpoint {
  formatVersion?: number;
  closedAt?: Date | null; closeReason?: TreasuryCheckpointInvalidationReason | 'PUBLISHED' | null;
  runId: string; scopeKey: string; bindingKey: string; active: boolean; cutoff: Date;
  chain: TreasuryChainAnchor; mongo: TreasuryMongoSnapshotAnchor;
  phase: 'INCOMING' | 'INCOMING_COMPLETE' | 'MINT' | 'MINT_COMPLETE' | 'PAYOUT' | 'PAYOUT_COMPLETE'; cursor: TreasuryIncomingCursor | null;
  incomingPageCount: number;
  mint: { pageOrdinal: number; offset: number; unmintedDepositsVnd: string | null;
    dctSupplyVnd: string | null; vaultLimitVnd: string | null; observedAt: Date | null; issues: TreasuryChainSnapshot['issues'] };
  payout: { cursor: TreasuryPayoutCursor | null; pageCount: number; sourceCount: number; scannedCount: number;
    unfinalizedPayoutsVnd: string | null; issues: PayoutIssue[]; observedFromAt: Date | null; observedToAt: Date | null };
  revision: number; sourceCount: number; ownerCount: number; daoCapitalVnd: string | null; issues: TreasuryIncomingIssue[];
  leaseId: string | null; leaseExpiresAt: Date | null; fencingToken: number;
}
export type TreasuryCheckpointInvalidationReason = 'CHAIN_REORG' | 'MONGO_SNAPSHOT_EXPIRED' | 'CHECKPOINT_INCOMPATIBLE' | 'CONFIGURATION_CHANGED';
export interface TreasuryIncomingCheckpointPage {
  runId: string; ordinal: number; inputCursor: TreasuryIncomingCursor | null; result: TreasuryIncomingPage;
  mintChecks?: Array<{ offset: number; count: number; unmintedDepositsVnd: string | null; issues: TreasuryChainSnapshot['issues'] }>;
}
export interface TreasuryPayoutCheckpointPage {
  runId: string; ordinal: number; inputCursor: TreasuryPayoutCursor | null; result: TreasuryPayoutPage;
}
export interface TreasuryPayoutSeenSource extends TreasuryPayoutTransfer { runId: string; ordinal: number; }

const integer = { type: Number, required: true, min: 0, validate: Number.isSafeInteger };
const immutableInteger = { ...integer, immutable: true };
const immutableString = { type: String, required: true, immutable: true };
const chainSchema = new Schema({ chainId: immutableInteger, vaultAddress: immutableString,
  tokenAddress: immutableString, executorAddress: immutableString,
  blockNumber: immutableInteger, blockHash: immutableString }, { _id: false, strict: 'throw' });
const mongoSchema = new Schema({ databaseName: immutableString, seconds: immutableInteger, increment: immutableInteger }, { _id: false, strict: 'throw' });
const cursorSchema = new Schema({ phase: { type: String, required: true, enum: ['PROOFS', 'MISSING_PROOFS', 'DONE'] },
  scopeKey: { type: String, required: true }, after: { type: new Schema({ receivedAt: String, sourceKey: String }, { _id: false, strict: 'throw' }) },
  flow: String, afterId: String }, { _id: false, strict: 'throw' });
const issues = { type: [String], required: true, enum: ['SOURCE_READ_DEADLINE', 'SOURCE_PROOF_INVALID', 'SOURCE_OWNER_MISMATCH', 'DAO_LEDGER_MISMATCH', 'LEGACY_PROOF_MISSING'] };
const money = { type: String, default: null, match: /^(0|[1-9][0-9]*)$/ };
const mintIssues = { type: [String], required: true, enum: ['MINT_RECEIPT_UNVERIFIED', 'MINT_SOURCE_INVALID', 'MINT_READ_DEADLINE'] };
const mintProgressSchema = new Schema({ pageOrdinal: integer, offset: integer, unmintedDepositsVnd: money,
  dctSupplyVnd: money, vaultLimitVnd: money, observedAt: { type: Date, default: null }, issues: mintIssues
}, { _id: false, strict: 'throw' });
const payoutCursorSchema = new Schema({ phase: { type: String, required: true, enum: ['NORMAL', 'CERF', 'DONE'] },
  scopeKey: { type: String, required: true }, afterId: { type: String, default: null }
}, { _id: false, strict: 'throw' });
const payoutIssues = { type: [String], required: true, enum: ['PAYOUT_READ_DEADLINE', 'PAYOUT_SOURCE_UNVERIFIED', 'PAYOUT_STATUS_UNCERTAIN', 'PAYOUT_DUPLICATE_SOURCE'] };
const payoutProgressSchema = new Schema({ cursor: { type: payoutCursorSchema, default: null }, pageCount: integer,
  sourceCount: integer, scannedCount: integer, unfinalizedPayoutsVnd: money, issues: payoutIssues,
  observedFromAt: { type: Date, default: null }, observedToAt: { type: Date, default: null }
}, { _id: false, strict: 'throw' });
const schema = new Schema<TreasuryIncomingCheckpoint>({
  formatVersion: { type: Number, immutable: true, min: 1, validate: Number.isSafeInteger },
  closedAt: { type: Date, default: null }, closeReason: { type: String, default: null,
    enum: ['CHAIN_REORG', 'MONGO_SNAPSHOT_EXPIRED', 'CHECKPOINT_INCOMPATIBLE', 'CONFIGURATION_CHANGED', 'PUBLISHED'] },
  runId: { type: String, required: true, immutable: true, unique: true },
  scopeKey: { type: String, required: true, immutable: true }, bindingKey: { type: String, required: true, immutable: true },
  active: { type: Boolean, required: true }, cutoff: { type: Date, required: true, immutable: true },
  chain: { type: chainSchema, required: true, immutable: true }, mongo: { type: mongoSchema, required: true, immutable: true },
  phase: { type: String, required: true, enum: ['INCOMING', 'INCOMING_COMPLETE', 'MINT', 'MINT_COMPLETE', 'PAYOUT', 'PAYOUT_COMPLETE'] }, cursor: { type: cursorSchema, default: null },
  incomingPageCount: integer, mint: { type: mintProgressSchema, required: true },
  payout: { type: payoutProgressSchema, required: true },
  revision: integer, sourceCount: integer, ownerCount: integer, daoCapitalVnd: money, issues,
  leaseId: { type: String, default: null }, leaseExpiresAt: { type: Date, default: null }, fencingToken: integer
}, { strict: 'throw', collection: 'treasury_reconciliation_checkpoints' });
// Giữ lịch sử run riêng; chỉ một run đang mở được sử dụng cho mỗi phạm vi tài khoản/deployment.
schema.index({ scopeKey: 1 }, { unique: true, partialFilterExpression: { active: true } });

const mintSchema = new Schema({ sourceKey: { type: String, required: true }, flow: { type: String, required: true,
  enum: ['ACCOUNT_DEPOSIT', 'GUEST_DEPOSIT', 'GUEST_DONATION'] }, orderCode: { type: String, required: true },
  amountVnd: { type: String, required: true }, walletAddress: { type: String, default: '' }, transactionHash: { type: String, default: null }
}, { _id: false, strict: 'throw' });
const resultSchema = new Schema({ nextCursor: { type: cursorSchema, required: true }, done: { type: Boolean, required: true },
  sourceCount: integer, ownerCount: integer, daoCapitalVnd: money, issues,
  mintSources: { type: [mintSchema], required: true, validate: (value: unknown[]) => value.length <= 250 }
}, { _id: false, strict: 'throw' });
const pageSchema = new Schema<TreasuryIncomingCheckpointPage>({ runId: { type: String, required: true, immutable: true },
  ordinal: integer, inputCursor: { type: cursorSchema, default: null }, result: { type: resultSchema, required: true },
  mintChecks: { type: [new Schema({ offset: integer, count: integer, unmintedDepositsVnd: money, issues: mintIssues }, { _id: false, strict: 'throw' })],
    default: [], validate: (value: unknown[]) => value.length <= 10 }
}, { strict: 'throw', collection: 'treasury_reconciliation_incoming_pages' });
pageSchema.index({ runId: 1, ordinal: 1 }, { unique: true });

const hash = { type: String, required: true, match: /^0x[0-9a-f]{64}$/ };
const transferSchema = new Schema({ sourceKey: hash, providerKey: hash, unfinalizedAmountVnd: { ...money, required: true } }, { _id: false, strict: 'throw' });
const payoutPageSchema = new Schema<TreasuryPayoutCheckpointPage>({ runId: { type: String, required: true, immutable: true }, ordinal: integer,
  inputCursor: { type: payoutCursorSchema, default: null }, result: { type: new Schema({
    nextCursor: { type: payoutCursorSchema, required: true }, done: { type: Boolean, required: true }, scannedCount: integer, sourceCount: integer,
    startedAt: { type: Date, required: true }, observedAt: { type: Date, required: true }, treasuryAccountHash: hash,
    unfinalizedPayoutsVnd: money, issues: payoutIssues, transfers: { type: [transferSchema], required: true, validate: (value: unknown[]) => value.length <= 25 }
  }, { _id: false, strict: 'throw' }), required: true }
}, { strict: 'throw', collection: 'treasury_reconciliation_payout_pages' });
payoutPageSchema.index({ runId: 1, ordinal: 1 }, { unique: true });
const seenSourceSchema = new Schema<TreasuryPayoutSeenSource>({ runId: { type: String, required: true, immutable: true }, ordinal: immutableInteger,
  sourceKey: { ...hash, immutable: true }, providerKey: { ...hash, immutable: true }, unfinalizedAmountVnd: { ...money, required: true, immutable: true }
}, { strict: 'throw', collection: 'treasury_reconciliation_payout_sources' });
seenSourceSchema.index({ runId: 1, providerKey: 1 }, { unique: true });
seenSourceSchema.index({ runId: 1, sourceKey: 1 }, { unique: true });

// Không đặt TTL: xóa checkpoint hoặc trang sẽ phá bằng chứng đã cộng nguồn nào vào tổng tạm.
export const TreasuryIncomingCheckpointModel = mongoose.models.TreasuryIncomingCheckpoint
  || mongoose.model<TreasuryIncomingCheckpoint>('TreasuryIncomingCheckpoint', schema);
export const TreasuryIncomingCheckpointPageModel = mongoose.models.TreasuryIncomingCheckpointPage
  || mongoose.model<TreasuryIncomingCheckpointPage>('TreasuryIncomingCheckpointPage', pageSchema);
export const TreasuryPayoutCheckpointPageModel = mongoose.models.TreasuryPayoutCheckpointPage
  || mongoose.model<TreasuryPayoutCheckpointPage>('TreasuryPayoutCheckpointPage', payoutPageSchema);
export const TreasuryPayoutSeenSourceModel = mongoose.models.TreasuryPayoutSeenSource
  || mongoose.model<TreasuryPayoutSeenSource>('TreasuryPayoutSeenSource', seenSourceSchema);
