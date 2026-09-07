import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  createOtp: vi.fn(),
  findOtp: vi.fn(),
  findStatus: vi.fn(),
  transitionOtp: vi.fn(),
  sendSms: vi.fn(),
  invalidate: vi.fn(),
  updateOne: vi.fn(),
  findOneAndUpdate: vi.fn()
}));

vi.mock('../../models/feedbackBatchOtpModel', () => ({
  createFeedbackBatchOtp: mocks.createOtp,
  findFeedbackBatchOtpForVerification: mocks.findOtp,
  findFeedbackBatchOtpStatus: mocks.findStatus,
  transitionFeedbackBatchOtp: mocks.transitionOtp
}));
vi.mock('../../models/beneficiaryFeedbackModel', () => ({
  BeneficiaryFeedbackModel: { updateOne: mocks.updateOne, findOneAndUpdate: mocks.findOneAndUpdate }
}));
vi.mock('../../services/sms.service', () => ({ sendSms: mocks.sendSms }));
vi.mock('../../services/publicFeedback.service', () => ({ invalidatePublicFeedbackStatsCache: mocks.invalidate }));

import {
  getFeedbackBatchOtpVerificationStatus,
  issueFeedbackBatchOtp,
  verifyFeedbackBatchOtp
} from '../../services/feedbackBatchOtpVerification.service';

/** Tạo query chain tối thiểu của Mongoose cho test update feedback mà không cần Mongo thật. */
function queryResult<T>(value: T) {
  return { lean: () => ({ exec: vi.fn().mockResolvedValue(value) }) };
}

describe('feedbackBatchOtpVerification service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NODE_ENV = 'test';
    mocks.sendSms.mockResolvedValue({ success: true });
    mocks.updateOne.mockReturnValue({ exec: vi.fn().mockResolvedValue({ modifiedCount: 1 }) });
    mocks.findOneAndUpdate.mockReturnValue(queryResult({ projectId: 'project-1' }));
  });

  it('sinh OTP hash, gửi SMS và chỉ chuyển feedback sang verified sau mã đúng', async () => {
    let storedOtp: Record<string, unknown> | undefined;
    mocks.createOtp.mockImplementation(async input => { storedOtp = input; return input; });
    const issuance = await issueFeedbackBatchOtp({ feedbackId: 'FB-1', beneficiaryPhone: '0901234567' });
    const smsBody = mocks.sendSms.mock.calls[0][0].body as string;
    const code = smsBody.match(/\b\d{6}\b/)?.[0];
    expect(issuance.delivered).toBe(true);
    expect(storedOtp).toMatchObject({ feedbackId: 'FB-1', status: 'PENDING', verificationAttemptCount: 0, maxAttempts: 5 });
    expect(storedOtp).not.toHaveProperty('code');
    expect(mocks.sendSms).toHaveBeenCalledWith(expect.objectContaining({ to: '0901234567' }));

    mocks.findOtp.mockResolvedValue({ ...storedOtp, status: 'PENDING', expiresAt: new Date(Date.now() + 60_000), verifiedAt: null });
    mocks.transitionOtp.mockResolvedValue({ status: 'VERIFIED' });
    const result = await verifyFeedbackBatchOtp({ feedbackId: 'FB-1', code: code || '000000' });

    expect(result).toEqual({ feedbackId: 'FB-1', status: 'verified' });
    expect(mocks.findOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ feedbackId: 'FB-1', batchVerificationStatus: 'pendingVerification' }),
      { $set: { batchVerificationStatus: 'verified' } },
      { returnDocument: 'after' }
    );
    expect(mocks.invalidate).toHaveBeenCalledWith('project-1');
  });

  it('đánh dấu expired và không publish feedback khi OTP đã hết hạn', async () => {
    mocks.findOtp.mockResolvedValue({ feedbackId: 'FB-expired', status: 'PENDING', expiresAt: new Date(0), verificationAttemptCount: 0, maxAttempts: 5, otpHash: '00' });
    mocks.transitionOtp.mockResolvedValue({ status: 'EXPIRED' });

    await expect(verifyFeedbackBatchOtp({ feedbackId: 'FB-expired', code: '123456' })).rejects.toMatchObject({ errorCode: 'REQUEST_EXPIRED' });
    expect(mocks.updateOne).toHaveBeenCalledWith(expect.objectContaining({ feedbackId: 'FB-expired' }), { $set: { batchVerificationStatus: 'expired' } });
    expect(mocks.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('chặn brute-force ở attempt cuối và chuyển trạng thái feedback sang expired', async () => {
    mocks.findOtp.mockResolvedValue({ feedbackId: 'FB-rate', status: 'PENDING', expiresAt: new Date(Date.now() + 60_000), verificationAttemptCount: 4, maxAttempts: 5, otpHash: '00' });
    mocks.transitionOtp.mockResolvedValue({ status: 'EXPIRED' });

    await expect(verifyFeedbackBatchOtp({ feedbackId: 'FB-rate', code: '123456' })).rejects.toMatchObject({ errorCode: 'RATE_LIMIT_EXCEEDED' });
    expect(mocks.transitionOtp).toHaveBeenCalledWith('FB-rate', 'PENDING', expect.objectContaining({ $inc: { verificationAttemptCount: 1 }, $set: { status: 'EXPIRED' } }), 4);
  });

  it('không ghi đè attempt khi một request OTP song song đã đổi trạng thái', async () => {
    mocks.findOtp.mockResolvedValue({ feedbackId: 'FB-race', status: 'PENDING', expiresAt: new Date(Date.now() + 60_000), verificationAttemptCount: 0, maxAttempts: 5, otpHash: '00' });
    mocks.transitionOtp.mockResolvedValue(null);

    await expect(verifyFeedbackBatchOtp({ feedbackId: 'FB-race', code: '123456' })).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(mocks.transitionOtp).toHaveBeenCalledWith('FB-race', 'PENDING', expect.objectContaining({ $inc: { verificationAttemptCount: 1 } }), 0);
    expect(mocks.updateOne).not.toHaveBeenCalled();
  });

  it('trả expired ở endpoint status khi OTP vừa quá hạn để batch không thể được tính công khai', async () => {
    mocks.findStatus.mockResolvedValue({ feedbackId: 'FB-status', status: 'PENDING', expiresAt: new Date(0), verifiedAt: null });
    mocks.findOtp.mockResolvedValue({ feedbackId: 'FB-status', status: 'PENDING', expiresAt: new Date(0), verificationAttemptCount: 0, maxAttempts: 5, otpHash: '00' });

    await expect(getFeedbackBatchOtpVerificationStatus('FB-status')).resolves.toEqual({ feedbackId: 'FB-status', status: 'expired', expiresAt: new Date(0) });
  });
});
