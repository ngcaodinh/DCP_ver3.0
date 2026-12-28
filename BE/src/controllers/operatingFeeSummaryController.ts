import type { Response } from 'express';
import type { AuthenticatedRequest } from '../middleware/authenticationMiddleware';
import { getOperatingFeeSummary } from '../services/operatingFeeSummary.service';
import { sendErrorFromUnknown, sendSuccessResponse } from '../utils/apiResponse';
import { ApplicationError } from '../utils/applicationError';

/** Không nhận owner hoặc số phí từ client; chỉ đọc sổ của hồ sơ đã kiểm quyền. */
export async function handleGetOperatingFeeSummary(request: AuthenticatedRequest, response: Response): Promise<void> {
  response.setHeader('Cache-Control', 'no-store');
  try {
    if (!request.authenticatedUser) throw new ApplicationError('Cần đăng nhập.', 401, 'UNAUTHENTICATED');
    const summary = await getOperatingFeeSummary(request.authenticatedUser.userId, request.params.requestId);
    sendSuccessResponse(response, 200, 'Thông tin phí chuyển tiền.', summary);
  } catch (error) { sendErrorFromUnknown(response, error, 'Chưa đọc được thông tin phí.'); }
}
