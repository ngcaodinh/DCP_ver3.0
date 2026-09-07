import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findDecisionById: vi.fn(),
  findPendingByFeedbackId: vi.fn(),
  findPending: vi.fn(),
  createDecision: vi.fn(),
  findOneAndUpdate: vi.fn(),
  updateMany: vi.fn(),
  findFeedback: vi.fn(),
  transitionFlag: vi.fn(),
  softDelete: vi.fn(),
  restore: vi.fn(),
  verifySignature: vi.fn(),
  prepareSignature: vi.fn(),
  invalidateStats: vi.fn(),
  recordAudit: vi.fn(),
  roster: vi.fn(),
  createSnapshot: vi.fn(),
  runTransaction: vi.fn()
}));

vi.mock('../../models/feedbackModerationCommitteeVoteModel', () => ({
  FeedbackModerationCommitteeVoteMongoModel: { findOneAndUpdate: mocks.findOneAndUpdate, updateMany: mocks.updateMany },
  createFeedbackModerationCommitteeVote: mocks.createDecision,
  findFeedbackModerationCommitteeVoteById: mocks.findDecisionById,
  findPendingFeedbackModerationCommitteeVoteByFeedbackId: mocks.findPendingByFeedbackId,
  findPendingFeedbackModerationCommitteeVotes: mocks.findPending
}));
vi.mock('../../models/beneficiaryFeedbackModel', () => ({
  findBeneficiaryFeedbackByIdIncludingDeleted: mocks.findFeedback,
  transitionBeneficiaryFeedbackFlag: mocks.transitionFlag,
  softDeleteBeneficiaryFeedbackById: mocks.softDelete,
  restoreBeneficiaryFeedbackById: mocks.restore
}));
vi.mock('../../services/feedbackModerationEip712.service', () => ({
  verifyFeedbackModerationVoteSignature: mocks.verifySignature,
  prepareFeedbackModerationVoteSignature: mocks.prepareSignature
}));
vi.mock('../../services/publicFeedback.service', () => ({ invalidatePublicFeedbackStatsCache: mocks.invalidateStats }));
vi.mock('../../services/audit-log.service', () => ({ recordAdminAuditLog: mocks.recordAudit }));
vi.mock('../../services/disbursementCommitteeVoting.service', () => ({
  ensureExecutiveCommitteeRosterReady: mocks.roster,
  createDisbursementCommitteeSnapshot: mocks.createSnapshot
}));
vi.mock('../../utils/mongoTransaction', () => ({ runMongoTransaction: mocks.runTransaction }));

import {
  evaluateFeedbackModerationVerdict,
  expireOverdueFeedbackModerationCases,
  voteOnFeedbackAction
} from '../../services/feedbackModerationCommitteeVoting.service';

const chair = { userId: 'chair-1', role: 'executive_chair', fullName: 'Chair', walletAddress: '0x1111111111111111111111111111111111111111', governanceWalletAddress: null } as const;
const memberOne = { userId: 'member-1', role: 'executive_member', fullName: 'Member One', walletAddress: '0x2222222222222222222222222222222222222222', governanceWalletAddress: null } as const;
const memberTwo = { userId: 'member-2', role: 'executive_member', fullName: 'Member Two', walletAddress: '0x3333333333333333333333333333333333333333', governanceWalletAddress: null } as const;
const baseDecision = {
  decisionId: '01d743bd-3d53-4cf1-9ce7-8aa3b2819c65', feedbackId: 'FB-1', action: 'FLAG' as const,
  proposalReason: 'Nội dung có dấu hiệu spam cần được Ủy ban xem xét.', proposedByUserId: 'admin-1', proposedByRole: 'admin',
  status: 'PENDING' as const, committeeSnapshot: [chair, memberOne, memberTwo], requiredMemberVotes: 2,
  votes: [], supersededVoteRounds: [], openedAt: new Date(), deadlineAt: new Date(Date.now() + 60_000), resolvedAt: null,
  createdAt: new Date(), updatedAt: new Date()
};

function mongooseResult(value: unknown) {
  return { lean: () => ({ exec: async () => value }) };
}

