import type { Response } from 'express';
import { z } from 'zod';
import type { AuthenticatedRequest } from '../middleware/authenticationMiddleware';
import { claimQrAnchorWindow, issueQrAnchorWindow, QR_ANCHOR_MAX_RADIUS_METERS, QR_ANCHOR_MIN_RADIUS_METERS } from '../services/qrAnchorWindow.service';
import { sendErrorFromUnknown, sendErrorResponse, sendSuccessResponse } from '../utils/apiResponse';

const coordinateSchema = z.object({
  latitude: z.number().finite().min(-90).max(90),
  longitude: z.number().finite().min(-180).max(180)
}).strict();

const createQrAnchorBodySchema = coordinateSchema.extend({
  radiusMeters: z.number().finite().min(QR_ANCHOR_MIN_RADIUS_METERS).max(QR_ANCHOR_MAX_RADIUS_METERS)
}).strict();

const claimQrAnchorBodySchema = coordinateSchema.extend({
  token: z.string().regex(/^[A-Za-z0-9_-]{40,128}$/)
}).strict();

/** Đọc UUID từ param để controller không chuyển định danh chưa kiểm tra xuống service. */
function readUuidParam(value: string | undefined): string | null {
  const parsed = z.string().trim().uuid().safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** Phát hành payload QR có hạn dùng cho tổ chức sở hữu project và field session được chỉ định. */
export async function handleIssueQrAnchorWindow(
  request: AuthenticatedRequest,
  response: Response
): Promise<void> {
  if (!request.authenticatedUser) {
    sendErrorResponse(response, 401, 'Bạn chưa đăng nhập.', 'UNAUTHENTICATED');
    return;
  }
  const projectId = request.params.projectId?.trim();
  const fieldSessionId = readUuidParam(request.params.fieldSessionId);
  const parsedBody = createQrAnchorBodySchema.safeParse(request.body);
  if (!projectId || !fieldSessionId || !parsedBody.success) {
    sendErrorResponse(response, 400, 'Dữ liệu phát hành QR không hợp lệ.', 'VALIDATION_ERROR');
    return;
  }

  try {
    const issued = await issueQrAnchorWindow({
      projectId,
      fieldSessionId,
      issuedByUserId: request.authenticatedUser.userId,
      anchor: { latitude: parsedBody.data.latitude, longitude: parsedBody.data.longitude },
      radiusMeters: parsedBody.data.radiusMeters
    });
    sendSuccessResponse(response, 201, 'Đã phát hành mã QR mốc neo.', issued);
  } catch (error) {
    sendErrorFromUnknown(response, error, 'Không thể phát hành mã QR mốc neo.');
  }
}

/** Tiêu thụ token QR một lần sau khi server kiểm tra chủ session và khoảng cách Haversine. */
export async function handleClaimQrAnchorWindow(
  request: AuthenticatedRequest,
  response: Response
): Promise<void> {
  if (!request.authenticatedUser) {
    sendErrorResponse(response, 401, 'Bạn chưa đăng nhập.', 'UNAUTHENTICATED');
    return;
  }
  const qrAnchorWindowId = readUuidParam(request.params.qrAnchorWindowId);
  const parsedBody = claimQrAnchorBodySchema.safeParse(request.body);
  if (!qrAnchorWindowId || !parsedBody.success) {
    sendErrorResponse(response, 400, 'Dữ liệu quét QR không hợp lệ.', 'VALIDATION_ERROR');
    return;
  }

  try {
    const claimed = await claimQrAnchorWindow({
      qrAnchorWindowId,
      token: parsedBody.data.token,
      scannerUserId: request.authenticatedUser.userId,
      reportedLocation: { latitude: parsedBody.data.latitude, longitude: parsedBody.data.longitude }
    });
    sendSuccessResponse(response, 200, 'Đã xác nhận quét QR mốc neo.', claimed);
  } catch (error) {
    sendErrorFromUnknown(response, error, 'Không thể xác nhận quét QR mốc neo.');
  }
}
