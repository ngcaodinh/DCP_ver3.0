import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Wallet } from 'ethers';

const mocks = vi.hoisted(() => ({
  findSnapshot: vi.fn(), findSnapshotForRead: vi.fn(), setHold: vi.fn(), createAccess: vi.fn(), findAccess: vi.fn(), findPendingAccess: vi.fn(),
  findOneAndUpdate: vi.fn(), roster: vi.fn(), createSnapshot: vi.fn(), decrypt: vi.fn(), audit: vi.fn()
}));

vi.mock('../../models/feedbackPurgeSnapshotModel', () => ({
  findFeedbackPurgeSnapshotById: mocks.findSnapshot,
  findFeedbackPurgeSnapshotForAuthorizedRead: mocks.findSnapshotForRead,
  setFeedbackPurgeSnapshotRetentionHold: mocks.setHold
}));
vi.mock('../../models/feedbackPurgeSnapshotAccessModel', () => ({
  FeedbackPurgeSnapshotAccessMongoModel: { findOneAndUpdate: mocks.findOneAndUpdate, updateOne: vi.fn() },
  createFeedbackPurgeSnapshotAccess: mocks.createAccess,
  findFeedbackPurgeSnapshotAccessById: mocks.findAccess,
  findPendingFeedbackPurgeSnapshotAccess: mocks.findPendingAccess
}));
vi.mock('../../services/disbursementCommitteeVoting.service', () => ({
  ensureExecutiveCommitteeRosterReady: mocks.roster,
  createDisbursementCommitteeSnapshot: mocks.createSnapshot
}));
vi.mock('../../services/feedbackPurgeSnapshotCrypto.service', () => ({ decryptFeedbackPurgeSnapshot: mocks.decrypt }));
vi.mock('../../services/audit-log.service', () => ({ recordAdminAuditLog: mocks.audit }));

import {
  prepareFeedbackPurgeSnapshotAccessSignature,
  readAuthorizedFeedbackPurgeSnapshot,
  voteForFeedbackPurgeSnapshotAccess
} from '../../services/feedbackPurgeSnapshotAccess.service';

const walletOne = new Wallet('0x59c6995e998f97a5a0044966f0945383e5de5d8d0a1cbf8d2a8b7f3e8e11f1c5');
const walletTwo = new Wallet('0x8b3a350cf5c34c9194ca3ffb9d4d3534f03cde7aead7b8bd03c11d3c9a3dbf0a');
const firstMember = { userId: 'member-1', role: 'executive_member' as const, fullName: 'One', walletAddress: walletOne.address, governanceWalletAddress: null };
const secondMember = { userId: 'member-2', role: 'executive_member' as const, fullName: 'Two', walletAddress: walletTwo.address, governanceWalletAddress: null };
const decisionId = '01d743bd-3d53-4cf1-9ce7-8aa3b2819c65';
const snapshotId = '01d743bd-3d53-4cf1-9ce7-8aa3b2819c66';

/** Bọc dữ liệu mô phỏng Mongoose lean/exec cho các mutation CAS của service. */
function mongooseResult(value: unknown) {
  return { lean: () => ({ exec: vi.fn().mockResolvedValue(value) }) };
}

