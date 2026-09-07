import type { Request, Response } from 'express';
import { getFeedbackModerationDecisionProof } from '../services/feedbackModerationCommitteeVoting.service';
import { sendErrorFromUnknown, sendErrorResponse, sendSuccessResponse } from '../utils/apiResponse';

/** Trả nguyên văn payload và signature của quyết định đã chốt để bên thứ ba tự kiểm chứng EIP-712. */
export async function getFeedbackModerationProofController(request: Request, response: Response): Promise<void> {
  const decisionId = request.params.decisionId?.trim();
  if (!decisionId) {
    sendErrorResponse(response, 400, 'decisionId không hợp lệ.', 'VALIDATION_ERROR');
    return;
  }
  try {
    sendSuccessResponse(
      response,
      200,
      'Đã lấy proof quyết định moderation feedback.',
      await getFeedbackModerationDecisionProof(decisionId)
    );
  } catch (error) {
    sendErrorFromUnknown(response, error, 'Không thể lấy proof quyết định moderation feedback.');
  }
}
