import mongoose, { Schema } from 'mongoose';

export interface TreasuryCorrectionSignature {
  signingRequestId: string; correctionId: string; userId: string; signer: string;
  signerRole: 'CHAIR' | 'MEMBER' | 'REGULATORY'; chainId: number; vaultAddress: string;
  contentHash: string; committeeEpoch: string; nonce: string; deadline: string;
  expiresAt: Date; signature: string | null;
}
export interface DaoTreasuryRevision {
  revision: number; amountVnd: string; evidenceHash: string; recordedAt: Date;
  correctionId: string | null; reason: string | null; signatures: TreasuryCorrectionSignature[];
}
export interface DaoTreasuryLedgerRecord {
  fundingId: string; sourceKey: string; chainId: number; vaultAddress: string;
  treasuryAccountHash: string; revision: number; revisions: DaoTreasuryRevision[];
}
export interface TreasuryCorrectionRecord {
  correctionId: string; fundingId: string; sourceKey: string; chainId: number; vaultAddress: string;
  treasuryAccountHash: string; beforeRevision: number; beforeHash: string; beforeAmountVnd: string;
  amountVnd: string; evidenceHash: string; reason: string; contentHash: string; createdBy: string; createdAt: Date;
}

const signatureSchema = new Schema<TreasuryCorrectionSignature>({
  signingRequestId: { type: String, required: true }, correctionId: { type: String, required: true },
  userId: { type: String, required: true }, signer: { type: String, required: true },
  signerRole: { type: String, required: true, enum: ['CHAIR', 'MEMBER', 'REGULATORY'] },
  chainId: { type: Number, required: true }, vaultAddress: { type: String, required: true },
  contentHash: { type: String, required: true }, committeeEpoch: { type: String, required: true },
  nonce: { type: String, required: true }, deadline: { type: String, required: true },
  expiresAt: { type: Date, required: true }, signature: { type: String, default: null }
}, { _id: false, strict: 'throw' });
const revisionSchema = new Schema<DaoTreasuryRevision>({
  revision: { type: Number, required: true }, amountVnd: { type: String, required: true },
  evidenceHash: { type: String, required: true }, recordedAt: { type: Date, required: true },
  correctionId: { type: String, default: null }, reason: { type: String, default: null },
  signatures: { type: [signatureSchema.clone()], default: [] }
}, { _id: false, strict: 'throw' });
const ledgerSchema = new Schema<DaoTreasuryLedgerRecord>({
  fundingId: { type: String, required: true, unique: true }, sourceKey: { type: String, required: true, unique: true },
  chainId: { type: Number, required: true }, vaultAddress: { type: String, required: true },
  treasuryAccountHash: { type: String, required: true }, revision: { type: Number, required: true },
  revisions: { type: [revisionSchema], required: true }
}, { strict: 'throw' });
const correctionSchema = new Schema<TreasuryCorrectionRecord>({
  correctionId: { type: String, required: true, unique: true }, fundingId: { type: String, required: true },
  sourceKey: { type: String, required: true }, chainId: { type: Number, required: true }, vaultAddress: { type: String, required: true },
  treasuryAccountHash: { type: String, required: true }, beforeRevision: { type: Number, required: true },
  beforeHash: { type: String, required: true }, amountVnd: { type: String, required: true }, evidenceHash: { type: String, required: true },
  beforeAmountVnd: { type: String, required: true },
  reason: { type: String, required: true }, contentHash: { type: String, required: true },
  createdBy: { type: String, required: true }, createdAt: { type: Date, required: true }
}, { strict: 'throw' });
correctionSchema.index({ createdAt: -1, correctionId: 1 });
signatureSchema.index({ signingRequestId: 1 }, { unique: true });
signatureSchema.index({ correctionId: 1, signer: 1 }, { unique: true });
signatureSchema.index({ correctionId: 1, committeeEpoch: 1 });
// Bản ký đã áp dụng được sao chép vào lịch sử sổ, không bị TTL challenge xóa mất.
signatureSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 86400 });

export const DaoTreasuryLedgerModel = mongoose.models.DaoTreasuryLedger || mongoose.model<DaoTreasuryLedgerRecord>('DaoTreasuryLedger', ledgerSchema);
export const TreasuryCorrectionModel = mongoose.models.TreasuryCorrection || mongoose.model<TreasuryCorrectionRecord>('TreasuryCorrection', correctionSchema);
export const TreasuryCorrectionSignatureModel = mongoose.models.TreasuryCorrectionSignature || mongoose.model<TreasuryCorrectionSignature>('TreasuryCorrectionSignature', signatureSchema);
