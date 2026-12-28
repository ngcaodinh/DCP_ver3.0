import mongoose, { Schema } from 'mongoose';

export type TreasuryPaymentFlow = 'DAO_FUNDING' | 'ACCOUNT_DEPOSIT' | 'GUEST_DEPOSIT' | 'GUEST_DONATION' | 'OPERATING_FUNDING';
export interface TreasuryPaymentEvidenceRecord {
  sourceKey: string; flow: TreasuryPaymentFlow; sourceId: string; orderCode: string;
  amountVnd: string; treasuryAccountHash: string; evidenceHash: string; receivedAt: Date;
  proof: { data: Record<string, unknown>; signature: string };
}
const schema = new Schema<TreasuryPaymentEvidenceRecord>({
  sourceKey: { type: String, required: true, unique: true },
  flow: { type: String, required: true, enum: ['DAO_FUNDING', 'ACCOUNT_DEPOSIT', 'GUEST_DEPOSIT', 'GUEST_DONATION', 'OPERATING_FUNDING'] },
  sourceId: { type: String, required: true }, orderCode: { type: String, required: true, unique: true },
  amountVnd: { type: String, required: true }, treasuryAccountHash: { type: String, required: true },
  evidenceHash: { type: String, required: true }, receivedAt: { type: Date, required: true },
  proof: { type: Schema.Types.Mixed, required: true, select: false }
}, { strict: 'throw' });
schema.index({ flow: 1, sourceId: 1 }, { unique: true });
schema.index({ treasuryAccountHash: 1, receivedAt: 1, sourceKey: 1 });
export const TreasuryPaymentEvidenceModel = mongoose.models.TreasuryPaymentEvidence || mongoose.model<TreasuryPaymentEvidenceRecord>('TreasuryPaymentEvidence', schema);
