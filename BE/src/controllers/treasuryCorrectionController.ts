import type { Response } from 'express';
import { z } from 'zod';
import type { AuthenticatedRequest } from '../middleware/authenticationMiddleware';
import { applyTreasuryCorrection, createTreasuryCorrection, getTreasuryCorrection, listTreasuryCorrections,
  prepareTreasuryCorrectionSignature, submitTreasuryCorrectionSignature } from '../services/treasuryCorrection.service';
import { ApplicationError } from '../utils/applicationError';
import { sendErrorFromUnknown, sendSuccessResponse } from '../utils/apiResponse';

/** Đọc actor và mã hồ sơ ở boundary; không truy vấn bằng đối tượng do người dùng truyền vào. */
function correctionActor(request: AuthenticatedRequest): { userId: string; correctionId: string } {
  if (!request.authenticatedUser) throw new ApplicationError('Cần đăng nhập.', 401, 'UNAUTHENTICATED');
  const parsed = z.string().uuid().safeParse(request.params.correctionId);
  if (!parsed.success) throw new ApplicationError('Mã hồ sơ không hợp lệ.', 400, 'VALIDATION_ERROR');
  return { userId: request.authenticatedUser.userId, correctionId: parsed.data };
}

/** Lập hồ sơ từ funding và lý do; từ chối amount, evidence và quyền tự khai từ client. */
export async function handleCreateTreasuryCorrection(request: AuthenticatedRequest, response: Response): Promise<void> {
  try {
    const parsed = z.object({ correctionId: z.string().uuid(), fundingId: z.string().uuid(), reason: z.string().trim().min(20).max(1000) }).strict().safeParse(request.body);
    if (!parsed.success) throw new ApplicationError('Hồ sơ sửa không hợp lệ.', 400, 'VALIDATION_ERROR');
    sendSuccessResponse(response, 201, 'Đã tạo hồ sơ sửa đối soát.', await createTreasuryCorrection(request.authenticatedUser?.userId || '', parsed.data));
  } catch (error) { sendErrorFromUnknown(response, error, 'Không tạo được hồ sơ sửa.'); }
}

/** Danh sách có phân trang và quyền hiện hành, không tải chứng từ ngân hàng. */
export async function handleListTreasuryCorrections(request: AuthenticatedRequest, response: Response): Promise<void> {
  try {
    const page = z.coerce.number().int().min(1).max(10000).default(1).safeParse(request.query.page);
    if (!page.success) throw new ApplicationError('Trang không hợp lệ.', 400, 'VALIDATION_ERROR');
    sendSuccessResponse(response, 200, 'Hồ sơ sửa đối soát.', await listTreasuryCorrections(request.authenticatedUser?.userId || '', page.data));
  } catch (error) { sendErrorFromUnknown(response, error, 'Không đọc được danh sách đối soát.'); }
}

/** Chi tiết gồm số trước/sau và tiến độ chữ ký được xác minh lại. */
export async function handleGetTreasuryCorrection(request: AuthenticatedRequest, response: Response): Promise<void> {
  try { const actor = correctionActor(request); sendSuccessResponse(response, 200, 'Chi tiết đối soát.', await getTreasuryCorrection(actor.userId, actor.correctionId)); }
  catch (error) { sendErrorFromUnknown(response, error, 'Không đọc được hồ sơ sửa.'); }
}

/** Cấp payload ký riêng cho đối soát, không nhận nonce/deadline từ client. */
export async function handlePrepareTreasuryCorrectionSignature(request: AuthenticatedRequest, response: Response): Promise<void> {
  try {
    const actor = correctionActor(request);
    if (!z.object({}).strict().safeParse(request.body).success) throw new ApplicationError('Yêu cầu ký không nhận nội dung bổ sung.', 400, 'VALIDATION_ERROR');
    sendSuccessResponse(response, 200, 'Nội dung ký đối soát.', await prepareTreasuryCorrectionSignature(actor.userId, actor.correctionId));
  } catch (error) { sendErrorFromUnknown(response, error, 'Chưa thể ký hồ sơ sửa.'); }
}

/** Consume challenge sau khi service kiểm chữ ký và quyền hiện tại. */
export async function handleSubmitTreasuryCorrectionSignature(request: AuthenticatedRequest, response: Response): Promise<void> {
  try {
    const actor = correctionActor(request);
    const parsed = z.object({ signingRequestId: z.string().uuid(), signature: z.string().regex(/^0x(?:[a-fA-F0-9]{2}){1,8192}$/) }).strict().safeParse(request.body);
    if (!parsed.success) throw new ApplicationError('Chữ ký không hợp lệ.', 400, 'VALIDATION_ERROR');
    await submitTreasuryCorrectionSignature(actor.userId, actor.correctionId, parsed.data.signingRequestId, parsed.data.signature);
    sendSuccessResponse(response, 200, 'Đã nhận chữ ký đối soát.', {});
  } catch (error) { sendErrorFromUnknown(response, error, 'Chưa nhận được chữ ký.'); }
}

/** Vận hành áp dụng bản đã đủ sáu chữ ký; không có đường bỏ qua quorum. */
export async function handleApplyTreasuryCorrection(request: AuthenticatedRequest, response: Response): Promise<void> {
  try {
    const actor = correctionActor(request);
    if (!z.object({}).strict().safeParse(request.body).success) throw new ApplicationError('Không được đổi nội dung lúc áp dụng.', 400, 'VALIDATION_ERROR');
    await applyTreasuryCorrection(actor.userId, actor.correctionId);
    sendSuccessResponse(response, 200, 'Đã ghi bản sửa, giữ nguyên lịch sử.', {});
  } catch (error) { sendErrorFromUnknown(response, error, 'Chưa áp dụng được bản sửa.'); }
}
