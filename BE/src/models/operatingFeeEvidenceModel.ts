import mongoose, { Schema, type ClientSession } from 'mongoose';

export type OperatingFeeEvidenceEvent = 'FEE_SETTLED' | 'FEE_REFUNDED';
export type OperatingFeeOwnerKind = 'ORGANIZATION' | 'SYSTEM';
export type OperatingFeeLedgerDirection = 'DEBIT' | 'CREDIT';

export interface OperatingFeeEvidenceProof {
  data: Record<string, unknown>;
  signature: string;
}

export interface OperatingFeeEvidenceRecord {
  evidenceId: string;
  disbursementRequestId: string;
  providerTransferId: string;
  sourceReference: string;
  event: OperatingFeeEvidenceEvent;
  approvedAmountVnd: string;
  actualFeeVnd: string;
  refundVnd: string;
  evidenceHash: string;
  occurredAt: Date;
  createdAt: Date;
  proof: OperatingFeeEvidenceProof;
}

export interface OperatingFeeLedgerAccountRecord {
  disbursementRequestId: string;
  ownerKind: OperatingFeeOwnerKind;
  ownerId: string;
  treasuryAccountHash: string;
  chargedVnd: string;
  refundedVnd: string;
  updatedAt: Date;
}

export interface OperatingFeeLedgerEntryRecord {
  entryId: string;
  evidenceId: string;
  disbursementRequestId: string;
  ownerKind: OperatingFeeOwnerKind;
  ownerId: string;
  direction: OperatingFeeLedgerDirection;
  amountVnd: string;
  treasuryAccountHash: string;
  sourceReference: string;
  createdAt: Date;
}

const proofSchema = new Schema<OperatingFeeEvidenceProof>({
  data: { type: Schema.Types.Mixed, required: true },
  signature: { type: String, required: true }
}, { _id: false, strict: 'throw' });

const evidenceSchema = new Schema<OperatingFeeEvidenceRecord>({
  evidenceId: { type: String, required: true, unique: true, immutable: true },
  disbursementRequestId: { type: String, required: true, immutable: true },
  providerTransferId: { type: String, required: true, immutable: true },
  sourceReference: { type: String, required: true, unique: true, immutable: true },
  event: { type: String, required: true, enum: ['FEE_SETTLED', 'FEE_REFUNDED'], immutable: true },
  approvedAmountVnd: { type: String, required: true, immutable: true },
  actualFeeVnd: { type: String, required: true, immutable: true },
  refundVnd: { type: String, required: true, immutable: true },
  evidenceHash: { type: String, required: true, immutable: true },
  occurredAt: { type: Date, required: true, immutable: true },
  createdAt: { type: Date, required: true, immutable: true },
  proof: { type: proofSchema, required: true, select: false, immutable: true }
}, { collection: 'operating_fee_evidence', strict: 'throw' });
evidenceSchema.index({ disbursementRequestId: 1, event: 1 }, { unique: true, partialFilterExpression: { event: 'FEE_SETTLED' } });
evidenceSchema.index({ disbursementRequestId: 1, occurredAt: 1, sourceReference: 1 });
evidenceSchema.index({ providerTransferId: 1, occurredAt: 1 });

const accountSchema = new Schema<OperatingFeeLedgerAccountRecord>({
  disbursementRequestId: { type: String, required: true, immutable: true },
  ownerKind: { type: String, required: true, enum: ['ORGANIZATION', 'SYSTEM'], immutable: true },
  ownerId: { type: String, required: true, immutable: true },
  treasuryAccountHash: { type: String, required: true, immutable: true },
  chargedVnd: { type: String, required: true, default: '0' },
  refundedVnd: { type: String, required: true, default: '0' },
  updatedAt: { type: Date, required: true }
}, { collection: 'operating_fee_ledger_accounts', strict: 'throw' });
accountSchema.index({ disbursementRequestId: 1, ownerKind: 1 }, { unique: true });

const entrySchema = new Schema<OperatingFeeLedgerEntryRecord>({
  entryId: { type: String, required: true, unique: true, immutable: true },
  evidenceId: { type: String, required: true, immutable: true },
  disbursementRequestId: { type: String, required: true, immutable: true },
  ownerKind: { type: String, required: true, enum: ['ORGANIZATION', 'SYSTEM'], immutable: true },
  ownerId: { type: String, required: true, immutable: true },
  direction: { type: String, required: true, enum: ['DEBIT', 'CREDIT'], immutable: true },
  amountVnd: { type: String, required: true, immutable: true },
  treasuryAccountHash: { type: String, required: true, immutable: true },
  sourceReference: { type: String, required: true, immutable: true },
  createdAt: { type: Date, required: true, immutable: true }
}, { collection: 'operating_fee_ledger_entries', strict: 'throw' });
entrySchema.index({ evidenceId: 1, ownerKind: 1 }, { unique: true });
entrySchema.index({ disbursementRequestId: 1, createdAt: 1, entryId: 1 });

export const OperatingFeeEvidenceModel = mongoose.models.OperatingFeeEvidence
  || mongoose.model<OperatingFeeEvidenceRecord>('OperatingFeeEvidence', evidenceSchema);
export const OperatingFeeLedgerAccountModel = mongoose.models.OperatingFeeLedgerAccount
  || mongoose.model<OperatingFeeLedgerAccountRecord>('OperatingFeeLedgerAccount', accountSchema);
export const OperatingFeeLedgerEntryModel = mongoose.models.OperatingFeeLedgerEntry
  || mongoose.model<OperatingFeeLedgerEntryRecord>('OperatingFeeLedgerEntry', entrySchema);

/** Đọc chứng từ kèm proof chỉ trong luồng đối soát nội bộ; DTO công khai không dùng hàm này. */
export async function findOperatingFeeEvidenceBySourceReference(
  sourceReference: string,
  session?: ClientSession
): Promise<OperatingFeeEvidenceRecord | null> {
  const query = OperatingFeeEvidenceModel.findOne({ sourceReference }).select('+proof');
  if (session) query.session(session);
  return query.lean<OperatingFeeEvidenceRecord>().exec();
}
