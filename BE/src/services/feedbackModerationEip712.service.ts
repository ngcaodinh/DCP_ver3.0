import { randomBytes } from 'crypto';
import { getAddress, isAddress, keccak256, toUtf8Bytes, verifyTypedData, type TypedDataField } from 'ethers';
import {
  consumeFeedbackModerationVoteSigningRequest,
  createFeedbackModerationVoteSigningRequest,
  findFeedbackModerationVoteSigningRequest
} from '../models/feedbackModerationVoteSigningRequestModel';
import type {
  FeedbackModerationAction,
  FeedbackModerationDecision,
  FeedbackModerationSignedPayload
} from '../models/feedbackModerationCommitteeVoteModel';
import { ApplicationError } from '../utils/applicationError';

const SIGNATURE_GRACE_SECONDS = 24 * 60 * 60;
const FEEDBACK_MODERATION_DOMAIN_NAME = 'DCPFeedbackModeration';
const FEEDBACK_MODERATION_DOMAIN_VERSION = '1';
const ACTION_CODES: Record<FeedbackModerationAction, number> = {
  FLAG: 0,
  UNFLAG: 1,
  DELETE: 2,
  RESTORE: 3
};
const VOTE_TYPES: { FeedbackModerationVote: TypedDataField[] } = {
  FeedbackModerationVote: [
    { name: 'decisionId', type: 'bytes32' },
    { name: 'feedbackIdHash', type: 'bytes32' },
    { name: 'action', type: 'uint8' },
    { name: 'approved', type: 'bool' },
    { name: 'reasonHash', type: 'bytes32' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' }
  ]
};

export interface FeedbackModerationVoteSignaturePayload extends FeedbackModerationSignedPayload {
  signingRequestId: string;
}

export interface SubmittedFeedbackModerationVoteSignature {
  signingRequestId: string;
  signature: string;
}

/** Đọc chain ID cấu hình để signature luôn ràng buộc vào đúng mạng MetaMask dù Phase 1 không ghi chain. */
function getFeedbackModerationChainId(): number {
  const chainId = Number(process.env.BLOCKCHAIN_CHAIN_ID || 0);
  if (!Number.isSafeInteger(chainId) || chainId <= 0) {
    if (process.env.NODE_ENV === 'test') return 80002;
    throw new ApplicationError('Thiếu BLOCKCHAIN_CHAIN_ID hợp lệ để xác minh chữ ký feedback moderation.', 503, 'BLOCKCHAIN_UNAVAILABLE');
  }
  return chainId;
}

/** Hash ID quyết định thành bytes32 canonical để không để client tự diễn giải typed-data. */
function hashDecisionId(decisionId: string): string {
  return keccak256(toUtf8Bytes(`DCP:FEEDBACK_MODERATION:${decisionId}`));
}

/** Hash feedback ID theo namespace để chữ ký không thể bị tái dùng cho đối tượng nghiệp vụ khác. */
function hashFeedbackId(feedbackId: string): string {
  return keccak256(toUtf8Bytes(`DCP:FEEDBACK:${feedbackId}`));
}

/** Hash action và lý do riêng của voter để chữ ký luôn commit đúng nội dung đã xem xét. */
function hashVoteReason(action: FeedbackModerationAction, reason: string): string {
  return keccak256(toUtf8Bytes(`DCP:FEEDBACK_MODERATION:${action}:${reason.trim()}`));
}

/** Dựng payload EIP-712 canonical từ signing request server-issued. */
function buildSignedPayload(input: {
  decisionId: string;
  feedbackId: string;
  action: FeedbackModerationAction;
  decision: FeedbackModerationDecision;
  reason: string;
  nonce: string;
  deadline: Date;
  chainId: number;
}): FeedbackModerationSignedPayload {
  return {
    domain: {
      name: FEEDBACK_MODERATION_DOMAIN_NAME,
      version: FEEDBACK_MODERATION_DOMAIN_VERSION,
      chainId: input.chainId
    },
    types: VOTE_TYPES,
    value: {
      decisionId: hashDecisionId(input.decisionId),
      feedbackIdHash: hashFeedbackId(input.feedbackId),
      action: ACTION_CODES[input.action],
      approved: input.decision === 'APPROVE',
      reasonHash: hashVoteReason(input.action, input.reason),
      nonce: input.nonce,
      deadline: String(Math.floor(input.deadline.getTime() / 1000))
    }
  };
}

/** Cấp typed-data one-time cho ủy viên thuộc snapshot trước khi mở MetaMask. */
export async function prepareFeedbackModerationVoteSignature(input: {
  decisionId: string;
  feedbackId: string;
  action: FeedbackModerationAction;
  decision: FeedbackModerationDecision;
  voterUserId: string;
  reason: string;
  caseDeadlineAt: Date;
}): Promise<FeedbackModerationVoteSignaturePayload> {
  const chainId = getFeedbackModerationChainId();
  const deadline = new Date(Math.max(input.caseDeadlineAt.getTime(), Date.now()) + SIGNATURE_GRACE_SECONDS * 1000);
  const signingRequest = await createFeedbackModerationVoteSigningRequest({
    decisionId: input.decisionId,
    feedbackId: input.feedbackId,
    action: input.action,
    decision: input.decision,
    voterUserId: input.voterUserId,
    reasonCommitment: hashVoteReason(input.action, input.reason),
    nonce: BigInt(`0x${randomBytes(32).toString('hex')}`).toString(),
    deadline,
    chainId
  });
  return {
    signingRequestId: signingRequest.signingRequestId,
    ...buildSignedPayload({ ...signingRequest, reason: input.reason })
  };
}

/** Xác minh ecrecover, ràng buộc signer snapshot và consume nonce trước khi phiếu được ghi CAS. */
export async function verifyFeedbackModerationVoteSignature(input: {
  decisionId: string;
  feedbackId: string;
  action: FeedbackModerationAction;
  decision: FeedbackModerationDecision;
  voterUserId: string;
  reason: string;
  expectedWalletAddress: string;
  submitted: SubmittedFeedbackModerationVoteSignature | undefined;
}): Promise<{ signerAddress: string; signature: string; signedPayload: FeedbackModerationSignedPayload }> {
  if (!input.submitted?.signingRequestId || !input.submitted.signature) {
    throw new ApplicationError('Bắt buộc ký EIP-712 bằng ví ghế Ủy ban trước khi bỏ phiếu.', 400, 'VALIDATION_ERROR');
  }
  if (!isAddress(input.expectedWalletAddress)) {
    throw new ApplicationError('Ví snapshot của ủy viên không hợp lệ.', 409, 'COMMITTEE_ROSTER_INVALID');
  }
  const signingRequest = await findFeedbackModerationVoteSigningRequest(input.submitted.signingRequestId);
  if (!signingRequest || signingRequest.consumedAt || signingRequest.deadline <= new Date()) {
    throw new ApplicationError('Yêu cầu ký EIP-712 không tồn tại, đã được dùng hoặc đã hết hạn.', 409, 'CONFLICT');
  }
  if (
    signingRequest.decisionId !== input.decisionId
    || signingRequest.feedbackId !== input.feedbackId
    || signingRequest.action !== input.action
    || signingRequest.decision !== input.decision
    || signingRequest.voterUserId !== input.voterUserId
    || signingRequest.reasonCommitment !== hashVoteReason(input.action, input.reason)
  ) {
    throw new ApplicationError('Yêu cầu ký không khớp với phiếu feedback moderation.', 400, 'VALIDATION_ERROR');
  }
  const signedPayload = buildSignedPayload({ ...signingRequest, reason: input.reason });
  let recoveredAddress: string;
  try {
    recoveredAddress = getAddress(verifyTypedData(
      signedPayload.domain,
      signedPayload.types,
      {
        ...signedPayload.value,
        nonce: BigInt(signedPayload.value.nonce),
        deadline: BigInt(signedPayload.value.deadline)
      },
      input.submitted.signature
    ));
  } catch {
    throw new ApplicationError('Chữ ký EIP-712 feedback moderation không hợp lệ.', 400, 'VALIDATION_ERROR');
  }
  if (recoveredAddress !== getAddress(input.expectedWalletAddress)) {
    throw new ApplicationError('Chữ ký không thuộc ví ghế Ủy ban trong snapshot.', 403, 'FORBIDDEN');
  }
  if (!await consumeFeedbackModerationVoteSigningRequest(input.submitted.signingRequestId)) {
    throw new ApplicationError('Chữ ký EIP-712 đã được sử dụng hoặc hết hạn.', 409, 'CONFLICT');
  }
  return {
    signerAddress: recoveredAddress.toLowerCase(),
    signature: input.submitted.signature,
    signedPayload
  };
}
