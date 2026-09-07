import { randomBytes } from 'crypto';
import { getAddress, isAddress, keccak256, toUtf8Bytes, verifyTypedData, type TypedDataField } from 'ethers';
import { EXECUTIVE_COMMITTEE_POLICY } from '../constants/governanceRoles';
import { createDisbursementCommitteeSnapshot, ensureExecutiveCommitteeRosterReady } from './disbursementCommitteeVoting.service';
import {
  createFeedbackPurgeSnapshotAccess,
  FeedbackPurgeSnapshotAccessMongoModel,
  findFeedbackPurgeSnapshotAccessById,
  findPendingFeedbackPurgeSnapshotAccess,
  type FeedbackPurgeSnapshotAccessRecord
} from '../models/feedbackPurgeSnapshotAccessModel';
import { findFeedbackPurgeSnapshotById, findFeedbackPurgeSnapshotForAuthorizedRead, setFeedbackPurgeSnapshotRetentionHold } from '../models/feedbackPurgeSnapshotModel';
import { decryptFeedbackPurgeSnapshot } from './feedbackPurgeSnapshotCrypto.service';
import { recordAdminAuditLog } from './audit-log.service';
import { ApplicationError } from '../utils/applicationError';
import type { AuditRequestContext } from '../utils/auditRequestContext';
import type { FeedbackModerationDecision, FeedbackModerationSignedPayload } from '../models/feedbackModerationCommitteeVoteModel';

const ACCESS_WINDOW_MS = 24 * 60 * 60 * 1000;
const SIGNATURE_GRACE_MS = 24 * 60 * 60 * 1000;
const SNAPSHOT_ACCESS_DOMAIN = { name: 'DCPFeedbackPurgeSnapshotAccess', version: '1' } as const;
const SNAPSHOT_ACCESS_TYPES: { FeedbackModerationVote: TypedDataField[] } = {
  FeedbackModerationVote: [
    { name: 'decisionId', type: 'bytes32' }, { name: 'feedbackIdHash', type: 'bytes32' }, { name: 'action', type: 'uint8' },
    { name: 'approved', type: 'bool' }, { name: 'reasonHash', type: 'bytes32' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }
  ]
};

export interface FeedbackPurgeSnapshotAccessSignaturePayload extends FeedbackModerationSignedPayload {
  signingRequestId: string;
}

export interface SubmitFeedbackPurgeSnapshotAccessVoteInput {
  accessDecisionId: string;
  decision: FeedbackModerationDecision;
  reason: string;
  signingRequestId: string;
  signature: string;
  requestContext?: AuditRequestContext;
}

/** Chuẩn hoá lý do trước khi hash để client không thể đổi whitespace sau lúc xin payload ký. */
function validateReason(reason: string): string {
  const normalized = reason.replace(/\s+/g, ' ').trim();
  if (normalized.length < 10 || normalized.length > 1_000) {
    throw new ApplicationError('Lý do mở snapshot phải dài từ 10 đến 1000 ký tự.', 400, 'VALIDATION_ERROR');
  }
  return normalized;
}

/** Đọc chain ID cho domain EIP-712, không cho phép ký nếu vận hành thiếu cấu hình mạng. */
function getChainId(): number {
  const chainId = Number(process.env.BLOCKCHAIN_CHAIN_ID || 0);
  if (!Number.isSafeInteger(chainId) || chainId <= 0) {
    if (process.env.NODE_ENV === 'test') return 80002;
    throw new ApplicationError('Thiếu BLOCKCHAIN_CHAIN_ID hợp lệ để mở snapshot.', 503, 'BLOCKCHAIN_UNAVAILABLE');
  }
  return chainId;
}

