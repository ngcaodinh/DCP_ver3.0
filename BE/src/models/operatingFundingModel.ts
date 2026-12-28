import mongoose, { Schema } from 'mongoose';

export interface OperatingFundingRecord {
  fundingId: string;
  orderCode: string;
  amountVnd: number;
  ownerKind: 'ORGANIZATION' | 'SYSTEM';
  ownerId: string;
  createdBy: string;
  treasuryAccountHash: string;
  createdAt: Date;
  paymentUrl: string | null;
  bankTransactionKey: string | null;
  bankEvidenceHash: string | null;
  bankConfirmedAt: Date | null;
}

const schema = new Schema<OperatingFundingRecord>({
  fundingId: { type: String, required: true, unique: true, immutable: true },
  orderCode: { type: String, required: true, unique: true, immutable: true },
  amountVnd: { type: Number, required: true, min: 10_000, validate: Number.isSafeInteger, immutable: true },
  ownerKind: { type: String, required: true, enum: ['ORGANIZATION', 'SYSTEM'], immutable: true },
  ownerId: { type: String, required: true, immutable: true },
  createdBy: { type: String, required: true, immutable: true },
  treasuryAccountHash: { type: String, required: true, immutable: true },
  createdAt: { type: Date, required: true, immutable: true },
  paymentUrl: { type: String, default: null },
  bankTransactionKey: { type: String, default: null },
  bankEvidenceHash: { type: String, default: null },
  bankConfirmedAt: { type: Date, default: null }
}, { strict: 'throw' });
schema.index({ bankTransactionKey: 1 }, { unique: true, partialFilterExpression: { bankTransactionKey: { $type: 'string' } } });
schema.index({ ownerKind: 1, ownerId: 1, treasuryAccountHash: 1, createdAt: -1, fundingId: 1 });
// Phục vụ đọc số dư theo keyset của tài khoản; migration hiện có tạo index từ schema.
schema.index({ treasuryAccountHash: 1, _id: 1 });
export const OperatingFundingModel = mongoose.models.OperatingFunding || mongoose.model<OperatingFundingRecord>('OperatingFunding', schema);

/** Định tuyến chứng từ nạp kinh phí theo orderCode đã lưu, không dựa nội dung người chuyển tự ghi. */
export async function findOperatingFundingByOrderCode(orderCode: string): Promise<OperatingFundingRecord | null> {
  return OperatingFundingModel.findOne({ orderCode }).lean<OperatingFundingRecord>().exec();
}
