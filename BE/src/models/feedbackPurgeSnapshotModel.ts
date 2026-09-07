import crypto from 'crypto';
import mongoose, { Schema } from 'mongoose';

export interface FeedbackPurgeSnapshotRecord {
  snapshotId: string;
  feedbackId: string;
  encryptedPayload: string;
  purgedAt: Date;
  expiresAt: Date | null;
  retentionHoldReason: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const feedbackPurgeSnapshotSchema = new Schema<FeedbackPurgeSnapshotRecord>({
  snapshotId: { type: String, required: true, unique: true },
  feedbackId: { type: String, required: true, unique: true, index: true },
  encryptedPayload: { type: String, required: true, select: false },
  purgedAt: { type: Date, required: true, index: true },
  expiresAt: { type: Date, default: null, index: true },
  retentionHoldReason: { type: String, default: null }
}, { collection: 'feedback_purge_snapshots', timestamps: true });

feedbackPurgeSnapshotSchema.index({ expiresAt: 1, retentionHoldReason: 1 });

export const FeedbackPurgeSnapshotMongoModel = mongoose.models?.FeedbackPurgeSnapshot
  || mongoose.model<FeedbackPurgeSnapshotRecord>('FeedbackPurgeSnapshot', feedbackPurgeSnapshotSchema);

/** Lưu bản snapshot bất biến bằng insert idempotent để retry worker không ghi đè ciphertext đã tồn tại. */
export async function createFeedbackPurgeSnapshot(input: Omit<FeedbackPurgeSnapshotRecord, 'snapshotId' | 'createdAt' | 'updatedAt'>): Promise<FeedbackPurgeSnapshotRecord> {
  const snapshotId = crypto.randomUUID();
  const created = await FeedbackPurgeSnapshotMongoModel.findOneAndUpdate(
    { feedbackId: input.feedbackId },
    { $setOnInsert: { ...input, snapshotId } },
    { upsert: true, returnDocument: 'after' }
  ).lean<FeedbackPurgeSnapshotRecord>().exec();
  if (!created) throw new Error('Không thể lưu feedback purge snapshot.');
  return created;
}

/** Đọc metadata snapshot không có ciphertext để xác thực quyền mở khoá hoặc chạy retention worker. */
export async function findFeedbackPurgeSnapshotById(snapshotId: string): Promise<FeedbackPurgeSnapshotRecord | null> {
  return FeedbackPurgeSnapshotMongoModel.findOne({ snapshotId })
    .lean<FeedbackPurgeSnapshotRecord>()
    .exec();
}

/** Đọc ciphertext chỉ từ service dual-control sau khi đã kiểm tra đủ chữ ký 2/5. */
export async function findFeedbackPurgeSnapshotForAuthorizedRead(snapshotId: string): Promise<FeedbackPurgeSnapshotRecord | null> {
  return FeedbackPurgeSnapshotMongoModel.findOne({
    snapshotId,
    // Khoá đọc ngay tại mốc retention, không chờ worker định kỳ mới ngăn lộ PII đã hết hạn.
    $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }]
  })
    .select('+encryptedPayload')
    .lean<FeedbackPurgeSnapshotRecord>()
    .exec();
}

/** Xoá các snapshot hết hạn một năm, ngoại trừ bản ghi đang bị retention hold. */
export async function deleteExpiredFeedbackPurgeSnapshots(now: Date, limitCount: number): Promise<number> {
  const snapshotIds = await FeedbackPurgeSnapshotMongoModel.find({
    expiresAt: { $ne: null, $lte: now },
    retentionHoldReason: null
  })
    .sort({ expiresAt: 1, snapshotId: 1 })
    .limit(limitCount)
    .select({ _id: 0, snapshotId: 1 })
    .lean<Array<Pick<FeedbackPurgeSnapshotRecord, 'snapshotId'>>>()
    .exec();
  if (snapshotIds.length === 0) return 0;
  const result = await FeedbackPurgeSnapshotMongoModel.deleteMany({
    snapshotId: { $in: snapshotIds.map(snapshot => snapshot.snapshotId) },
    expiresAt: { $ne: null, $lte: now },
    retentionHoldReason: null
  }).exec();
  return result.deletedCount || 0;
}

/** Đặt hoặc gỡ retention hold cho luồng điều tra/khiếu nại đã được phân quyền ở lớp gọi. */
export async function setFeedbackPurgeSnapshotRetentionHold(
  snapshotId: string,
  retentionHoldReason: string | null,
  expiresAt: Date | null
): Promise<FeedbackPurgeSnapshotRecord | null> {
  return FeedbackPurgeSnapshotMongoModel.findOneAndUpdate(
    { snapshotId },
    { $set: { retentionHoldReason, expiresAt } },
    { returnDocument: 'after' }
  ).lean<FeedbackPurgeSnapshotRecord>().exec();
}
