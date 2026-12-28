import type { Request, Response } from 'express';
import { z } from 'zod';
import type { AuthenticatedRequest } from '../middleware/authenticationMiddleware';
import { confirmOperatingBankDeposit, createOperatingFunding, listOperatingFunding, recoverOperatingPaymentLink } from '../services/operatingFunding.service';
import { ApplicationError } from '../utils/applicationError';
import { sendErrorFromUnknown, sendSuccessResponse } from '../utils/apiResponse';

/** Lấy chủ tiền từ phiên đăng nhập; không nhận định danh chủ tiền do browser gửi. */
function fundingActor(request: AuthenticatedRequest): string {
  if (!request.authenticatedUser) throw new ApplicationError('Cần đăng nhập.', 401, 'UNAUTHENTICATED');
  return request.authenticatedUser.userId;
}

/** Tạo yêu cầu nạp kinh phí riêng, chưa xác nhận tiền nhận hoặc phí đã chi. */
export async function handleCreateOperatingFunding(request: AuthenticatedRequest, response: Response): Promise<void> {
  try {
    const actor = fundingActor(request);
    const parsed = z.object({ fundingId: z.string().uuid(), amountVnd: z.number().int().safe().min(10_000) }).strict().safeParse(request.body);
    if (!parsed.success) throw new ApplicationError('Khoản nạp kinh phí không hợp lệ.', 400, 'VALIDATION_ERROR');
    sendSuccessResponse(response, 201, 'Đã tạo yêu cầu nạp kinh phí.', await createOperatingFunding(actor, parsed.data.fundingId, parsed.data.amountVnd));
  } catch (error) { sendErrorFromUnknown(response, error, 'Không thể tạo khoản nạp kinh phí.'); }
}

/** Đọc các khoản nạp của chủ tiền hiện hành theo trang. */
export async function handleListOperatingFunding(request: AuthenticatedRequest, response: Response): Promise<void> {
  try {
    const actor = fundingActor(request);
    const parsed = z.coerce.number().int().min(1).max(10_000).default(1).safeParse(request.query.page);
    if (!parsed.success) throw new ApplicationError('Trang không hợp lệ.', 400, 'VALIDATION_ERROR');
    sendSuccessResponse(response, 200, 'Danh sách nạp kinh phí.', await listOperatingFunding(actor, parsed.data));
  } catch (error) { sendErrorFromUnknown(response, error, 'Không thể đọc khoản nạp kinh phí.'); }
}

/** Tra lại link đã tạo bằng mã lưu trên server, không phát lệnh tạo thanh toán mới. */
export async function handleRecoverOperatingPaymentLink(request: AuthenticatedRequest, response: Response): Promise<void> {
  try {
    const actor = fundingActor(request);
    const parsed = z.string().uuid().safeParse(request.params.fundingId);
    if (!parsed.success || !z.object({}).strict().safeParse(request.body).success) {
      throw new ApplicationError('Yêu cầu khôi phục link không hợp lệ.', 400, 'VALIDATION_ERROR');
    }
    sendSuccessResponse(response, 200, 'Đã đối soát link thanh toán.', await recoverOperatingPaymentLink(actor, parsed.data));
  } catch (error) { sendErrorFromUnknown(response, error, 'Chưa khôi phục được link thanh toán.'); }
}

/** Chứng từ có chữ ký PayOS chỉ ghi tiền nạp kinh phí, không mint hoặc cấp hạn mức DAO. */
export async function handleOperatingFundingWebhook(request: Request, response: Response): Promise<void> {
  try {
    await confirmOperatingBankDeposit(request.body);
    sendSuccessResponse(response, 200, 'Đã xác nhận tiền nạp kinh phí.', {});
  } catch (error) { sendErrorFromUnknown(response, error, 'Chưa xác nhận được tiền nạp kinh phí.'); }
}