/** Hash các định danh theo namespace access để chữ ký không thể tái sử dụng cho moderation feedback. */
function buildSignedPayload(input: {
  accessDecisionId: string;
  snapshotId: string;
  decision: FeedbackModerationDecision;
  reason: string;
  nonce: string;
  deadline: Date;
  chainId: number;
}): FeedbackModerationSignedPayload {
  return {
    domain: { ...SNAPSHOT_ACCESS_DOMAIN, chainId: input.chainId },
    types: SNAPSHOT_ACCESS_TYPES,
    value: {
      decisionId: keccak256(toUtf8Bytes(`DCP:FEEDBACK_SNAPSHOT_ACCESS:${input.accessDecisionId}`)),
      feedbackIdHash: keccak256(toUtf8Bytes(`DCP:FEEDBACK_SNAPSHOT:${input.snapshotId}`)),
      action: 4,
      approved: input.decision === 'APPROVE',
      reasonHash: keccak256(toUtf8Bytes(`DCP:FEEDBACK_SNAPSHOT_ACCESS:${input.reason}`)),
      nonce: input.nonce,
      deadline: String(Math.floor(input.deadline.getTime() / 1000))
    }
  };
}

/** Đánh giá ngưỡng 2/5 cùng phía; mở khoá đọc không cần Chair nhưng không một cá nhân nào tự mở được. */
function evaluateSnapshotAccessVerdict(record: FeedbackPurgeSnapshotAccessRecord): 'APPROVED' | 'REJECTED' | null {
  const hasTwoSameSide = (decision: FeedbackModerationDecision): boolean => record.votes.filter(vote => vote.decision === decision).length >= 2;
  if (hasTwoSameSide('APPROVE')) return 'APPROVED';
  if (hasTwoSameSide('REJECT')) return 'REJECTED';
  return record.votes.length >= record.committeeSnapshot.length ? 'REJECTED' : null;
}

/** Tạo hoặc lấy phiên mở khoá chờ xử lý, cố định roster giống voting G nhưng hạn ngắn hơn vì đây là truy cập PII. */
async function getOrCreatePendingSnapshotAccess(snapshotId: string): Promise<FeedbackPurgeSnapshotAccessRecord> {
  const snapshot = await findFeedbackPurgeSnapshotById(snapshotId);
  if (!snapshot) throw new ApplicationError('Không tìm thấy feedback purge snapshot.', 404, 'NOT_FOUND');
  if (snapshot.expiresAt && snapshot.expiresAt <= new Date() && !snapshot.retentionHoldReason) {
    throw new ApplicationError('Feedback purge snapshot đã hết hạn lưu giữ.', 404, 'NOT_FOUND');
  }
  const existing = await findPendingFeedbackPurgeSnapshotAccess(snapshotId);
  if (existing && existing.deadlineAt > new Date()) return existing;
  if (existing) {
    await FeedbackPurgeSnapshotAccessMongoModel.updateOne(
      { accessDecisionId: existing.accessDecisionId, status: 'PENDING', deadlineAt: { $lte: new Date() } },
      { $set: { status: 'REJECTED', resolvedAt: new Date() } }
    ).exec();
  }
  const roster = await ensureExecutiveCommitteeRosterReady();
  try {
    return await createFeedbackPurgeSnapshotAccess({
      snapshotId,
      feedbackId: snapshot.feedbackId,
      status: 'PENDING',
      committeeSnapshot: createDisbursementCommitteeSnapshot(roster),
      openedAt: new Date(),
      deadlineAt: new Date(Date.now() + ACCESS_WINDOW_MS)
    });
  } catch (error) {
    if ((error as { code?: number }).code === 11000) {
      const concurrent = await findPendingFeedbackPurgeSnapshotAccess(snapshotId);
      if (concurrent) return concurrent;
    }
    throw error;
  }
}

