import mongoose, { Schema, type ClientSession } from 'mongoose';

/** Trạng thái vòng Matching Pool; SETTLED là trạng thái kết thúc một chiều. */
export type QfRoundStatus = 'DRAFT' | 'OPEN' | 'CLOSED' | 'SETTLED';

/** Bản ghi một vòng Quadratic Funding có quỹ đối ứng độc lập. */
export interface QfRoundRecord {
  roundId: string;
  name: string;
  startAt: Date;
  endAt: Date;
  matchingPoolAmount: number;
  status: QfRoundStatus;
  closedAt: Date | null;
  settledAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  advanceRevision?: number;
}

const qfRoundSchema = new Schema<QfRoundRecord>({
  roundId: { type: String, required: true, unique: true, trim: true },
  name: { type: String, required: true, trim: true },
  startAt: { type: Date, required: true },
  endAt: { type: Date, required: true },
  matchingPoolAmount: { type: Number, required: true, min: 0 },
  status: { type: String, required: true, enum: ['DRAFT', 'OPEN', 'CLOSED', 'SETTLED'], default: 'DRAFT', index: true },
  closedAt: { type: Date, default: null },
  settledAt: { type: Date, default: null },
  advanceRevision: { type: Number, default: 0 }
}, { timestamps: true });

qfRoundSchema.index({ status: 1, startAt: 1, endAt: 1 });

const QfRoundMongoModel = mongoose.models?.QfRound
  || mongoose.model<QfRoundRecord>('QfRound', qfRoundSchema, 'qf_rounds');

/** Chọn vòng đã bắt đầu gần nhất để mọi hồ sơ hàng đợi dùng chung một cửa sổ QF. */
export async function findPriorityQueueQfRound(now = new Date()): Promise<QfRoundRecord | null> {
  return QfRoundMongoModel.findOne({ status: { $in: ['OPEN', 'CLOSED', 'SETTLED'] }, startAt: { $lte: now } })
    .sort({ startAt: -1, roundId: 1 }).lean<QfRoundRecord>().exec();
}

/** Tạo Round ở trạng thái DRAFT để cấu hình được rà soát trước khi mở quỹ. */
export async function createQfRound(record: Omit<QfRoundRecord, 'createdAt' | 'updatedAt' | 'closedAt' | 'settledAt'>): Promise<QfRoundRecord> {
  if (record.startAt >= record.endAt) {
    throw new Error('Thời điểm kết thúc Round phải sau thời điểm bắt đầu.');
  }
  const created = await QfRoundMongoModel.create({ ...record, closedAt: null, settledAt: null });
  return created.toObject() as QfRoundRecord;
}

/** Đọc Round theo mã để tính QF trong đúng cửa sổ đóng góp đã chốt. */
export async function findQfRoundById(roundId: string, session?: ClientSession): Promise<QfRoundRecord | null> {
  return QfRoundMongoModel.findOne({ roundId }).session(session ?? null).lean<QfRoundRecord>().exec();
}

/** Khóa ghi Round cùng transaction tạo khoản ứng để đóng Round không bỏ sót khoản vay mới. */
export async function lockOpenQfRoundForAdvance(roundId: string, now: Date, session?: ClientSession): Promise<boolean> {
  const result = await QfRoundMongoModel.updateOne(
    { roundId, status: 'OPEN', startAt: { $lte: now }, endAt: { $gt: now } },
    { $inc: { advanceRevision: 1 } }, session ? { session } : undefined
  ).exec();
  return result.modifiedCount === 1;
}

/** Liệt kê Round theo trang để người dùng chọn vòng đối ứng đã công bố. */
export async function listQfRounds(page: number): Promise<{ items: QfRoundRecord[]; hasMore: boolean }> {
  const items = await QfRoundMongoModel.find({}).sort({ startAt: -1, roundId: 1 }).skip((page - 1) * 25).limit(26).lean<QfRoundRecord[]>().exec();
  return { items: items.slice(0, 25), hasMore: items.length > 25 };
}

/** Kiểm tra mọi Round đã mở, kể cả CLOSED/SETTLED, để một donation không được matching hai lần. */
export async function findOverlappingPublishedQfRound(startAt: Date, endAt: Date, excludedRoundId?: string, session?: ClientSession): Promise<QfRoundRecord | null> {
  return QfRoundMongoModel.findOne({
    status: { $in: ['OPEN', 'CLOSED', 'SETTLED'] },
    startAt: { $lt: endAt },
    endAt: { $gt: startAt },
    ...(excludedRoundId ? { roundId: { $ne: excludedRoundId } } : {})
  }).session(session ?? null).lean<QfRoundRecord>().exec();
}

/** Chuyển trạng thái Round bằng compare-and-set để hai thao tác quản trị không cùng thắng. */
export async function transitionQfRoundStatus(
  roundId: string,
  expectedStatus: QfRoundStatus,
  nextStatus: QfRoundStatus,
  session?: ClientSession
): Promise<QfRoundRecord | null> {
  const now = new Date();
  const updated = await QfRoundMongoModel.findOneAndUpdate(
    { roundId, status: expectedStatus },
    {
      $set: {
        status: nextStatus,
        ...(nextStatus === 'CLOSED' ? { closedAt: now } : {}),
        ...(nextStatus === 'SETTLED' ? { settledAt: now } : {})
      }
    },
    { returnDocument: 'after', ...(session ? { session } : {}) }
  ).exec();
  return updated ? updated.toObject() as QfRoundRecord : null;
}
