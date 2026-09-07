import { EXECUTIVE_CHAIR_ROLE, EXECUTIVE_COMMITTEE_POLICY, EXECUTIVE_MEMBER_ROLE } from '../constants/governanceRoles';
import type { ClientSession } from 'mongoose';
import {
  createFeedbackModerationCommitteeVote,
  FeedbackModerationCommitteeVoteMongoModel,
  findFeedbackModerationCommitteeVoteById,
  findPendingFeedbackModerationCommitteeVoteByFeedbackId,
  findPendingFeedbackModerationCommitteeVotes,
  type FeedbackModerationAction,
  type FeedbackModerationCommitteeSnapshotMember,
  type FeedbackModerationCommitteeVoteRecord,
  type FeedbackModerationDecision
} from '../models/feedbackModerationCommitteeVoteModel';
import {
  findBeneficiaryFeedbackByIdIncludingDeleted,
  restoreBeneficiaryFeedbackById,
  softDeleteBeneficiaryFeedbackById,
  transitionBeneficiaryFeedbackFlag,
  type BeneficiaryFeedbackModerationView
} from '../models/beneficiaryFeedbackModel';
import { ApplicationError } from '../utils/applicationError';
import type { AuditRequestContext } from '../utils/auditRequestContext';
import { runMongoTransaction } from '../utils/mongoTransaction';
import { invalidatePublicFeedbackStatsCache } from './publicFeedback.service';
import { recordAdminAuditLog } from './audit-log.service';
import {
  prepareFeedbackModerationVoteSignature,
  verifyFeedbackModerationVoteSignature,
  type FeedbackModerationVoteSignaturePayload,
  type SubmittedFeedbackModerationVoteSignature
} from './feedbackModerationEip712.service';
import { createDisbursementCommitteeSnapshot, ensureExecutiveCommitteeRosterReady } from './disbursementCommitteeVoting.service';

const FEEDBACK_MODERATION_VOTING_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export interface ProposeFeedbackModerationActionInput {
  feedbackId: string;
  action: FeedbackModerationAction;
  reason: string;
  proposedByUserId: string | null;
  proposedByRole: string | null;
}

export interface VoteOnFeedbackActionInput {
  decisionId: string;
  decision: FeedbackModerationDecision;
  reason: string;
  eip712Signature?: SubmittedFeedbackModerationVoteSignature;
  requestContext?: AuditRequestContext;
}

export interface PendingFeedbackModerationCase {
  committeeCase: FeedbackModerationCommitteeVoteRecord;
  feedback: Omit<Pick<BeneficiaryFeedbackModerationView, 'feedbackId' | 'projectId' | 'rating' | 'comment' | 'riskScore' | 'isFlagged' | 'source' | 'deletedAt'>, 'deletedAt'> & { deletedAt: Date | null } | null;
}

/** Chuẩn hóa lý do để payload, audit và chữ ký cùng cam kết đúng một nội dung. */
function normalizeReason(reason: string): string {
  return reason.replace(/\s+/g, ' ').trim();
}

/** Kiểm tra phạm vi và độ dài lý do cho mọi đề xuất lẫn phiếu moderation. */
function validateReason(reason: string): string {
  const normalizedReason = normalizeReason(reason);
  if (normalizedReason.length < 10 || normalizedReason.length > 1_000) {
    throw new ApplicationError('Lý do phải dài từ 10 đến 1000 ký tự.', 400, 'VALIDATION_ERROR');
  }
  return normalizedReason;
}

/** Đánh giá 3/5 theo snapshot: Chủ tịch và tối thiểu hai ủy viên phải cùng một quyết định. */
export function evaluateFeedbackModerationVerdict(
  record: FeedbackModerationCommitteeVoteRecord
): 'APPROVED' | 'REJECTED' | null {
  const hasThreshold = (decision: FeedbackModerationDecision): boolean => {
    const sameSideVotes = record.votes.filter(vote => vote.decision === decision);
    return sameSideVotes.some(vote => vote.voterRole === EXECUTIVE_CHAIR_ROLE)
      && sameSideVotes.filter(vote => vote.voterRole === EXECUTIVE_MEMBER_ROLE).length >= record.requiredMemberVotes;
  };
  if (hasThreshold('APPROVE')) return 'APPROVED';
  if (hasThreshold('REJECT')) return 'REJECTED';
  return record.votes.length >= record.committeeSnapshot.length ? 'REJECTED' : null;
}