describe('feedbackPurgeSnapshotAccess service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NODE_ENV = 'test';
    process.env.BLOCKCHAIN_CHAIN_ID = '80002';
    mocks.findSnapshot.mockResolvedValue({ snapshotId, feedbackId: 'FB-purged' });
    mocks.roster.mockResolvedValue([firstMember, secondMember]);
    mocks.createSnapshot.mockReturnValue([firstMember, secondMember]);
    mocks.audit.mockResolvedValue({});
  });

  it('chỉ chấp thuận mở snapshot khi chữ ký EIP-712 thứ hai đạt ngưỡng 2/5', async () => {
    const pending = {
      accessDecisionId: decisionId, snapshotId, feedbackId: 'FB-purged', status: 'PENDING' as const,
      committeeSnapshot: [firstMember, secondMember], votes: [{ voterUserId: 'member-1', voterRole: 'executive_member' as const, decision: 'APPROVE' as const }],
      signingRequests: [], openedAt: new Date(), deadlineAt: new Date(Date.now() + 60_000), resolvedAt: null
    };
    mocks.findPendingAccess.mockResolvedValue(null);
    mocks.createAccess.mockResolvedValue(pending);
    let accessWithRequest: Record<string, unknown> = pending;
    mocks.findOneAndUpdate.mockImplementation((_filter, update) => {
      if ('$push' in update && 'signingRequests' in (update.$push as Record<string, unknown>)) {
        const request = (update.$push as { signingRequests: Record<string, unknown> }).signingRequests;
        accessWithRequest = { ...pending, signingRequests: [request] };
        return mongooseResult(accessWithRequest);
      }
      if ('$push' in update && 'votes' in (update.$push as Record<string, unknown>)) {
        return mongooseResult({ ...accessWithRequest, votes: [...pending.votes, (update.$push as { votes: Record<string, unknown> }).votes] });
      }
      return mongooseResult({ ...accessWithRequest, status: 'APPROVED', resolvedAt: new Date() });
    });

    const payload = await prepareFeedbackPurgeSnapshotAccessSignature('member-2', { snapshotId, decision: 'APPROVE', reason: 'Đã đối chiếu hồ sơ điều tra và cần mở snapshot.' });
    const signature = await walletTwo.signTypedData(payload.domain, payload.types, { ...payload.value, nonce: BigInt(payload.value.nonce), deadline: BigInt(payload.value.deadline) });
    mocks.findAccess.mockResolvedValue(accessWithRequest);

    const result = await voteForFeedbackPurgeSnapshotAccess('member-2', {
      accessDecisionId: decisionId, decision: 'APPROVE', reason: 'Đã đối chiếu hồ sơ điều tra và cần mở snapshot.', signingRequestId: payload.signingRequestId, signature
    });

    expect(result.status).toBe('APPROVED');
    expect(mocks.findOneAndUpdate).toHaveBeenCalledTimes(3);
  });

  it('chỉ trả nội dung đã giải mã cho chính người đã ký APPROVE trong quorum 2/5 và ghi audit', async () => {
    mocks.findAccess.mockResolvedValue({
      accessDecisionId: decisionId, snapshotId, status: 'APPROVED', resolvedAt: new Date(), committeeSnapshot: [firstMember, secondMember],
      votes: [{ voterUserId: 'member-1', decision: 'APPROVE' }, { voterUserId: 'member-2', decision: 'APPROVE' }]
    });
    mocks.findSnapshotForRead.mockResolvedValue({ snapshotId, feedbackId: 'FB-purged', encryptedPayload: 'encrypted' });
    mocks.decrypt.mockReturnValue({ feedbackId: 'FB-purged', comment: 'nội dung gốc' });

    await expect(readAuthorizedFeedbackPurgeSnapshot('member-1', decisionId)).resolves.toEqual({ feedbackId: 'FB-purged', comment: 'nội dung gốc' });
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ actionType: 'FEEDBACK_SNAPSHOT_ACCESS', targetId: snapshotId }));

    await expect(readAuthorizedFeedbackPurgeSnapshot('member-other', decisionId)).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
  });

  it('từ chối giải mã khi quyền mở snapshot 2/5 đã quá cửa sổ 24 giờ', async () => {
    mocks.findAccess.mockResolvedValue({
      accessDecisionId: decisionId, snapshotId, status: 'APPROVED', resolvedAt: new Date(Date.now() - 24 * 60 * 60 * 1000), committeeSnapshot: [firstMember, secondMember],
      votes: [{ voterUserId: 'member-1', decision: 'APPROVE' }, { voterUserId: 'member-2', decision: 'APPROVE' }]
    });

    await expect(readAuthorizedFeedbackPurgeSnapshot('member-1', decisionId)).rejects.toMatchObject({ errorCode: 'REQUEST_EXPIRED' });
    expect(mocks.findSnapshotForRead).not.toHaveBeenCalled();
    expect(mocks.decrypt).not.toHaveBeenCalled();
  });

  it('không mở phiên ký mới cho snapshot đã hết thời hạn retention', async () => {
    mocks.findSnapshot.mockResolvedValue({
      snapshotId,
      feedbackId: 'FB-purged',
      expiresAt: new Date(0),
      retentionHoldReason: null
    });

    await expect(prepareFeedbackPurgeSnapshotAccessSignature('member-1', {
      snapshotId,
      decision: 'APPROVE',
      reason: 'Cần mở bản snapshot đã hết hạn để kiểm tra.'
    })).rejects.toMatchObject({ errorCode: 'NOT_FOUND' });
    expect(mocks.roster).not.toHaveBeenCalled();
  });
});
