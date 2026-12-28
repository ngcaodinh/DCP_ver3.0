import mongoose, { Schema, type ClientSession } from 'mongoose';

/** Trạng thái đối trừ khoản tạm ứng; có nhánh yêu cầu bên bảo lãnh xử lý phần thiếu. */
export type QfAdvanceSettlementStatus = 'PENDING_SETTLEMENT' | 'SETTLED' | 'GUARANTOR_CLAIM_REQUIRED' | 'CANCELLED';

/** Bảo lãnh pháp nhân bắt buộc trước khi hệ thống giải ngân khoản tạm ứng. */
export interface QfAdvanceCollateral {
  guarantorLegalEntityId: string;
  agreementNumber: string;
  guaranteedAmount: number;
  expiresAt: Date;
  verifiedBy: string;
  verifiedAt: Date;
  documentCid: string;
}

/** Bản ghi khoản tạm ứng tách biệt hoàn toàn khỏi collection donation. */
export interface QfAdvanceRecord {
  advanceId: string;
  projectId: string;
  roundId: string;
  beneficiaryLegalEntityId: string;
  amount: number;
  disbursedAt: Date;
  collateral: QfAdvanceCollateral;
  settlementStatus: QfAdvanceSettlementStatus;
  settledAmount: number;
  settledAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const qfAdvanceCollateralSchema = new Schema<QfAdvanceCollateral>({
  guarantorLegalEntityId: { type: String, required: true, trim: true },
  agreementNumber: { type: String, required: true, trim: true },
  guaranteedAmount: { type: Number, required: true, min: 1 },
  expiresAt: { type: Date, required: true },
  verifiedBy: { type: String, required: true, trim: true },
  verifiedAt: { type: Date, required: true },
  documentCid: { type: String, required: true, trim: true }
}, { _id: false, strict: 'throw' });

const qfAdvanceSchema = new Schema<QfAdvanceRecord>({
  advanceId: { type: String, required: true, unique: true },
  projectId: { type: String, required: true, index: true },
  roundId: { type: String, required: true, index: true },
  beneficiaryLegalEntityId: { type: String, required: true, index: true },
  amount: { type: Number, required: true, min: 1 },
  disbursedAt: { type: Date, required: true },
  collateral: { type: qfAdvanceCollateralSchema, required: true },
  settlementStatus: {
    type: String,
    required: true,
    enum: ['PENDING_SETTLEMENT', 'SETTLED', 'GUARANTOR_CLAIM_REQUIRED', 'CANCELLED'],
    index: true
  },
  settledAmount: { type: Number, required: true, min: 0, default: 0 },
  settledAt: { type: Date, default: null }
}, { timestamps: true });

qfAdvanceSchema.index({ roundId: 1, projectId: 1, settlementStatus: 1, disbursedAt: 1 });

const QfAdvanceMongoModel = mongoose.models?.QfAdvance
  || mongoose.model<QfAdvanceRecord>('QfAdvance', qfAdvanceSchema, 'qf_advances');

/** Phân trang sổ khoản ứng cho cơ quan vận hành, chỉ chọn trường phục vụ đối soát. */
export async function listQfAdvances(roundId: string, page: number): Promise<{ items: Pick<QfAdvanceRecord, 'advanceId' | 'projectId' | 'roundId' | 'beneficiaryLegalEntityId' | 'amount' | 'disbursedAt' | 'settlementStatus' | 'settledAmount' | 'settledAt'>[]; hasMore: boolean }> {
  const items = await QfAdvanceMongoModel.find({ roundId }, {
    _id: 0, advanceId: 1, projectId: 1, roundId: 1, beneficiaryLegalEntityId: 1, amount: 1,
    disbursedAt: 1, settlementStatus: 1, settledAmount: 1, settledAt: 1
  }).sort({ disbursedAt: -1, advanceId: 1 }).skip((page - 1) * 25).limit(26).lean<QfAdvanceRecord[]>().exec();
  return { items: items.slice(0, 25), hasMore: items.length > 25 };
}

/** Lưu một khoản tạm ứng độc lập với donation để khoản vay không thể tự tăng điểm QF. */
export async function createQfAdvance(record: Omit<QfAdvanceRecord, 'createdAt' | 'updatedAt'>, session?: ClientSession): Promise<QfAdvanceRecord> {
  const [created] = await QfAdvanceMongoModel.create([record], session ? { session } : undefined);
  return created.toObject() as QfAdvanceRecord;
}

/** Tính tổng khoản tạm ứng còn chờ đối trừ của dự án để nhiều yêu cầu không vượt cùng một trần lịch sử. */
export async function sumPendingQfAdvancesByProjectId(projectId: string, session?: ClientSession): Promise<number> {
  const [result] = await QfAdvanceMongoModel.aggregate<{ totalAmount: number }>([
    { $match: { projectId, settlementStatus: 'PENDING_SETTLEMENT' } },
    { $group: { _id: null, totalAmount: { $sum: '$amount' } } }
  ]).session(session ?? null).exec();
  return result?.totalAmount ?? 0;
}

/** Lấy khoản tạm ứng đang chờ theo Round, theo thứ tự giải ngân để đối trừ xác định và công bằng. */
export async function findPendingQfAdvancesByRoundId(roundId: string, session?: ClientSession): Promise<QfAdvanceRecord[]> {
  return QfAdvanceMongoModel.find({ roundId, settlementStatus: 'PENDING_SETTLEMENT' })
    .sort({ disbursedAt: 1, advanceId: 1 })
    .session(session ?? null)
    .lean<QfAdvanceRecord[]>()
    .exec();
}

/** Ghi kết quả đối trừ đúng một lần bằng CAS để retry không trừ matching hai lần. */
export async function settleQfAdvance(
  advanceId: string,
  settledAmount: number,
  settlementStatus: Extract<QfAdvanceSettlementStatus, 'SETTLED' | 'GUARANTOR_CLAIM_REQUIRED'>,
  settledAt: Date,
  session?: ClientSession
): Promise<QfAdvanceRecord | null> {
  const updated = await QfAdvanceMongoModel.findOneAndUpdate(
    { advanceId, settlementStatus: 'PENDING_SETTLEMENT' },
    { $set: { settledAmount, settlementStatus, settledAt } },
    { returnDocument: 'after', ...(session ? { session } : {}) }
  ).exec();
  return updated ? updated.toObject() as QfAdvanceRecord : null;
}
