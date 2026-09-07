import crypto from 'crypto';
import { BeneficiaryFeedbackModel } from '../models/beneficiaryFeedbackModel';
import {
  createFeedbackBatchOtp,
  findFeedbackBatchOtpForVerification,
  findFeedbackBatchOtpStatus,
  transitionFeedbackBatchOtp,
  type FeedbackBatchOtpRecord
} from '../models/feedbackBatchOtpModel';
import { getPublicFeedbackFrontendUrl } from '../config/publicFeedbackRuntimeConfig';
import { sendSms } from './sms.service';
import { invalidatePublicFeedbackStatsCache } from './publicFeedback.service';
import { ApplicationError } from '../utils/applicationError';

const OTP_EXPIRY_MS = 15 * 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;
const DEVELOPMENT_OTP_HMAC_KEY = 'dcp-feedback-batch-otp-development-key-rotate-me';

/** Lấy HMAC key để mã 6 số không thể bị dò từ hash trong database; production luôn fail-closed khi thiếu key. */
function getOtpHmacKey(): string {
  const configured = String(process.env.FEEDBACK_BATCH_OTP_HMAC_KEY || '').trim();
  if (configured) return configured;
  if (process.env.NODE_ENV === 'production') {
    throw new ApplicationError('Thiếu FEEDBACK_BATCH_OTP_HMAC_KEY cho xác thực OTP feedback batch.', 503, 'BLOCKCHAIN_UNAVAILABLE');
  }
  return DEVELOPMENT_OTP_HMAC_KEY;
}

/** Chuẩn hoá số điện thoại chỉ trong bộ nhớ trước khi HMAC, tránh lưu raw PII vào bất kỳ model nào. */
function normalizePhoneForHash(phone: string): string {
  return phone.replace(/[\s\-./()]/g, '');
}

/** Tạo HMAC cố định thời gian cho OTP hoặc số điện thoại để dữ liệu database không tiết lộ giá trị thô. */
function hashOtpValue(value: string, purpose: 'OTP' | 'PHONE'): string {
  return crypto.createHmac('sha256', getOtpHmacKey()).update(`DCP:FEEDBACK_BATCH:${purpose}:${value}`).digest('hex');
}

/** Sinh OTP sáu chữ số bằng crypto thay vì Math.random để không thể dự đoán từ trạng thái process. */
function generateOtpCode(): string {
  return crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');
}

/** Đóng feedback batch thành expired khi OTP quá hạn hoặc vượt attempt, bảo đảm không thể lọt vào aggregate public. */
async function expireFeedbackBatchOtp(otp: FeedbackBatchOtpRecord): Promise<void> {
  await transitionFeedbackBatchOtp(otp.feedbackId, 'PENDING', { $set: { status: 'EXPIRED' } });
  await BeneficiaryFeedbackModel.updateOne(
    { feedbackId: otp.feedbackId, source: 'batch', batchVerificationStatus: 'pendingVerification' },
    { $set: { batchVerificationStatus: 'expired' } }
  ).exec();
}

/** Phát OTP sau khi batch đã insert; SMS chỉ chứa link xác nhận và mã, raw phone không đi vào log/model. */
export async function issueFeedbackBatchOtp(input: { feedbackId: string; beneficiaryPhone: string }): Promise<{ delivered: boolean }> {
  const code = generateOtpCode();
  const expiresAt = new Date(Date.now() + OTP_EXPIRY_MS);
  await createFeedbackBatchOtp({
    feedbackId: input.feedbackId,
    phoneHash: hashOtpValue(normalizePhoneForHash(input.beneficiaryPhone), 'PHONE'),
    otpHash: hashOtpValue(code, 'OTP'),
    verificationAttemptCount: 0,
    maxAttempts: OTP_MAX_ATTEMPTS,
    status: 'PENDING',
    expiresAt,
    verifiedAt: null
  });
  const verificationUrl = `${getPublicFeedbackFrontendUrl()}/feedback/verify/${encodeURIComponent(input.feedbackId)}`;
  const delivery = await sendSms({
    to: input.beneficiaryPhone,
    body: `DCP: ma xac nhan phan hoi ${code}. Het han sau 15 phut. Xac nhan: ${verificationUrl}`
  });
  return { delivered: delivery.success };
}