describe('feedbackModerationCommitteeVoting service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.verifySignature.mockResolvedValue({ signerAddress: memberTwo.walletAddress, signature: '0xabc', signedPayload: { domain: {}, types: {}, value: {} } });
    mocks.findFeedback.mockResolvedValue({ feedbackId: 'FB-1', projectId: 'project-1', isFlagged: false, source: 'public', rating: 1, riskScore: 9, submittedAt: new Date(), deletedAt: undefined });
    mocks.transitionFlag.mockResolvedValue({ feedbackId: 'FB-1', projectId: 'project-1', isFlagged: true, source: 'public', rating: 1, riskScore: 9, submittedAt: new Date(), updatedAt: new Date() });
    mocks.recordAudit.mockResolvedValue({});
    mocks.runTransaction.mockImplementation(async (callback: () => unknown) => callback());
  });

  it('chỉ chốt APPROVED khi Chủ tịch và đủ hai ủy viên đồng ý', () => {
    const withChairAndOneMember = { ...baseDecision, votes: [
      { voterUserId: chair.userId, voterRole: chair.role, decision: 'APPROVE' },
      { voterUserId: memberOne.userId, voterRole: memberOne.role, decision: 'APPROVE' }
    ] };
    const withQuorum = { ...withChairAndOneMember, votes: [...withChairAndOneMember.votes, { voterUserId: memberTwo.userId, voterRole: memberTwo.role, decision: 'APPROVE' }] };

    expect(evaluateFeedbackModerationVerdict(withChairAndOneMember as never)).toBeNull();
    expect(evaluateFeedbackModerationVerdict(withQuorum as never)).toBe('APPROVED');
  });

  it('ghi phiếu CAS rồi áp dụng FLAG và audit khi đạt quorum 3/5', async () => {
    const pendingWithTwoVotes = { ...baseDecision, votes: [
      { voterUserId: chair.userId, voterRole: chair.role, decision: 'APPROVE' },
      { voterUserId: memberOne.userId, voterRole: memberOne.role, decision: 'APPROVE' }
    ] };
    const updatedWithQuorum = { ...pendingWithTwoVotes, votes: [...pendingWithTwoVotes.votes, { voterUserId: memberTwo.userId, voterRole: memberTwo.role, decision: 'APPROVE' }] };
    const resolved = { ...updatedWithQuorum, status: 'APPROVED' as const, resolvedAt: new Date() };
    mocks.findDecisionById.mockResolvedValue(pendingWithTwoVotes);
    mocks.findOneAndUpdate
      .mockReturnValueOnce(mongooseResult(updatedWithQuorum))
      .mockReturnValueOnce(mongooseResult(resolved));

    const result = await voteOnFeedbackAction(memberTwo.userId, {
      decisionId: baseDecision.decisionId,
      decision: 'APPROVE',
      reason: 'Đã kiểm tra nội dung và đồng ý gắn cờ feedback này.',
      eip712Signature: { signingRequestId: '01d743bd-3d53-4cf1-9ce7-8aa3b2819c65', signature: '0xabc' }
    });

    expect(result.status).toBe('APPROVED');
    expect(mocks.transitionFlag).toHaveBeenCalledWith('FB-1', false, true, undefined);
    expect(mocks.recordAudit).toHaveBeenCalledWith(expect.objectContaining({ actionType: 'FEEDBACK_FLAG', targetId: 'FB-1' }));
    expect(mocks.invalidateStats).toHaveBeenCalledWith('project-1');
  });

  it('từ chối vote hết hạn trước khi gọi xác minh chữ ký', async () => {
    mocks.findDecisionById.mockResolvedValue({ ...baseDecision, deadlineAt: new Date(Date.now() - 1) });

    await expect(voteOnFeedbackAction(memberTwo.userId, {
      decisionId: baseDecision.decisionId,
      decision: 'APPROVE',
      reason: 'Đã kiểm tra nội dung và đồng ý gắn cờ feedback này.',
      eip712Signature: { signingRequestId: '01d743bd-3d53-4cf1-9ce7-8aa3b2819c65', signature: '0xabc' }
    })).rejects.toMatchObject({ errorCode: 'REQUEST_EXPIRED' });
    expect(mocks.verifySignature).not.toHaveBeenCalled();
  });

  it('trả ALREADY_VOTED khi CAS thua vì cùng ủy viên vừa ghi phiếu song song', async () => {
    const latestWithSameVoter = {
      ...baseDecision,
      votes: [{ voterUserId: memberTwo.userId, voterRole: memberTwo.role, decision: 'APPROVE' }]
    };
    mocks.findDecisionById
      .mockResolvedValueOnce(baseDecision)
      .mockResolvedValueOnce(latestWithSameVoter);
    mocks.findOneAndUpdate.mockReturnValueOnce(mongooseResult(null));

    await expect(voteOnFeedbackAction(memberTwo.userId, {
      decisionId: baseDecision.decisionId,
      decision: 'APPROVE',
      reason: 'Đã kiểm tra nội dung và đồng ý gắn cờ feedback này.',
      eip712Signature: { signingRequestId: '01d743bd-3d53-4cf1-9ce7-8aa3b2819c65', signature: '0xabc' }
    })).rejects.toMatchObject({ errorCode: 'ALREADY_VOTED' });
  });

  it('đóng proposal quá hạn để feedback không bị khoá bởi pending index vô thời hạn', async () => {
    mocks.updateMany.mockReturnValue({ exec: vi.fn().mockResolvedValue({ modifiedCount: 2 }) });
    const now = new Date('2026-09-03T00:00:00.000Z');

    await expect(expireOverdueFeedbackModerationCases(now)).resolves.toBe(2);
    expect(mocks.updateMany).toHaveBeenCalledWith(
      { status: 'PENDING', deadlineAt: { $lte: now } },
      { $set: { status: 'REJECTED', resolvedAt: now, updatedAt: now } }
    );
  });
});
