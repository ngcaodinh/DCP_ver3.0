import type { Response } from 'express';
import { z } from 'zod';
import type { AuthenticatedRequest } from '../middleware/authenticationMiddleware';
import { sendErrorFromUnknown, sendErrorResponse, sendSuccessResponse } from '../utils/apiResponse';
import { extractAuditRequestContext } from '../utils/auditRequestContext';
import {
  prepareFeedbackPurgeSnapshotAccessSignature,
  readAuthorizedFeedbackPurgeSnapshot,
  voteForFeedbackPurgeSnapshotAccess
} from '../services/feedbackPurgeSnapshotAccess.service';

const snapshotIdSchema = z.object({ snapshotId: z.string().uuid() });
const accessDecisionIdSchema = z.object({ accessDecisionId: z.string().uuid() });
const signingPayloadBodySchema = z.object({ decision: z.enum(['APPROVE', 'REJECT']), reason: z.string().trim().min(10).max(1_000) }).strict();
const voteBodySchema = signingPayloadBodySchema.extend({ signingRequestId: z.string().regex(/^[0-9a-f]{32}$/i), signature: z.string().regex(/^0x[0-9a-fA-F]+$/) }).strict();

/** Cấp payload MetaMask cho một ghế Ủy ban khi bắt đầu hoặc tham gia phiên mở khoá snapshot 2/5. */
export async function handlePrepareFeedbackPurgeSnapshotAccessSignature(request: AuthenticatedRequest, response: Response): Promise<void> {
  if (!request.authenticatedUser) {
    sendErrorResponse(response, 401, 'Bạn chưa đăng nhập.', 'UNAUTHENTICATED');
    return;
  }
  const params = snapshotIdSchema.safeParse(request.params);
  const body = signingPayloadBodySchema.safeParse(request.body);
  if (!params.success || !body.success) {
    sendErrorResponse(response, 400, 'Yêu cầu mở snapshot không hợp lệ.', 'VALIDATION_ERROR');
    return;
  }
  try {
    sendSuccessResponse(response, 200, 'Đã tạo payload chữ ký mở snapshot.', await prepareFeedbackPurgeSnapshotAccessSignature(request.authenticatedUser.userId, { snapshotId: params.data.snapshotId, ...body.data }));
  } catch (error) {
    sendErrorFromUnknown(response, error, 'Không thể tạo payload mở snapshot.');
  }
}

/** Ghi phiếu đã ecrecover để đạt ngưỡng hai Ủy viên cùng phía trước khi cấp quyền đọc. */
export async function handleVoteForFeedbackPurgeSnapshotAccess(request: AuthenticatedRequest, response: Response): Promise<void> {
  if (!request.authenticatedUser) {
    sendErrorResponse(response, 401, 'Bạn chưa đăng nhập.', 'UNAUTHENTICATED');
    return;
  }
  const params = accessDecisionIdSchema.safeParse(request.params);
  const body = voteBodySchema.safeParse(request.body);
  if (!params.success || !body.success) {
    sendErrorResponse(response, 400, 'Phiếu mở snapshot không hợp lệ.', 'VALIDATION_ERROR');
    return;
  }
  try {
    sendSuccessResponse(response, 200, 'Đã ghi nhận phiếu mở snapshot.', await voteForFeedbackPurgeSnapshotAccess(request.authenticatedUser.userId, { accessDecisionId: params.data.accessDecisionId, ...body.data, requestContext: extractAuditRequestContext(request) }));
  } catch (error) {
    sendErrorFromUnknown(response, error, 'Không thể ghi phiếu mở snapshot.');
  }
}

/** Chỉ trả nội dung đã giải mã cho người từng ký APPROVE trong một quorum 2/5 đã chấp thuận. */
export async function handleReadAuthorizedFeedbackPurgeSnapshot(request: AuthenticatedRequest, response: Response): Promise<void> {
  if (!request.authenticatedUser) {
    sendErrorResponse(response, 401, 'Bạn chưa đăng nhập.', 'UNAUTHENTICATED');
    return;
  }
  const params = accessDecisionIdSchema.safeParse(request.params);
  if (!params.success) {
    sendErrorResponse(response, 400, 'Mã phiên mở snapshot không hợp lệ.', 'VALIDATION_ERROR');
    return;
  }
  try {
    sendSuccessResponse(response, 200, 'Đã mở snapshot theo quyền 2/5.', await readAuthorizedFeedbackPurgeSnapshot(request.authenticatedUser.userId, params.data.accessDecisionId, extractAuditRequestContext(request)));
  } catch (error) {
    sendErrorFromUnknown(response, error, 'Không thể mở snapshot.');
  }
}
