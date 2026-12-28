import type { Request, Response } from 'express';
import { z } from 'zod';
import type { AuthenticatedRequest } from '../middleware/authenticationMiddleware';
import { confirmDaoBankDeposit, confirmDaoFunding, createDaoFunding, listDaoFunding, prepareDaoFunding, recoverDaoPaymentLink } from '../services/daoFunding.service';
import { ApplicationError } from '../utils/applicationError';
import { sendErrorFromUnknown, sendSuccessResponse } from '../utils/apiResponse';

/** Lấy actor đã xác thực và UUID khoản nạp trước truy vấn dữ liệu. */
function fundingActor(request: AuthenticatedRequest) {
  if (!request.authenticatedUser) throw new ApplicationError('Cần đăng nhập.', 401, 'UNAUTHENTICATED');
  const parsed = z.string().uuid().safeParse(request.params.fundingId);
  if (!parsed.success) throw new ApplicationError('Mã khoản nạp không hợp lệ.', 400, 'VALIDATION_ERROR');
  return { userId: request.authenticatedUser.userId, fundingId: parsed.data };
}

/** Tạo link riêng cho tiền DAO; không nhận cờ đã trả tiền hoặc số hạn mức từ client. */
export async function handleCreateDaoFunding(request: AuthenticatedRequest, response: Response): Promise<void> {
  try {
    const parsed = z.object({ fundingId: z.string().uuid(), amountVnd: z.number().int().safe().min(10_000) }).strict().safeParse(request.body);
    if (!parsed.success) throw new ApplicationError('Khoản nạp DAO không hợp lệ.', 400, 'VALIDATION_ERROR');
    sendSuccessResponse(response, 201, 'Đã tạo yêu cầu nạp dự trữ.', await createDaoFunding(request.authenticatedUser?.userId || '', parsed.data.fundingId, parsed.data.amountVnd));
  } catch (error) { sendErrorFromUnknown(response, error, 'Không thể tạo khoản nạp dự trữ.'); }
}

/** Danh sách phân trang chỉ dành cho vận hành được phép nạp dự trữ. */
export async function handleListDaoFunding(request: AuthenticatedRequest, response: Response): Promise<void> {
  try {
    const parsed = z.coerce.number().int().min(1).max(10_000).default(1).safeParse(request.query.page);
    if (!parsed.success) throw new ApplicationError('Trang không hợp lệ.', 400, 'VALIDATION_ERROR');
    sendSuccessResponse(response, 200, 'Danh sách nạp dự trữ.', await listDaoFunding(request.authenticatedUser?.userId || '', parsed.data));
  } catch (error) { sendErrorFromUnknown(response, error, 'Không thể đọc khoản nạp dự trữ.'); }
}

/** Trả calldata fundVault sau khi xác nhận tiền thực; ví người vận hành tự gửi. */
export async function handlePrepareDaoFunding(request: AuthenticatedRequest, response: Response): Promise<void> {
  try {
    const actor = fundingActor(request);
    sendSuccessResponse(response, 200, 'Giao dịch cấp hạn mức.', await prepareDaoFunding(actor.userId, actor.fundingId));
  } catch (error) { sendErrorFromUnknown(response, error, 'Chưa thể cấp hạn mức dự trữ.'); }
}

/** Khôi phục link từ PayOS bằng mã đã lưu, không cho client chọn orderCode hoặc tự khai đã trả tiền. */
export async function handleRecoverDaoPaymentLink(request: AuthenticatedRequest, response: Response): Promise<void> {
  try {
    const actor = fundingActor(request);
    if (!z.object({}).strict().safeParse(request.body).success) throw new ApplicationError('Không nhận dữ liệu thay đổi khoản nạp khi khôi phục link.', 400, 'VALIDATION_ERROR');
    sendSuccessResponse(response, 200, 'Đã đối soát link thanh toán.', await recoverDaoPaymentLink(actor.userId, actor.fundingId));
  } catch (error) { sendErrorFromUnknown(response, error, 'Chưa khôi phục được link thanh toán.'); }
}

/** Xác minh receipt thay vì tin trạng thái thành công do ví gửi về. */
export async function handleConfirmDaoFunding(request: AuthenticatedRequest, response: Response): Promise<void> {
  try {
    const actor = fundingActor(request);
    const parsed = z.object({ transactionHash: z.string().regex(/^0x[a-fA-F0-9]{64}$/) }).strict().safeParse(request.body);
    if (!parsed.success) throw new ApplicationError('Mã giao dịch không hợp lệ.', 400, 'VALIDATION_ERROR');
    await confirmDaoFunding(actor.userId, actor.fundingId, parsed.data.transactionHash);
    sendSuccessResponse(response, 200, 'Đã xác nhận hạn mức dự trữ.', {});
  } catch (error) { sendErrorFromUnknown(response, error, 'Chưa xác nhận được hạn mức.'); }
}

/** Callback chỉ xác nhận chứng từ có chữ ký và ghi nguồn DAO, không ghi token của dự án. */
export async function handleDaoFundingWebhook(request: Request, response: Response): Promise<void> {
  try {
    await confirmDaoBankDeposit(request.body);
    sendSuccessResponse(response, 200, 'Đã xác nhận tiền nạp DAO.', {});
  } catch (error) { sendErrorFromUnknown(response, error, 'Chưa xác nhận được tiền nạp DAO.'); }
}
