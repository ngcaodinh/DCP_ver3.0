import type { Response } from 'express';
import { z } from 'zod';
import type { AuthenticatedRequest } from '../middleware/authenticationMiddleware';
import { submitDisbursementFieldVerification } from '../services/disbursementFieldVerification.service';
import { capturedEvidencePhotoSchema } from '../validators/evidenceCaptureValidator';
import { ApplicationError } from '../utils/applicationError';
import { sendErrorFromUnknown, sendSuccessResponse } from '../utils/apiResponse';

export const disbursementFieldVerificationSchema = z.object({
  projectId: z.string().trim().min(1).max(100), batchIndex: z.number().int().min(2).max(1_000_000),
  note: z.string().trim().min(20).max(2000), photos: z.array(capturedEvidencePhotoSchema).min(1).max(5),
  clientSubmittedAt: z.string().datetime(),
  vatInvoiceCid: z.string().regex(/^(Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{20,255})$/).optional(),
  supplyContractCid: z.string().regex(/^(Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{20,255})$/).optional()
}).strict();

/** Kiểm tra payload và quyền auditor trước khi tiếp nhận ảnh theo đợt. */
export async function handleSubmitDisbursementFieldVerification(request: AuthenticatedRequest, response: Response): Promise<void> {
  try {
    if (!request.authenticatedUser) throw new ApplicationError('Cần đăng nhập.', 401, 'UNAUTHENTICATED');
    const parsed = disbursementFieldVerificationSchema.safeParse(request.body);
    if (!parsed.success) throw new ApplicationError('Biên bản theo đợt không hợp lệ.', 400, 'VALIDATION_ERROR');
    sendSuccessResponse(response, 201, 'Đã ghi nhận biên bản thực địa theo đợt.', await submitDisbursementFieldVerification(request.authenticatedUser.userId, parsed.data));
  } catch (error) { sendErrorFromUnknown(response, error, 'Không thể nộp biên bản theo đợt.'); }
}
