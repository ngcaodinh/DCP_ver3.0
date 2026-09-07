import type { Request, Response } from 'express';
import { z } from 'zod';
import { sendErrorFromUnknown, sendErrorResponse, sendSuccessResponse } from '../utils/apiResponse';
import { getFeedbackBatchOtpVerificationStatus, verifyFeedbackBatchOtp } from '../services/feedbackBatchOtpVerification.service';

const feedbackIdSchema = z.object({ feedbackId: z.string().trim().min(1).max(200) });
const verifyOtpBodySchema = z.object({ code: z.string().trim().regex(/^\d{6}$/) }).strict();

/** Trả trạng thái tối thiểu để beneficiary biết mã còn hạn hay feedback đã được xác thực, không lộ PII. */
export async function handleGetFeedbackBatchOtpVerificationStatus(request: Request, response: Response): Promise<void> {
  const params = feedbackIdSchema.safeParse(request.params);
  if (!params.success) {
    sendErrorResponse(response, 400, 'Mã feedback không hợp lệ.', 'VALIDATION_ERROR');
    return;
  }
  try {
    sendSuccessResponse(response, 200, 'Đã lấy trạng thái xác thực feedback batch.', await getFeedbackBatchOtpVerificationStatus(params.data.feedbackId));
  } catch (error) {
    sendErrorFromUnknown(response, error, 'Không thể lấy trạng thái xác thực feedback batch.');
  }
}

/** Xác nhận OTP công khai với mã sáu số; service áp dụng max-attempt CAS và mới publish feedback batch. */
export async function handleVerifyFeedbackBatchOtp(request: Request, response: Response): Promise<void> {
  const params = feedbackIdSchema.safeParse(request.params);
  const body = verifyOtpBodySchema.safeParse(request.body);
  if (!params.success || !body.success) {
    sendErrorResponse(response, 400, 'Mã feedback hoặc OTP không hợp lệ.', 'VALIDATION_ERROR');
    return;
  }
  try {
    sendSuccessResponse(response, 200, 'Đã xác thực feedback batch.', await verifyFeedbackBatchOtp({ feedbackId: params.data.feedbackId, code: body.data.code }));
  } catch (error) {
    sendErrorFromUnknown(response, error, 'Không thể xác thực OTP feedback batch.');
  }
}