/** Kiểm tra action còn hợp lệ tại thời điểm mở proposal để tránh tạo hàng chờ không thể thực hiện. */
async function assertFeedbackActionCanBeApplied(
  feedbackId: string,
  action: FeedbackModerationAction,
  session?: ClientSession
): Promise<BeneficiaryFeedbackModerationView> {
  const feedback = await findBeneficiaryFeedbackByIdIncludingDeleted(feedbackId, session);
  if (!feedback) throw new ApplicationError('Không tìm thấy feedback.', 404, 'NOT_FOUND');
  const isDeleted = Boolean(feedback.deletedAt);
  const isValidAction = (
    (action === 'FLAG' && !isDeleted && !feedback.isFlagged)
    || (action === 'UNFLAG' && !isDeleted && feedback.isFlagged)
    || (action === 'DELETE' && !isDeleted && feedback.isFlagged)
    || (action === 'RESTORE' && isDeleted)
  );
  if (!isValidAction) {
    throw new ApplicationError('Hành động moderation không phù hợp với trạng thái feedback hiện tại.', 409, 'INVALID_STATUS_TRANSITION');
  }
  return feedback;
}

/** Dựng snapshot tương thích từ roster chuẩn, không tái sử dụng state động sau lúc mở hồ sơ. */
function createFeedbackModerationCommitteeSnapshot(
  committeeUsers: Awaited<ReturnType<typeof ensureExecutiveCommitteeRosterReady>>
): FeedbackModerationCommitteeSnapshotMember[] {
  return createDisbursementCommitteeSnapshot(committeeUsers);
}

/** Mở proposal moderation duy nhất cho một feedback, giữ quyền đề xuất tách khỏi quyền quyết định. */
export async function proposeFeedbackModerationAction(
  input: ProposeFeedbackModerationActionInput
): Promise<FeedbackModerationCommitteeVoteRecord> {
  const reason = validateReason(input.reason);
  await assertFeedbackActionCanBeApplied(input.feedbackId, input.action);
  if (await findPendingFeedbackModerationCommitteeVoteByFeedbackId(input.feedbackId)) {
    throw new ApplicationError('Feedback đã có một proposal moderation đang chờ Ủy ban quyết định.', 409, 'CONFLICT');
  }
  const committeeUsers = await ensureExecutiveCommitteeRosterReady();
  try {
    return await createFeedbackModerationCommitteeVote({
      feedbackId: input.feedbackId,
      action: input.action,
      proposalReason: reason,
      proposedByUserId: input.proposedByUserId,
      proposedByRole: input.proposedByRole,
      status: 'PENDING',
      committeeSnapshot: createFeedbackModerationCommitteeSnapshot(committeeUsers),
      requiredMemberVotes: EXECUTIVE_COMMITTEE_POLICY.requiredMemberVotes,
      openedAt: new Date(),
      deadlineAt: new Date(Date.now() + FEEDBACK_MODERATION_VOTING_WINDOW_MS)
    });
  } catch (error) {
    if ((error as { code?: number }).code === 11000) {
      throw new ApplicationError('Feedback đã có một proposal moderation đang chờ Ủy ban quyết định.', 409, 'CONFLICT');
    }
    throw error;
  }
}

/** Cấp typed data chỉ cho ủy viên có trong snapshot và hồ sơ chưa hết hạn. */
export async function prepareFeedbackModerationSigningPayload(
  voterUserId: string,
  input: Pick<VoteOnFeedbackActionInput, 'decisionId' | 'decision' | 'reason'>
): Promise<FeedbackModerationVoteSignaturePayload> {
  const reason = validateReason(input.reason);
  const current = await findFeedbackModerationCommitteeVoteById(input.decisionId);
  if (!current) throw new ApplicationError('Không tìm thấy hồ sơ moderation feedback.', 404, 'NOT_FOUND');
  if (current.status !== 'PENDING' || current.deadlineAt <= new Date()) {
    throw new ApplicationError('Hồ sơ moderation feedback không còn hiệu lực.', 409, 'INVALID_STATUS_TRANSITION');
  }
  if (!current.committeeSnapshot.some(member => member.userId === voterUserId)) {
    throw new ApplicationError('Bạn không thuộc snapshot Ủy ban của hồ sơ này.', 403, 'NOT_COMMITTEE_MEMBER');
  }
  return prepareFeedbackModerationVoteSignature({
    decisionId: current.decisionId,
    feedbackId: current.feedbackId,
    action: current.action,
    decision: input.decision,
    voterUserId,
    reason,
    caseDeadlineAt: current.deadlineAt
  });
}