/** Cấp payload ký one-time cho ghế có trong snapshot access và chưa bỏ phiếu. */
export async function prepareFeedbackPurgeSnapshotAccessSignature(
  voterUserId: string,
  input: { snapshotId: string; decision: FeedbackModerationDecision; reason: string }
): Promise<FeedbackPurgeSnapshotAccessSignaturePayload> {
  const reason = validateReason(input.reason);
  const access = await getOrCreatePendingSnapshotAccess(input.snapshotId);
  const member = access.committeeSnapshot.find(candidate => candidate.userId === voterUserId);
  if (!member) throw new ApplicationError('Bạn không thuộc snapshot Ủy ban của phiên mở snapshot này.', 403, 'NOT_COMMITTEE_MEMBER');
  if (access.votes.some(vote => vote.voterUserId === voterUserId)) throw new ApplicationError('Bạn đã bỏ phiếu mở snapshot này.', 409, 'ALREADY_VOTED');
  if (access.deadlineAt <= new Date()) throw new ApplicationError('Phiên mở snapshot đã hết hạn.', 409, 'REQUEST_EXPIRED');
  const deadline = new Date(Math.max(access.deadlineAt.getTime(), Date.now()) + SIGNATURE_GRACE_MS);
  const signingRequest = {
    signingRequestId: randomBytes(16).toString('hex'), voterUserId, decision: input.decision, reasonCommitment: keccak256(toUtf8Bytes(`DCP:FEEDBACK_SNAPSHOT_ACCESS:${reason}`)),
    nonce: BigInt(`0x${randomBytes(32).toString('hex')}`).toString(), deadline, consumedAt: null
  };
  const updated = await FeedbackPurgeSnapshotAccessMongoModel.findOneAndUpdate(
    { accessDecisionId: access.accessDecisionId, status: 'PENDING', deadlineAt: { $gt: new Date() }, 'votes.voterUserId': { $ne: voterUserId } },
    { $push: { signingRequests: signingRequest } },
    { returnDocument: 'after' }
  ).lean<FeedbackPurgeSnapshotAccessRecord>().exec();
  if (!updated) throw new ApplicationError('Phiên mở snapshot vừa thay đổi, vui lòng tải lại.', 409, 'CONFLICT');
  return {
    signingRequestId: signingRequest.signingRequestId,
    ...buildSignedPayload({ accessDecisionId: updated.accessDecisionId, snapshotId: updated.snapshotId, decision: input.decision, reason, nonce: signingRequest.nonce, deadline, chainId: getChainId() })
  };
}

/** Xác minh chữ ký ví snapshot, consume one-time request và ghi phiếu CAS trước khi đánh giá ngưỡng 2/5. */
export async function voteForFeedbackPurgeSnapshotAccess(voterUserId: string, input: SubmitFeedbackPurgeSnapshotAccessVoteInput): Promise<FeedbackPurgeSnapshotAccessRecord> {
  const reason = validateReason(input.reason);
  const access = await findFeedbackPurgeSnapshotAccessById(input.accessDecisionId);
  if (!access) throw new ApplicationError('Không tìm thấy phiên mở snapshot.', 404, 'NOT_FOUND');
  const member = access.committeeSnapshot.find(candidate => candidate.userId === voterUserId);
  if (!member || !isAddress(member.governanceWalletAddress || member.walletAddress)) throw new ApplicationError('Ví hoặc quyền Ủy ban không hợp lệ.', 403, 'NOT_COMMITTEE_MEMBER');
  const signingRequest = access.signingRequests.find(candidate => candidate.signingRequestId === input.signingRequestId);
  if (!signingRequest || signingRequest.voterUserId !== voterUserId || signingRequest.decision !== input.decision || signingRequest.consumedAt || signingRequest.deadline <= new Date() || signingRequest.reasonCommitment !== keccak256(toUtf8Bytes(`DCP:FEEDBACK_SNAPSHOT_ACCESS:${reason}`))) {
    throw new ApplicationError('Yêu cầu ký mở snapshot không hợp lệ, đã dùng hoặc đã hết hạn.', 409, 'CONFLICT');
  }
  const signedPayload = buildSignedPayload({ accessDecisionId: access.accessDecisionId, snapshotId: access.snapshotId, decision: input.decision, reason, nonce: signingRequest.nonce, deadline: signingRequest.deadline, chainId: getChainId() });
  let signerAddress: string;
  try {
    signerAddress = getAddress(verifyTypedData(signedPayload.domain, signedPayload.types, { ...signedPayload.value, nonce: BigInt(signedPayload.value.nonce), deadline: BigInt(signedPayload.value.deadline) }, input.signature));
  } catch {
    throw new ApplicationError('Chữ ký EIP-712 mở snapshot không hợp lệ.', 400, 'VALIDATION_ERROR');
  }
  if (signerAddress !== getAddress(member.governanceWalletAddress || member.walletAddress)) throw new ApplicationError('Chữ ký không thuộc ví ghế Ủy ban trong snapshot.', 403, 'FORBIDDEN');
  const now = new Date();
  const updated = await FeedbackPurgeSnapshotAccessMongoModel.findOneAndUpdate(
    { accessDecisionId: access.accessDecisionId, status: 'PENDING', deadlineAt: { $gt: now }, 'votes.voterUserId': { $ne: voterUserId }, signingRequests: { $elemMatch: { signingRequestId: input.signingRequestId, consumedAt: null, deadline: { $gt: now } } } },
    { $push: { votes: { voterUserId, voterRole: member.role, signerAddress: signerAddress.toLowerCase(), decision: input.decision, reason, signature: input.signature, signedPayload, votedAt: now } }, $set: { 'signingRequests.$.consumedAt': now } },
    { returnDocument: 'after' }
  ).lean<FeedbackPurgeSnapshotAccessRecord>().exec();
  if (!updated) throw new ApplicationError('Phiếu đã được ghi hoặc phiên mở snapshot đã thay đổi.', 409, 'CONFLICT');
  const verdict = evaluateSnapshotAccessVerdict(updated);
  if (!verdict) return updated;
  const resolved = await FeedbackPurgeSnapshotAccessMongoModel.findOneAndUpdate(
    { accessDecisionId: updated.accessDecisionId, status: 'PENDING' },
    { $set: { status: verdict, resolvedAt: new Date() } },
    { returnDocument: 'after' }
  ).lean<FeedbackPurgeSnapshotAccessRecord>().exec();
  return resolved || updated;
}

