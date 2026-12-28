import type { Response } from 'express';
import { z } from 'zod';
import type { AuthenticatedRequest } from '../middleware/authenticationMiddleware';
import { createQfAdvanceRequest } from '../services/qfAdvance.service';
import { listQfAdvances } from '../models/qfAdvanceModel';
import { sendErrorFromUnknown, sendErrorResponse, sendSuccessResponse } from '../utils/apiResponse';

const createQfAdvanceSchema = z.object({
  projectId: z.string().trim().min(1).max(120),
  roundId: z.string().trim().min(1).max(120),
  beneficiaryLegalEntityId: z.string().trim().min(1).max(160),
  amount: z.coerce.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  collateral: z.object({
    guarantorLegalEntityId: z.string().trim().min(1).max(160),
    agreementNumber: z.string().trim().min(1).max(160),
    guaranteedAmount: z.coerce.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    expiresAt: z.coerce.date(),
    documentCid: z.string().trim().min(1).max(300)
  }).strict()
}).strict();

/** Đọc sổ khoản ứng của một Round sau middleware xác minh vai quản trị hiện hành. */
export async function handleListQfAdvances(request: AuthenticatedRequest, response: Response): Promise<void> {
  const query = z.object({ roundId: z.string().trim().min(1).max(120), page: z.coerce.number().int().min(1).max(10_000).default(1) }).strict().safeParse(request.query);
  if (!query.success) { sendErrorResponse(response, 400, 'Bộ lọc khoản ứng không hợp lệ.', 'VALIDATION_ERROR'); return; }
  try { sendSuccessResponse(response, 200, 'Đã lấy sổ khoản ứng.', await listQfAdvances(query.data.roundId, query.data.page)); }
  catch (error) { sendErrorFromUnknown(response, error, 'Không thể lấy sổ khoản ứng.'); }
}

/** Tạo khoản tạm ứng sau khi người có thẩm quyền đã xác thực bảo lãnh pháp nhân ngoài chuỗi. */
export async function handleCreateQfAdvance(request: AuthenticatedRequest, response: Response): Promise<void> {
  const parsedPayload = createQfAdvanceSchema.safeParse(request.body);
  if (!parsedPayload.success || !request.authenticatedUser) {
    sendErrorResponse(response, 400, 'Hồ sơ khoản tạm ứng không hợp lệ.', 'VALIDATION_ERROR');
    return;
  }
  try {
    const advance = await createQfAdvanceRequest({
      ...parsedPayload.data,
      collateral: {
        ...parsedPayload.data.collateral,
        verifiedBy: request.authenticatedUser.userId,
        verifiedAt: new Date()
      }
    });
    sendSuccessResponse(response, 201, 'Tạo khoản tạm ứng thành công.', advance);
  } catch (error) {
    sendErrorFromUnknown(response, error, 'Không thể tạo khoản tạm ứng.');
  }
}
