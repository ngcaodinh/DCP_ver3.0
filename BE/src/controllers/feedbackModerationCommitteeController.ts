import type { Response } from 'express';
import { z } from 'zod';
import type { AuthenticatedRequest } from '../middleware/authenticationMiddleware';
import { extractAuditRequestContext } from '../utils/auditRequestContext';
import { sendErrorFromUnknown, sendErrorResponse, sendSuccessResponse } from '../utils/apiResponse';
import {
  getPendingFeedbackModerationCases,
  prepareFeedbackModerationSigningPayload,
  proposeFeedbackModerationAction,
  voteOnFeedbackAction
} from '../services/feedbackModerationCommitteeVoting.service';
import type { FeedbackModerationAction } from '../models/feedbackModerationCommitteeVoteModel';

const feedbackIdSchema = z.object({ feedbackId: z.string().trim().min(1).max(200) });
const decisionIdSchema = z.object({ decisionId: z.string().uuid() });
const reasonSchema = z.object({ reason: z.string().trim().min(10).max(1_000) }).strict();
const votingPayloadSchema = z.object({
  decision: z.enum(['APPROVE', 'REJECT']),
  reason: z.string().trim().min(10).max(1_000)
}).strict();
const voteSchema = votingPayloadSchema.extend({
  eip712Signature: z.object({
    signingRequestId: z.string().uuid(),
    signature: z.string().regex(/^0x[0-9a-fA-F]+$/)
  })
}).strict();

/** Mở proposal từ admin, nhưng tuyệt đối không thay đổi feedback trước khi Ủy ban đạt quorum. */
export async function handleProposeFeedbackModerationAction(
  request: AuthenticatedRequest,
  response: Response,
  action: FeedbackModerationAction
): Promise<void> {
  const params = feedbackIdSchema.safeParse(request.params);
  const body = reasonSchema.safeParse(request.body);
  if (!request.authenticatedUser || !params.success || !body.success) {
    sendErrorResponse(response, 400, 'Đề xuất moderation feedback không hợp lệ.', 'VALIDATION_ERROR');
    return;
  }
  try {
    const decision = await proposeFeedbackModerationAction({
      feedbackId: params.data.feedbackId,
      action,
      reason: body.data.reason,
      proposedByUserId: request.authenticatedUser.userId,
      proposedByRole: request.authenticatedUser.role
    });
    sendSuccessResponse(response, 202, 'Đề xuất moderation đã được chuyển đến Ủy ban Điều hành.', {
      decisionId: decision.decisionId,
      feedbackId: decision.feedbackId,
      action: decision.action,
      status: decision.status,
      deadlineAt: decision.deadlineAt
    });
  } catch (error) {
    sendErrorFromUnknown(response, error, 'Không thể tạo đề xuất moderation feedback.');
  }
}

/** Trả hàng chờ moderation chỉ dành cho ủy viên có mặt trong snapshot case. */
export async function handleGetExecutivePendingFeedbackModeration(
  request: AuthenticatedRequest,
  response: Response
): Promise<void> {
  if (!request.authenticatedUser) {
    sendErrorResponse(response, 401, 'Bạn chưa đăng nhập.', 'UNAUTHENTICATED');
    return;
  }
  const rawLimit = Number(request.query.limit || 20);
  const limit = Number.isInteger(rawLimit) && rawLimit >= 1 && rawLimit <= 50 ? rawLimit : 20;
  try {
    sendSuccessResponse(
      response,
      200,
      'Đã lấy hàng chờ moderation feedback.',
      await getPendingFeedbackModerationCases(request.authenticatedUser.userId, limit)
    );
  } catch (error) {
    sendErrorFromUnknown(response, error, 'Không thể lấy hàng chờ moderation feedback.');
  }
}

/** Tạo typed data server-issued để frontend yêu cầu MetaMask ký đúng nội dung phiếu. */
export async function handlePrepareFeedbackModerationVoteSignature(
  request: AuthenticatedRequest,
  response: Response
): Promise<void> {
  if (!request.authenticatedUser) {
    sendErrorResponse(response, 401, 'Bạn chưa đăng nhập.', 'UNAUTHENTICATED');
    return;
  }
  const params = decisionIdSchema.safeParse(request.params);
  const body = votingPayloadSchema.safeParse(request.body);
  if (!params.success || !body.success) {
    sendErrorResponse(response, 400, 'Yêu cầu tạo payload chữ ký không hợp lệ.', 'VALIDATION_ERROR');
    return;
  }
  try {
    sendSuccessResponse(
      response,
      200,
      'Đã tạo payload chữ ký EIP-712.',
      await prepareFeedbackModerationSigningPayload(request.authenticatedUser.userId, {
        decisionId: params.data.decisionId,
        decision: body.data.decision,
        reason: body.data.reason
      })
    );
  } catch (error) {
    sendErrorFromUnknown(response, error, 'Không thể tạo payload chữ ký feedback moderation.');
  }
}

/** Ghi phiếu ủy viên sau khi ecrecover signature, rồi tự chốt action khi đủ 3/5. */
export async function handleVoteOnFeedbackModeration(
  request: AuthenticatedRequest,
  response: Response
): Promise<void> {
  if (!request.authenticatedUser) {
    sendErrorResponse(response, 401, 'Bạn chưa đăng nhập.', 'UNAUTHENTICATED');
    return;
  }
  const params = decisionIdSchema.safeParse(request.params);
  const body = voteSchema.safeParse(request.body);
  if (!params.success || !body.success) {
    sendErrorResponse(response, 400, 'Phiếu moderation feedback không hợp lệ.', 'VALIDATION_ERROR');
    return;
  }
  try {
    const decision = await voteOnFeedbackAction(request.authenticatedUser.userId, {
      decisionId: params.data.decisionId,
      ...body.data,
      requestContext: extractAuditRequestContext(request)
    });
    sendSuccessResponse(response, 200, 'Đã ghi nhận phiếu moderation feedback.', decision);
  } catch (error) {
    sendErrorFromUnknown(response, error, 'Không thể ghi nhận phiếu moderation feedback.');
  }
}
