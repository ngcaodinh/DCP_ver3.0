import mongoose, { Schema, type ClientSession } from 'mongoose';
import { EVIDENCE_ASSURANCE_POLICY, type AssuranceLevel } from '../constants/evidenceAssurancePolicy';
import type { EvidencePhotoModule } from './evidencePhotoRegistryModel';

export type EvidencePostHocLocalizationStatus = 'PENDING' | 'PROCESSING' | 'WAITING_FOR_SESSION' | 'RESOLVED' | 'NO_IMPROVEMENT' | 'FAILED' | 'EXHAUSTED';

export interface EvidencePostHocLocalizationRecord {
  photoContentSha256: string;
  module: EvidencePhotoModule;
  refId: string;
  projectId: string;
  fieldSessionId: string | null;
  initialAssuranceLevel: AssuranceLevel | null;
  attemptCount: number;
  lastAttemptAt: Date | null;
  nextAttemptAt: Date | null;
  resolvedAssuranceLevel: AssuranceLevel | null;
  status: EvidencePostHocLocalizationStatus;
  lastError: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** Lưu hàng chờ hậu kiểm theo SHA-256 để mỗi ảnh chỉ có một lifecycle idempotent. */
const evidencePostHocLocalizationSchema = new Schema<EvidencePostHocLocalizationRecord>({
  photoContentSha256: { type: String, required: true, unique: true },
  module: { type: String, required: true, enum: ['PROJECT_CHALLENGE', 'AUDITOR_FIELD_REPORT', 'LISTING_VERIFICATION', 'DISBURSEMENT', 'DISBURSEMENT_FIELD_VERIFICATION', 'CERF_POST_AUDIT'] },
  refId: { type: String, required: true, index: true },
  projectId: { type: String, required: true, index: true },
  fieldSessionId: { type: String, default: null, index: true },
  initialAssuranceLevel: { type: String, enum: ['L0', 'L1', 'L2', 'L3', 'L4'], default: null },
  attemptCount: { type: Number, required: true, default: 0, min: 0 },
  lastAttemptAt: { type: Date, default: null },
  nextAttemptAt: { type: Date, default: null, index: true },
  resolvedAssuranceLevel: { type: String, enum: ['L0', 'L1', 'L2', 'L3', 'L4'], default: null },
  status: { type: String, required: true, enum: ['PENDING', 'PROCESSING', 'WAITING_FOR_SESSION', 'RESOLVED', 'NO_IMPROVEMENT', 'FAILED', 'EXHAUSTED'], index: true },
  lastError: { type: String, default: null, maxlength: 1_000 },
  createdAt: { type: Date, required: true, default: Date.now },
  updatedAt: { type: Date, required: true, default: Date.now }
}, { collection: 'evidence_posthoc_localizations', strict: 'throw' });

evidencePostHocLocalizationSchema.index({ status: 1, fieldSessionId: 1, createdAt: 1 });
evidencePostHocLocalizationSchema.index({ status: 1, nextAttemptAt: 1, createdAt: 1 });

export const EvidencePostHocLocalizationMongoModel = mongoose.models?.EvidencePostHocLocalization
  || mongoose.model<EvidencePostHocLocalizationRecord>('EvidencePostHocLocalization', evidencePostHocLocalizationSchema);

/** Tạo hàng chờ idempotent; retry submit cùng ảnh không được tạo thêm công việc hậu kiểm. */
export async function upsertEvidencePostHocLocalization(record: Omit<EvidencePostHocLocalizationRecord, 'attemptCount' | 'lastAttemptAt' | 'nextAttemptAt' | 'resolvedAssuranceLevel' | 'lastError' | 'createdAt' | 'updatedAt'>, session?: ClientSession): Promise<void> {
  const now = new Date();
  await EvidencePostHocLocalizationMongoModel.updateOne(
    { photoContentSha256: record.photoContentSha256 },
    { $setOnInsert: { ...record, attemptCount: 0, lastAttemptAt: null, nextAttemptAt: now, resolvedAssuranceLevel: null, lastError: null, createdAt: now, updatedAt: now } },
    { upsert: true, ...(session ? { session } : {}) }
  ).exec();
}

/** Claim nguyên tử một job đang chờ để nhiều process worker không xử lý cùng một ảnh. */
export async function claimNextEvidencePostHocLocalization(): Promise<EvidencePostHocLocalizationRecord | null> {
  const now = new Date();
  return EvidencePostHocLocalizationMongoModel.findOneAndUpdate(
    {
      fieldSessionId: { $ne: null },
      attemptCount: { $lt: EVIDENCE_ASSURANCE_POLICY.postHocMaximumAttempts },
      status: 'PENDING',
      $or: [{ nextAttemptAt: null }, { nextAttemptAt: { $lte: now } }]
    },
    { $set: { status: 'PROCESSING', lastAttemptAt: now, nextAttemptAt: null, updatedAt: now }, $inc: { attemptCount: 1 } },
    { sort: { createdAt: 1 }, returnDocument: 'after' }
  ).lean<EvidencePostHocLocalizationRecord>().exec();
}

/** Khôi phục lease PROCESSING hết hạn; job đã dùng hết lượt được kết thúc thay vì mắc kẹt mãi. */
export async function recoverStaleEvidencePostHocLocalizations(): Promise<void> {
  const retryAfter = new Date(Date.now() - 5 * 60 * 1000);
  await Promise.all([
    EvidencePostHocLocalizationMongoModel.updateMany(
      { status: 'PROCESSING', lastAttemptAt: { $lte: retryAfter }, attemptCount: { $lt: EVIDENCE_ASSURANCE_POLICY.postHocMaximumAttempts } },
      { $set: { status: 'PENDING', updatedAt: new Date() } }
    ).exec(),
    EvidencePostHocLocalizationMongoModel.updateMany(
      { status: 'PROCESSING', lastAttemptAt: { $lte: retryAfter }, attemptCount: { $gte: EVIDENCE_ASSURANCE_POLICY.postHocMaximumAttempts } },
      { $set: { status: 'EXHAUSTED', resolvedAssuranceLevel: null, lastError: 'Worker lease đã hết hạn sau lượt thử cuối.', updatedAt: new Date() } }
    ).exec()
  ]);
}

/** Chuyển job sang chờ session và trả lại attempt vừa claim vì đây không phải lỗi xử lý evidence. */
export async function waitForEvidencePostHocLocalizationSession(photoContentSha256: string): Promise<void> {
  await EvidencePostHocLocalizationMongoModel.updateOne(
    { photoContentSha256, status: 'PROCESSING', attemptCount: { $gt: 0 } },
    { $set: { status: 'WAITING_FOR_SESSION', resolvedAssuranceLevel: null, lastError: null, updatedAt: new Date() }, $inc: { attemptCount: -1 } }
  ).exec();
}

/** Đưa các ảnh đã chờ tiêu điểm phía sau trở lại hàng đợi ngay khi phiên được đóng, không tiêu hao retry khi người dùng còn đang đi thực địa. */
export async function requeuePostHocLocalizationForClosedSession(fieldSessionId: string): Promise<void> {
  await EvidencePostHocLocalizationMongoModel.updateMany(
    { fieldSessionId, status: 'WAITING_FOR_SESSION' },
    { $set: { status: 'PENDING', lastError: null, updatedAt: new Date() } }
  ).exec();
}

/** Cập nhật job và hoãn lần claim kế tiếp sau lỗi để một batch không tiêu hết retry của cùng một dependency đang lỗi. */
export async function updateEvidencePostHocLocalization(
  photoContentSha256: string,
  update: Pick<EvidencePostHocLocalizationRecord, 'status' | 'resolvedAssuranceLevel' | 'lastError'>
): Promise<void> {
  const now = new Date();
  const nextAttemptAt = update.status === 'PENDING'
    ? new Date(now.getTime() + EVIDENCE_ASSURANCE_POLICY.postHocRetryDelayMs)
    : null;
  await EvidencePostHocLocalizationMongoModel.updateOne(
    { photoContentSha256 },
    { $set: { ...update, nextAttemptAt, updatedAt: now } }
  ).exec();
}
