import mongoose, { Schema, type ClientSession } from 'mongoose';

/** Snapshot phân bổ bất biến của một dự án trong Round đã SETTLED. */
export interface QfSnapshotRecord {
  snapshotId: string;
  projectId: string;
  roundId: string;
  totalDonation: number;
  qfMatching: number;
  qfTotalScore: number;
  capExcludedAmount: number;
  calculatedAt: Date;
  createdAt: Date;
}

const qfSnapshotSchema = new Schema<QfSnapshotRecord>({
  snapshotId: { type: String, required: true, unique: true },
  projectId: { type: String, required: true, index: true },
  roundId: { type: String, required: true, index: true },
  totalDonation: { type: Number, required: true, min: 0 },
  qfMatching: { type: Number, required: true, min: 0 },
  qfTotalScore: { type: Number, required: true, min: 0 },
  capExcludedAmount: { type: Number, required: true, min: 0 },
  calculatedAt: { type: Date, required: true }
}, { timestamps: { createdAt: true, updatedAt: false } });

qfSnapshotSchema.index({ roundId: 1, projectId: 1 }, { unique: true });

/** Chặn mọi mutation trực tiếp để snapshot Round đã công bố luôn bất biến. */
function rejectQfSnapshotMutation(): never {
  throw new Error('QF snapshot là bản ghi bất biến và không được cập nhật.');
}

qfSnapshotSchema.pre('updateOne', rejectQfSnapshotMutation);
qfSnapshotSchema.pre('updateMany', rejectQfSnapshotMutation);
qfSnapshotSchema.pre('findOneAndUpdate', rejectQfSnapshotMutation);

const QfSnapshotMongoModel = mongoose.models?.QfSnapshot
  || mongoose.model<QfSnapshotRecord>('QfSnapshot', qfSnapshotSchema, 'qf_snapshots');

/** Ghi toàn bộ snapshot bằng insert-only để kết quả SETTLED không bị tính lại hay sửa sau công bố. */
export async function createQfSnapshots(records: QfSnapshotRecord[], session?: ClientSession): Promise<void> {
  if (!records.length) return;
  await QfSnapshotMongoModel.insertMany(records, { ordered: true, ...(session ? { session } : {}) });
}

/** Lấy snapshot đã chốt của Round theo thứ tự điểm giảm dần để phục vụ minh bạch và cấn trừ. */
export async function findQfSnapshotsByRoundId(roundId: string): Promise<QfSnapshotRecord[]> {
  return QfSnapshotMongoModel.find({ roundId })
    .sort({ qfTotalScore: -1, projectId: 1 })
    .lean<QfSnapshotRecord[]>()
    .exec();
}

/** Trả snapshot công khai theo trang, tránh đưa toàn bộ dự án vào một response. */
export async function listQfSnapshots(roundId: string, page: number): Promise<{ snapshots: QfSnapshotRecord[]; hasMore: boolean }> {
  const rows = await QfSnapshotMongoModel.find({ roundId }, { _id: 0, __v: 0 }).sort({ qfTotalScore: -1, projectId: 1 }).skip((page - 1) * 25).limit(26).lean<QfSnapshotRecord[]>().exec();
  return { snapshots: rows.slice(0, 25), hasMore: rows.length > 25 };
}

/** Đọc snapshot mới nhất của dự án trước một Round để kiểm trần tạm ứng theo lịch sử thực. */
export async function findLatestQfSnapshotByProjectId(projectId: string, before?: Date): Promise<QfSnapshotRecord | null> {
  return QfSnapshotMongoModel.findOne({ projectId, ...(before ? { calculatedAt: { $lt: before } } : {}) })
    .sort({ calculatedAt: -1, snapshotId: -1 })
    .lean<QfSnapshotRecord>()
    .exec();
}
