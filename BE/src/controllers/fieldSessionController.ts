import type { Response } from 'express';
import type { AuthenticatedRequest } from '../middleware/authenticationMiddleware';
import { appendTrackPoints, closeFieldSession, openFieldSession } from '../services/fieldSession.service';
import { sendErrorFromUnknown, sendErrorResponse, sendSuccessResponse } from '../utils/apiResponse';
import { appendFieldSessionTrackPointsSchema, openFieldSessionSchema, validateFieldSessionId } from '../validators/fieldSessionValidator';

/** Mở phiên thực địa từ thao tác người dùng và trả metadata cần lưu offline, không trả khóa bí mật. */
export async function handleOpenFieldSession(request: AuthenticatedRequest, response: Response): Promise<void> {
  if (!request.authenticatedUser) return sendErrorResponse(response, 401, 'Bạn chưa đăng nhập.', 'UNAUTHENTICATED');
  const parsed = openFieldSessionSchema.safeParse(request.body);
  if (!parsed.success) return sendErrorResponse(response, 400, 'Dữ liệu mở phiên không hợp lệ.', 'VALIDATION_ERROR');
  try {
    const session = await openFieldSession({
      auditorUserId: request.authenticatedUser.userId,
      userRole: request.authenticatedUser.role,
      ...parsed.data
    });
    sendSuccessResponse(response, 201, 'Đã bắt đầu chuyến thực địa.', {
      fieldSessionId: session.fieldSessionId,
      projectId: session.projectId,
      startedAt: session.startedAt,
      sessionKeyId: session.sessionKeyId,
      sessionKeyExpiresAt: session.sessionKeyExpiresAt,
      maxPhotoCount: session.maxPhotoCount,
      clockOffsetAtSessionStartMs: session.clockOffsetAtSessionStartMs,
      status: session.status
    });
  } catch (error) { sendErrorFromUnknown(response, error, 'Không thể mở phiên thực địa.'); }
}

/** Nhận batch track nhỏ, idempotent theo thời điểm đo và không cho user khác gắn vị trí vào phiên. */
export async function handleAppendFieldSessionTrackPoints(request: AuthenticatedRequest, response: Response): Promise<void> {
  if (!request.authenticatedUser) return sendErrorResponse(response, 401, 'Bạn chưa đăng nhập.', 'UNAUTHENTICATED');
  const fieldSessionId = validateFieldSessionId(request.params);
  const parsed = appendFieldSessionTrackPointsSchema.safeParse(request.body);
  if (!fieldSessionId || !parsed.success) return sendErrorResponse(response, 400, 'Dữ liệu track phiên không hợp lệ.', 'VALIDATION_ERROR');
  try {
    const session = await appendTrackPoints({ fieldSessionId, auditorUserId: request.authenticatedUser.userId, trackPoints: parsed.data.trackPoints });
    sendSuccessResponse(response, 200, 'Đã lưu track phiên thực địa.', { fieldSessionId: session.fieldSessionId, trackPointCount: session.trackPoints.length, status: session.status });
  } catch (error) { sendErrorFromUnknown(response, error, 'Không thể lưu track phiên thực địa.'); }
}

/** Đóng phiên để hậu kiểm dùng được mốc GNSS phía sau các ảnh trong hành trình. */
export async function handleCloseFieldSession(request: AuthenticatedRequest, response: Response): Promise<void> {
  if (!request.authenticatedUser) return sendErrorResponse(response, 401, 'Bạn chưa đăng nhập.', 'UNAUTHENTICATED');
  const fieldSessionId = validateFieldSessionId(request.params);
  if (!fieldSessionId) return sendErrorResponse(response, 400, 'Mã phiên thực địa không hợp lệ.', 'VALIDATION_ERROR');
  try {
    const session = await closeFieldSession(fieldSessionId, request.authenticatedUser.userId);
    sendSuccessResponse(response, 200, 'Đã đóng chuyến thực địa.', { fieldSessionId: session.fieldSessionId, endedAt: session.endedAt, trackPointCount: session.trackPoints.length, status: session.status });
  } catch (error) { sendErrorFromUnknown(response, error, 'Không thể đóng phiên thực địa.'); }
}
