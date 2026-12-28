import type { Response } from 'express';
import { z } from 'zod';
import type { AuthenticatedRequest } from '../middleware/authenticationMiddleware';
import { listExecutorProjectDecisions } from '../models/executorProjectDecisionModel';
import { authorizeExecutorProjectDecision, proposeExecutorProjectDecision, getExecutorProjectDecisionDetail, prepareExecutorProjectSignature,
  submitExecutorProjectSignature, prepareExecutorProjectTransaction, confirmExecutorProjectTransaction } from '../services/executorProjectDecision.service';
import { ApplicationError } from '../utils/applicationError';
import { sendErrorFromUnknown, sendSuccessResponse } from '../utils/apiResponse';

const projectIdSchema = z.string().regex(/^[1-9]\d*$/).max(78);
const proposalSchema = z.object({ projectId: projectIdSchema, action: z.enum(['FREEZE', 'UNFREEZE', 'CLEAR_EVIDENCE', 'CLOSE_PROJECT', 'SLASH_AUDITOR']),
  penaltyFieldReportId: z.string().uuid().optional(),
  penaltyAmountVnd: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  lockId: z.string().regex(/^\d+$/).max(78).nullable().default(null), reason: z.string().trim().min(30).max(2000),
  evidenceCids: z.array(z.string().regex(/^[A-Za-z0-9]{20,256}$/)).min(1).max(20) }).strict();

/** Chỉ lấy danh tính từ phiên đã xác thực và UUID từ params, không tin actor trong body. */
function actor(request: AuthenticatedRequest, requireDecision = true): { userId: string; decisionId: string } {
  if (!request.authenticatedUser) throw new ApplicationError('Cần đăng nhập.', 401, 'UNAUTHENTICATED');
  const decisionId = requireDecision ? z.string().uuid().safeParse(request.params.decisionId) : null;
  if (decisionId && !decisionId.success) throw new ApplicationError('Mã đề xuất không hợp lệ.', 400, 'VALIDATION_ERROR');
  return { userId: request.authenticatedUser.userId, decisionId: decisionId?.success ? decisionId.data : '' };
}

/** Phân trang các đề xuất quản trị theo dự án đã kiểm quyền. */
export async function handleListExecutorProjectDecisions(request: AuthenticatedRequest, response: Response): Promise<void> {
  try {
    const { userId } = actor(request, false);
    const query = z.object({ projectId: projectIdSchema, page: z.coerce.number().int().min(1).max(10000).default(1) }).strict().safeParse(request.query);
    if (!query.success) throw new ApplicationError('Bộ lọc không hợp lệ.', 400, 'VALIDATION_ERROR');
    await authorizeExecutorProjectDecision(userId, query.data.projectId);
    sendSuccessResponse(response, 200, 'Danh sách đề xuất quản trị.', await listExecutorProjectDecisions(query.data.projectId, query.data.page));
  } catch (error) { sendErrorFromUnknown(response, error, 'Không đọc được đề xuất.'); }
}

/** Tạo đề xuất đóng/gỡ băng hoặc gỡ chứng từ, chưa thay đổi chain hoặc trạng thái dự án. */
export async function handleCreateExecutorProjectDecision(request: AuthenticatedRequest, response: Response): Promise<void> {
  try {
    const { userId } = actor(request, false);
    const parsed = proposalSchema.safeParse(request.body);
    if (!parsed.success) throw new ApplicationError('Nội dung đề xuất không hợp lệ.', 400, 'VALIDATION_ERROR');
    sendSuccessResponse(response, 201, 'Đã tạo đề xuất chờ chữ ký Ủy ban.', await proposeExecutorProjectDecision(userId, parsed.data));
  } catch (error) { sendErrorFromUnknown(response, error, 'Không tạo được đề xuất.'); }
}

/** Đọc nội dung canonical để người ký thấy chính xác quyết định sẽ gửi lên Executor. */
export async function handleGetExecutorProjectDecision(request: AuthenticatedRequest, response: Response): Promise<void> {
  try { const value = actor(request); sendSuccessResponse(response, 200, 'Chi tiết đề xuất.', await getExecutorProjectDecisionDetail(value.userId, value.decisionId)); }
  catch (error) { sendErrorFromUnknown(response, error, 'Không đọc được đề xuất.'); }
}

/** Phát payload ký theo đúng epoch và deadline chứng từ hiện tại. */
export async function handlePrepareExecutorProjectSignature(request: AuthenticatedRequest, response: Response): Promise<void> {
  try { const value = actor(request); sendSuccessResponse(response, 200, 'Payload chữ ký Executor.', await prepareExecutorProjectSignature(value.userId, value.decisionId)); }
  catch (error) { sendErrorFromUnknown(response, error, 'Không chuẩn bị được chữ ký.'); }
}

/** Nhận signature có giới hạn kích thước và challenge một lần. */
export async function handleSubmitExecutorProjectSignature(request: AuthenticatedRequest, response: Response): Promise<void> {
  try {
    const value = actor(request);
    const parsed = z.object({ signingRequestId: z.string().uuid(), signature: z.string().regex(/^0x(?:[a-fA-F0-9]{2})+$/).max(8194) }).strict().safeParse(request.body);
    if (!parsed.success) throw new ApplicationError('Chữ ký không hợp lệ.', 400, 'VALIDATION_ERROR');
    await submitExecutorProjectSignature(value.userId, value.decisionId, parsed.data.signingRequestId, parsed.data.signature);
    sendSuccessResponse(response, 200, 'Đã ghi nhận chữ ký.', {});
  } catch (error) { sendErrorFromUnknown(response, error, 'Không ghi nhận được chữ ký.'); }
}

/** Trả calldata sau khi đủ quorum để MetaMask bất kỳ trả gas gửi giao dịch. */
export async function handlePrepareExecutorProjectTransaction(request: AuthenticatedRequest, response: Response): Promise<void> {
  try { const value = actor(request); sendSuccessResponse(response, 200, 'Giao dịch Executor.', await prepareExecutorProjectTransaction(value.userId, value.decisionId)); }
  catch (error) { sendErrorFromUnknown(response, error, 'Không chuẩn bị được giao dịch.'); }
}

/** Chỉ ghi xác nhận khi receipt có event đúng đề xuất và đủ số block xác nhận. */
export async function handleConfirmExecutorProjectTransaction(request: AuthenticatedRequest, response: Response): Promise<void> {
  try {
    const value = actor(request);
    const parsed = z.object({ transactionHash: z.string().regex(/^0x[a-fA-F0-9]{64}$/) }).strict().safeParse(request.body);
    if (!parsed.success) throw new ApplicationError('Hash giao dịch không hợp lệ.', 400, 'VALIDATION_ERROR');
    await confirmExecutorProjectTransaction(value.userId, value.decisionId, parsed.data.transactionHash);
    sendSuccessResponse(response, 200, 'Đã xác nhận quyết định trên Executor.', {});
  } catch (error) { sendErrorFromUnknown(response, error, 'Không xác nhận được giao dịch.'); }
}