/** Áp dụng action đã được 3/5 duyệt bằng state transition CAS, không tin trạng thái do client gửi lên. */
async function applyApprovedFeedbackAction(
  record: FeedbackModerationCommitteeVoteRecord,
  resolvedByUserId: string,
  session?: ClientSession
): Promise<BeneficiaryFeedbackModerationView> {
  const current = await assertFeedbackActionCanBeApplied(record.feedbackId, record.action, session);
  const now = new Date();
  let updated: BeneficiaryFeedbackModerationView | null;
  switch (record.action) {
    case 'FLAG':
      updated = await transitionBeneficiaryFeedbackFlag(record.feedbackId, false, true, session);
      break;
    case 'UNFLAG':
      updated = await transitionBeneficiaryFeedbackFlag(record.feedbackId, true, false, session);
      break;
    case 'DELETE':
      updated = await softDeleteBeneficiaryFeedbackById(record.feedbackId, now, resolvedByUserId, record.proposalReason, session);
      break;
    case 'RESTORE':
      updated = await restoreBeneficiaryFeedbackById(record.feedbackId, session);
      break;
  }
  if (!updated) {
    throw new ApplicationError('Feedback vừa được thay đổi bởi thao tác khác.', 409, 'CONFLICT');
  }
  return updated;
}

/** Ghi audit kết quả cuối cùng dưới actor Ủy ban để không gán sai quyền quyết định cho admin đề xuất. */
async function recordResolvedFeedbackModerationAudit(input: {
  record: FeedbackModerationCommitteeVoteRecord;
  feedback: BeneficiaryFeedbackModerationView;
  voterUserId: string;
  voterRole: string;
  requestContext?: AuditRequestContext;
  session?: ClientSession;
}): Promise<void> {
  const actionType = input.record.action === 'FLAG'
    ? 'FEEDBACK_FLAG'
    : input.record.action === 'UNFLAG'
      ? 'FEEDBACK_UNFLAG'
      : input.record.action === 'DELETE'
        ? 'FEEDBACK_DELETE'
        : 'FEEDBACK_RESTORE';
  await recordAdminAuditLog({
    actionId: `feedback-committee:${input.record.decisionId}:${actionType}`,
    actorType: 'ADMIN',
    adminId: input.voterUserId,
    adminRole: input.voterRole,
    actionType,
    targetId: input.record.feedbackId,
    targetType: 'BENEFICIARY_FEEDBACK',
    reason: input.record.proposalReason,
    requestContext: input.requestContext,
    session: input.session,
    context: {
      feedbackId: input.record.feedbackId,
      projectId: input.feedback.projectId,
      ...(actionType === 'FEEDBACK_FLAG' || actionType === 'FEEDBACK_UNFLAG'
        ? { isFlaggedBefore: input.record.action === 'FLAG' ? false : true, isFlaggedAfter: input.record.action === 'FLAG', riskScore: input.feedback.riskScore, reason: input.record.proposalReason }
        : actionType === 'FEEDBACK_DELETE'
          ? { rating: input.feedback.rating, riskScore: input.feedback.riskScore, isFlaggedBefore: true, source: input.feedback.source, submittedAt: input.feedback.submittedAt.toISOString(), reason: input.record.proposalReason }
          : { riskScore: input.feedback.riskScore, deletedAt: input.feedback.deletedAt?.toISOString(), deletedByAdminId: input.feedback.deletedByAdminId, daysBeforePurge: 0, reason: input.record.proposalReason })
    }
  });
}

