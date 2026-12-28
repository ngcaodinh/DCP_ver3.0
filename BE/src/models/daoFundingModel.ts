import mongoose, { Schema } from 'mongoose';

export interface DaoFundingRecord {
  fundingId: string; orderCode: string; amountVnd: number; createdBy: string;
  chainId: number; vaultAddress: string; fundingMemo: string; createdAt: Date; treasuryAccountHash: string;
  paymentUrl: string | null; bankTransactionKey: string | null; bankEvidenceHash: string | null;
  bankConfirmedAt: Date | null; transactionHash: string | null;
  bankEvidence?: { data: Record<string, unknown>; signature: string } | null;
}
const schema = new Schema<DaoFundingRecord>({
  fundingId: { type: String, required: true, unique: true }, orderCode: { type: String, required: true, unique: true },
  amountVnd: { type: Number, required: true, min: 1, validate: Number.isSafeInteger }, createdBy: { type: String, required: true },
  chainId: { type: Number, required: true }, vaultAddress: { type: String, required: true },
  treasuryAccountHash: { type: String, required: true },
  fundingMemo: { type: String, required: true, unique: true }, createdAt: { type: Date, required: true },
  paymentUrl: { type: String, default: null }, bankTransactionKey: { type: String, default: null },
  bankEvidenceHash: { type: String, default: null }, bankConfirmedAt: { type: Date, default: null },
  transactionHash: { type: String, default: null },
  // Giữ bản ký để kiểm toán lại; truy vấn mặc định và DTO không đọc chứng từ chứa thông tin ngân hàng.
  bankEvidence: { type: Schema.Types.Mixed, default: null, select: false }
}, { strict: 'throw' });
schema.index({ bankTransactionKey: 1 }, { unique: true, partialFilterExpression: { bankTransactionKey: { $type: 'string' } } });
schema.index({ createdAt: -1, fundingId: 1 });
export const DaoFundingModel = mongoose.models.DaoFunding || mongoose.model<DaoFundingRecord>('DaoFunding', schema);

/** Đọc ý định nạp DAO theo mã PayOS để callback không phân loại tiền bằng nội dung chuyển khoản. */
export async function findDaoFundingByOrderCode(orderCode: string): Promise<DaoFundingRecord | null> {
  return DaoFundingModel.findOne({ orderCode }).lean<DaoFundingRecord>().exec();
}