/** Trả nội dung snapshot chỉ cho người đã ký APPROVE trong một phiên 2/5 được chấp thuận và audit từng lần mở. */
export async function readAuthorizedFeedbackPurgeSnapshot(
  voterUserId: string,
  accessDecisionId: string,
  requestContext?: AuditRequestContext
): Promise<unknown> {
  const access = await findFeedbackPurgeSnapshotAccessById(accessDecisionId);
  if (!access || access.status !== 'APPROVED' || !access.votes.some(vote => vote.voterUserId === voterUserId && vote.decision === 'APPROVE')) {
    throw new ApplicationError('Bạn chưa có quyền mở snapshot này.', 403, 'FORBIDDEN');
  }
  if (!access.resolvedAt || access.resolvedAt.getTime() + ACCESS_WINDOW_MS <= Date.now()) {
    throw new ApplicationError('Quyền mở snapshot đã hết hạn; cần một phiên phê duyệt 2/5 mới.', 409, 'REQUEST_EXPIRED');
  }
  const snapshot = await findFeedbackPurgeSnapshotForAuthorizedRead(access.snapshotId);
  if (!snapshot?.encryptedPayload) throw new ApplicationError('Snapshot không còn tồn tại hoặc đã hết hạn.', 404, 'NOT_FOUND');
  await recordAdminAuditLog({
    actionId: `feedback-snapshot-access:${access.accessDecisionId}:${voterUserId}`,
    actorType: 'ADMIN', adminId: voterUserId, adminRole: access.committeeSnapshot.find(member => member.userId === voterUserId)?.role || null,
    actionType: 'FEEDBACK_SNAPSHOT_ACCESS', targetId: snapshot.snapshotId, targetType: 'FEEDBACK_PURGE_SNAPSHOT', reason: null, requestContext,
    context: { snapshotId: snapshot.snapshotId, feedbackId: snapshot.feedbackId, decisionId: access.accessDecisionId, accessGrantedAt: access.resolvedAt?.toISOString() || null }
  });
  return decryptFeedbackPurgeSnapshot(snapshot.encryptedPayload);
}

/** Đặt/gỡ retention hold từ workflow điều tra đã được phân quyền, không cho worker tự xoá bản đang tranh chấp. */
export async function updateFeedbackPurgeSnapshotRetentionHold(snapshotId: string, reason: string | null, expiresAt: Date | null) {
  return setFeedbackPurgeSnapshotRetentionHold(snapshotId, reason, expiresAt);
}

/** Xuất policy 2/5 để controller/UI không thể suy diễn ngưỡng khác với service. */
export const FEEDBACK_PURGE_SNAPSHOT_ACCESS_POLICY = {
  requiredApprovals: 2,
  committeeSeats: EXECUTIVE_COMMITTEE_POLICY.chairCount + EXECUTIVE_COMMITTEE_POLICY.memberCount
} as const;
