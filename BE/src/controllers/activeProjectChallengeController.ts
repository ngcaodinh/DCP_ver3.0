import type { Response } from 'express';
import { z } from 'zod';
import type { AuthenticatedRequest } from '../middleware/authenticationMiddleware';
import { listActiveProjectChallenges } from '../models/activeProjectChallengeModel';
import { sendErrorFromUnknown, sendSuccessResponse } from '../utils/apiResponse';
import { ApplicationError } from '../utils/applicationError';

/** Trả lịch sử khiếu nại ACTIVE của đúng auditor đã được middleware kiểm quyền hiện hành. */
export async function handleListActiveProjectChallenges(request: AuthenticatedRequest, response: Response): Promise<void> {
  try {
    if (!request.authenticatedUser) throw new ApplicationError('Cần đăng nhập.', 401, 'UNAUTHENTICATED');
    const page = z.coerce.number().int().min(1).max(10000).default(1).safeParse(request.query.page);
    if (!page.success) throw new ApplicationError('Trang không hợp lệ.', 400, 'VALIDATION_ERROR');
    const items = await listActiveProjectChallenges(request.authenticatedUser.userId, page.data);
    sendSuccessResponse(response, 200, 'Khiếu nại dự án ACTIVE.', { items, page: page.data, pageSize: 25 });
  } catch (error) { sendErrorFromUnknown(response, error, 'Không thể đọc khiếu nại ACTIVE.'); }
}
