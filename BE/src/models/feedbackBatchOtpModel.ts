import mongoose, { Schema } from 'mongoose';

export type FeedbackBatchOtpStatus = 'PENDING' | 'VERIFIED' | 'EXPIRED';

export interface FeedbackBatchOtpRecord {
  feedbackId: string;
  phoneHash: string;
  otpHash: string;
  verificationAttemptCount: number;
  maxAttempts: number;
  status: FeedbackBatchOtpStatus;
  expiresAt: Date;
  verifiedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const feedbackBatchOtpSchema = new Schema<FeedbackBatchOtpRecord>({
  feedbackId: { type: String, required: true, unique: true, index: true },
  phoneHash: { type: String, required: true },
  otpHash: { type: String, required: true, select: false },
  verificationAttemptCount: { type: Number, default: 0, min: 0 },
  maxAttempts: { type: Number, required: true, default: 5, min: 1, max: 10 },
  status: { type: String, enum: ['PENDING', 'VERIFIED', 'EXPIRED'], default: 'PENDING', index: true },
  expiresAt: { type: Date, required: true, index: { expires: 0 } },
  verifiedAt: { type: Date, default: null }
}, { collection: 'feedback_batch_otps', timestamps: true });

feedbackBatchOtpSchema.index({ status: 1, expiresAt: 1 });

export const FeedbackBatchOtpMongoModel = mongoose.models?.FeedbackBatchOtp
  || mongoose.model<FeedbackBatchOtpRecord>('FeedbackBatchOtp', feedbackBatchOtpSchema);

/** Tạo OTP một lần cho feedback batch, không ghi số điện thoại hoặc mã thô vào MongoDB. */
export async function createFeedbackBatchOtp(input: Omit<FeedbackBatchOtpRecord, 'createdAt' | 'updatedAt'>): Promise<FeedbackBatchOtpRecord> {
  const created = await FeedbackBatchOtpMongoModel.create(input);
  return created.toObject() as FeedbackBatchOtpRecord;
}

/** Đọc OTP có hash mã chỉ từ service verify; endpoint status không được gọi hàm này. */
export async function findFeedbackBatchOtpForVerification(feedbackId: string): Promise<FeedbackBatchOtpRecord | null> {
  return FeedbackBatchOtpMongoModel.findOne({ feedbackId }).select('+otpHash').lean<FeedbackBatchOtpRecord>().exec();
}

/** Tăng attempt hoặc chốt status bằng CAS; expectedAttemptCount giữ request song song không ghi lùi số lần thử. */
export async function transitionFeedbackBatchOtp(
  feedbackId: string,
  expectedStatus: FeedbackBatchOtpStatus,
  update: Record<string, unknown>,
  expectedAttemptCount?: number
): Promise<FeedbackBatchOtpRecord | null> {
  return FeedbackBatchOtpMongoModel.findOneAndUpdate(
    {
      feedbackId,
      status: expectedStatus,
      ...(expectedAttemptCount === undefined ? {} : { verificationAttemptCount: expectedAttemptCount })
    },
    update,
    { returnDocument: 'after' }
  ).select('+otpHash').lean<FeedbackBatchOtpRecord>().exec();
}

/** Trả trạng thái không nhạy cảm để frontend hiển thị form xác nhận mà không lộ hash OTP hoặc số điện thoại. */
export async function findFeedbackBatchOtpStatus(feedbackId: string): Promise<Pick<FeedbackBatchOtpRecord, 'feedbackId' | 'status' | 'expiresAt' | 'verifiedAt'> | null> {
  return FeedbackBatchOtpMongoModel.findOne({ feedbackId })
    .select({ _id: 0, feedbackId: 1, status: 1, expiresAt: 1, verifiedAt: 1 })
    .lean<Pick<FeedbackBatchOtpRecord, 'feedbackId' | 'status' | 'expiresAt' | 'verifiedAt'>>()
    .exec();
}
