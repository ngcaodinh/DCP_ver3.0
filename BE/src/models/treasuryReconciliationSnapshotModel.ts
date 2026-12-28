import mongoose, { Schema } from 'mongoose';

export const TREASURY_SNAPSHOT_MAX_AGE_MS = 5 * 60 * 1000;
export interface TreasuryReconciliationSnapshotRecord {
  runId?: string;
  observationWindow?: { from: Date; to: Date };
  scopeKey: string; fencingToken?: number; startedAt: Date; completedAt: Date;
  status: 'MATCHED' | 'MISMATCH' | 'DAO_UNDERFUNDED' | 'INCOMPLETE' | 'STALE';
  chainId: number; blockNumber: number | null; blockHash: string | null;
  bankBalanceVnd: string | null; daoCapitalVnd: string | null; dctSupplyVnd: string | null;
  vaultLimitVnd: string | null; unmintedDepositsVnd: string | null; unfinalizedPayoutsVnd: string | null;
  expectedBankBalanceVnd: string | null; differenceVnd: string | null; uncoveredVaultLimitVnd: string | null;
  observedAt: { bank: Date | null; chain: Date | null; ledger: Date | null; payouts: Date | null };
  issues: string[];
}
const schema = new Schema<TreasuryReconciliationSnapshotRecord>({
  runId: { type: String }, observationWindow: { type: new Schema({ from: { type: Date, required: true }, to: { type: Date, required: true } }, { _id: false, strict: 'throw' }) },
  scopeKey: { type: String, required: true, unique: true }, fencingToken: { type: Number, min: 1 }, startedAt: { type: Date, required: true }, completedAt: { type: Date, required: true },
  status: { type: String, required: true, enum: ['MATCHED', 'MISMATCH', 'DAO_UNDERFUNDED', 'INCOMPLETE', 'STALE'] },
  chainId: { type: Number, required: true }, blockNumber: { type: Number, default: null }, blockHash: { type: String, default: null },
  bankBalanceVnd: { type: String, default: null }, daoCapitalVnd: { type: String, default: null }, dctSupplyVnd: { type: String, default: null },
  vaultLimitVnd: { type: String, default: null }, unmintedDepositsVnd: { type: String, default: null }, unfinalizedPayoutsVnd: { type: String, default: null },
  expectedBankBalanceVnd: { type: String, default: null }, differenceVnd: { type: String, default: null }, uncoveredVaultLimitVnd: { type: String, default: null },
  observedAt: { type: new Schema({ bank: { type: Date, default: null }, chain: { type: Date, default: null }, ledger: { type: Date, default: null }, payouts: { type: Date, default: null } }, { _id: false, strict: 'throw' }), required: true },
  issues: { type: [String], required: true }
}, { strict: 'throw' });
// Đây là read model mới nhất, không phải sổ chứng từ hay lịch sử điều chỉnh sáu chữ ký.
export const TreasuryReconciliationSnapshotModel = mongoose.models.TreasuryReconciliationSnapshot
  || mongoose.model<TreasuryReconciliationSnapshotRecord>('TreasuryReconciliationSnapshot', schema);