/** Chốt case một lần và chỉ thực thi action sau khi cả snapshot đạt đúng ngưỡng 3/5. */
async function resolveFeedbackModerationCase(
  record: FeedbackModerationCommitteeVoteRecord,
  verdict: 'APPROVED' | 'REJECTED',
  resolvingVoterUserId: string,
  resolvingVoterRole: string,
  requestContext?: AuditRequestContext
): Promise<FeedbackModerationCommitteeVoteRecord> {
  if (verdict === 'REJECTED') {
    const resolved = await FeedbackModerationCommitteeVoteMongoModel.findOneAndUpdate(
      { decisionId: record.decisionId, status: 'PENDING' },
      { $set: { status: 'REJECTED', resolvedAt: new Date(), updatedAt: new Date() } },
      { returnDocument: 'after' }
    ).lean<FeedbackModerationCommitteeVoteRecord>().exec();
    return resolved || (await findFeedbackModerationCommitteeVoteById(record.decisionId)) || record;
  }

  const result = await runMongoTransaction(async session => {
    const updatedFeedback = await applyApprovedFeedbackAction(record, resolvingVoterUserId, session);
    const resolved = await FeedbackModerationCommitteeVoteMongoModel.findOneAndUpdate(
      { decisionId: record.decisionId, status: 'PENDING' },
      { $set: { status: 'APPROVED', resolvedAt: new Date(), updatedAt: new Date() } },
      { returnDocument: 'after', ...(session ? { session } : {}) }
    ).lean<FeedbackModerationCommitteeVoteRecord>().exec();
    if (!resolved) throw new ApplicationError('Hồ sơ moderation đã được chốt bởi phiếu khác.', 409, 'CONFLICT');
    await recordResolvedFeedbackModerationAudit({
      record: resolved,
      feedback: updatedFeedback,
      voterUserId: resolvingVoterUserId,
      voterRole: resolvingVoterRole,
      requestContext,
      session
    });
    return { resolved, projectId: updatedFeedback.projectId };
  });
  invalidatePublicFeedbackStatsCache(result.projectId);
  return result.resolved;
}

/** Xác minh chữ ký thật, ghi phiếu CAS và thực thi moderation khi quorum 3/5 đạt được. */
export async function voteOnFeedbackAction(
  voterUserId: string,
  input: VoteOnFeedbackActionInput
): Promise<FeedbackModerationCommitteeVoteRecord> {
  const reason = validateReason(input.reason);
  const current = await findFeedbackModerationCommitteeVoteById(input.decisionId);
  if (!current) throw new ApplicationError('Không tìm thấy hồ sơ moderation feedback.', 404, 'NOT_FOUND');
  if (current.status !== 'PENDING') throw new ApplicationError('Hồ sơ moderation feedback đã đóng.', 409, 'INVALID_STATUS_TRANSITION');
  if (current.deadlineAt <= new Date()) throw new ApplicationError('Hồ sơ moderation feedback đã hết hạn.', 409, 'REQUEST_EXPIRED');
  const snapshotMember = current.committeeSnapshot.find(member => member.userId === voterUserId);
  if (!snapshotMember) throw new ApplicationError('Bạn không thuộc snapshot Ủy ban của hồ sơ này.', 403, 'NOT_COMMITTEE_MEMBER');

  const verifiedSignature = await verifyFeedbackModerationVoteSignature({
    decisionId: current.decisionId,
    feedbackId: current.feedbackId,
    action: current.action,
    decision: input.decision,
    voterUserId,
    reason,
    expectedWalletAddress: snapshotMember.governanceWalletAddress || snapshotMember.walletAddress,
    submitted: input.eip712Signature
  });
  const now = new Date();
  const updated = await FeedbackModerationCommitteeVoteMongoModel.findOneAndUpdate(
    {
      decisionId: current.decisionId,
      status: 'PENDING',
      deadlineAt: { $gt: now },
      'committeeSnapshot.userId': voterUserId,
      'votes.voterUserId': { $ne: voterUserId }
    },
    {
      $push: {
        votes: {
          voterUserId,
          voterRole: snapshotMember.role,
          signerAddress: verifiedSignature.signerAddress,
          decision: input.decision,
          reason,
          signature: verifiedSignature.signature,
          signedPayload: verifiedSignature.signedPayload,
          votedAt: now
        }
      },
      $set: { updatedAt: now }
    },
    { returnDocument: 'after' }
  ).lean<FeedbackModerationCommitteeVoteRecord>().exec();
  if (!updated) {
    const latest = await findFeedbackModerationCommitteeVoteById(current.decisionId);
    if (!latest) throw new ApplicationError('Không tìm thấy hồ sơ moderation feedback.', 404, 'NOT_FOUND');
    if (latest.status !== 'PENDING') throw new ApplicationError('Hồ sơ moderation feedback đã đóng.', 409, 'INVALID_STATUS_TRANSITION');
    if (latest.deadlineAt <= now) throw new ApplicationError('Hồ sơ moderation feedback đã hết hạn.', 409, 'REQUEST_EXPIRED');
    if (latest.votes.some(vote => vote.voterUserId === voterUserId)) throw new ApplicationError('Bạn đã bỏ phiếu cho hồ sơ này.', 409, 'ALREADY_VOTED');
    throw new ApplicationError('Bạn không thuộc snapshot Ủy ban của hồ sơ này.', 403, 'NOT_COMMITTEE_MEMBER');
  }
  const verdict = evaluateFeedbackModerationVerdict(updated);
  return verdict
    ? resolveFeedbackModerationCase(updated, verdict, voterUserId, snapshotMember.role, input.requestContext)
    : updated;
}