/** Xác minh mã OTP bằng compare constant-time, CAS attempt và chỉ publish batch feedback sau khi xác thực thành công. */
export async function verifyFeedbackBatchOtp(input: { feedbackId: string; code: string }): Promise<{ feedbackId: string; status: 'verified' }> {
  if (!/^\d{6}$/.test(input.code)) throw new ApplicationError('Mã OTP phải gồm đúng sáu chữ số.', 400, 'VALIDATION_ERROR');
  const otp = await findFeedbackBatchOtpForVerification(input.feedbackId);
  if (!otp) throw new ApplicationError('Không tìm thấy OTP cho feedback batch.', 404, 'NOT_FOUND');
  if (otp.status === 'VERIFIED') return { feedbackId: input.feedbackId, status: 'verified' };
  if (otp.status === 'EXPIRED' || otp.expiresAt <= new Date() || otp.verificationAttemptCount >= otp.maxAttempts) {
    await expireFeedbackBatchOtp(otp);
    throw new ApplicationError('Mã OTP đã hết hạn hoặc vượt số lần thử cho phép.', 409, otp.verificationAttemptCount >= otp.maxAttempts ? 'RATE_LIMIT_EXCEEDED' : 'REQUEST_EXPIRED');
  }
  const expectedHash = Buffer.from(otp.otpHash, 'hex');
  const actualHash = Buffer.from(hashOtpValue(input.code, 'OTP'), 'hex');
  const isCorrect = expectedHash.length === actualHash.length && crypto.timingSafeEqual(expectedHash, actualHash);
  if (!isCorrect) {
    const nextAttemptCount = otp.verificationAttemptCount + 1;
    const updated = await transitionFeedbackBatchOtp(otp.feedbackId, 'PENDING', {
      $inc: { verificationAttemptCount: 1 },
      $set: nextAttemptCount >= otp.maxAttempts ? { status: 'EXPIRED' } : {}
    }, otp.verificationAttemptCount);
    if (!updated) {
      // Request song song có thể vừa ghi attempt hoặc xác thực đúng; không được ghi đè trạng thái mới hơn.
      throw new ApplicationError('OTP vừa được xử lý bởi yêu cầu khác, vui lòng kiểm tra lại trạng thái.', 409, 'CONFLICT');
    }
    if (updated?.status === 'EXPIRED') {
      await expireFeedbackBatchOtp({ ...otp, verificationAttemptCount: nextAttemptCount });
      throw new ApplicationError('Bạn đã vượt số lần thử OTP cho phép.', 429, 'RATE_LIMIT_EXCEEDED');
    }
    throw new ApplicationError('Mã OTP không chính xác.', 400, 'VALIDATION_ERROR');
  }
  const verifiedAt = new Date();
  const claimed = await transitionFeedbackBatchOtp(otp.feedbackId, 'PENDING', { $set: { status: 'VERIFIED', verifiedAt } });
  if (!claimed) throw new ApplicationError('OTP vừa được xử lý bởi yêu cầu khác.', 409, 'CONFLICT');
  const feedback = await BeneficiaryFeedbackModel.findOneAndUpdate(
    { feedbackId: otp.feedbackId, source: 'batch', batchVerificationStatus: 'pendingVerification' },
    { $set: { batchVerificationStatus: 'verified' } },
    { returnDocument: 'after' }
  ).lean<{ projectId: string }>().exec();
  if (!feedback) throw new ApplicationError('Feedback batch không còn ở trạng thái chờ xác thực.', 409, 'CONFLICT');
  invalidatePublicFeedbackStatsCache(feedback.projectId);
  return { feedbackId: otp.feedbackId, status: 'verified' };
}

/** Trả trạng thái xác thực tối thiểu cho trang công khai, không cho lộ số điện thoại hay hash OTP. */
export async function getFeedbackBatchOtpVerificationStatus(feedbackId: string): Promise<{ feedbackId: string; status: 'pendingVerification' | 'verified' | 'expired'; expiresAt: Date | null }> {
  const otp = await findFeedbackBatchOtpStatus(feedbackId);
  if (!otp) throw new ApplicationError('Không tìm thấy yêu cầu xác thực feedback batch.', 404, 'NOT_FOUND');
  if (otp.status === 'PENDING' && otp.expiresAt <= new Date()) {
    const fullOtp = await findFeedbackBatchOtpForVerification(feedbackId);
    if (fullOtp) await expireFeedbackBatchOtp(fullOtp);
    return { feedbackId, status: 'expired', expiresAt: otp.expiresAt };
  }
  return {
    feedbackId,
    status: otp.status === 'PENDING' ? 'pendingVerification' : otp.status === 'VERIFIED' ? 'verified' : 'expired',
    expiresAt: otp.expiresAt
  };
}

/** Xuất chính sách OTP để test và UI luôn dùng đúng giới hạn backend. */
export const FEEDBACK_BATCH_OTP_POLICY = { expiryMinutes: OTP_EXPIRY_MS / 60_000, maxAttempts: OTP_MAX_ATTEMPTS } as const;