/** Lấy hàng chờ đã được lọc theo snapshot để UI không thể suy luận hồ sơ ngoài quyền của ủy viên. */
export async function getPendingFeedbackModerationCases(
  voterUserId: string,
  limitCount: number = 20
): Promise<PendingFeedbackModerationCase[]> {
  const pendingCases = await findPendingFeedbackModerationCommitteeVotes(voterUserId, limitCount);
  const feedbackById = await Promise.all(pendingCases.map(async committeeCase => ({
    feedbackId: committeeCase.feedbackId,
    feedback: await findBeneficiaryFeedbackByIdIncludingDeleted(committeeCase.feedbackId)
  })));
  const feedbackLookup = new Map(feedbackById.map(item => [item.feedbackId, item.feedback]));
  return pendingCases.map(committeeCase => {
    const feedback = feedbackLookup.get(committeeCase.feedbackId);
    return {
      committeeCase,
      feedback: feedback
        ? {
          feedbackId: feedback.feedbackId,
          projectId: feedback.projectId,
          rating: feedback.rating,
          comment: feedback.comment,
          riskScore: feedback.riskScore,
          isFlagged: feedback.isFlagged,
          source: feedback.source,
          deletedAt: feedback.deletedAt || null
        }
        : null
    };
  });
}

/** Đóng các hồ sơ quá hạn để index pending không giữ khoá feedback vĩnh viễn khi không đủ quorum trong bảy ngày. */
export async function expireOverdueFeedbackModerationCases(now: Date = new Date()): Promise<number> {
  const result = await FeedbackModerationCommitteeVoteMongoModel.updateMany(
    { status: 'PENDING', deadlineAt: { $lte: now } },
    { $set: { status: 'REJECTED', resolvedAt: now, updatedAt: now } }
  ).exec();
  return result.modifiedCount || 0;
}

/** Trả proof đã chốt, gồm nguyên văn typed data và chữ ký để bên ngoài tự verify độc lập. */
export async function getFeedbackModerationDecisionProof(decisionId: string): Promise<{
  decisionId: string;
  feedbackId: string;
  action: FeedbackModerationAction;
  status: Exclude<FeedbackModerationCommitteeVoteRecord['status'], 'PENDING'>;
  resolvedAt: Date;
  votes: Array<Pick<FeedbackModerationCommitteeVoteRecord['votes'][number], 'signerAddress' | 'signature' | 'signedPayload'>>;
}> {
  const decision = await findFeedbackModerationCommitteeVoteById(decisionId);
  if (!decision || decision.status === 'PENDING' || !decision.resolvedAt) {
    throw new ApplicationError('Chưa có proof công khai cho quyết định moderation này.', 404, 'NOT_FOUND');
  }
  return {
    decisionId: decision.decisionId,
    feedbackId: decision.feedbackId,
    action: decision.action,
    status: decision.status,
    resolvedAt: decision.resolvedAt,
    votes: decision.votes.map(vote => ({
      signerAddress: vote.signerAddress,
      signature: vote.signature,
      signedPayload: vote.signedPayload
    }))
  };
}
