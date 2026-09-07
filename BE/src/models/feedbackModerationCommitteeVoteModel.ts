import crypto from 'crypto';
import mongoose, { Schema } from 'mongoose';
import { EXECUTIVE_CHAIR_ROLE, EXECUTIVE_MEMBER_ROLE } from '../constants/governanceRoles';

export type FeedbackModerationAction = 'FLAG' | 'UNFLAG' | 'DELETE' | 'RESTORE';
export type FeedbackModerationDecision = 'APPROVE' | 'REJECT';
export type FeedbackModerationCommitteeStatus = 'PENDING' | 'APPROVED' | 'REJECTED';
export type FeedbackModerationCommitteeRole = typeof EXECUTIVE_CHAIR_ROLE | typeof EXECUTIVE_MEMBER_ROLE;

export interface FeedbackModerationCommitteeSnapshotMember {
  userId: string;
  role: FeedbackModerationCommitteeRole;
  fullName: string;
  walletAddress: string;
  governanceWalletAddress: string | null;
}

export interface FeedbackModerationSignedPayload {
  domain: { name: string; version: string; chainId: number };
  types: { FeedbackModerationVote: Array<{ name: string; type: string }> };
  value: {
    decisionId: string;
    feedbackIdHash: string;
    action: number;
    approved: boolean;
    reasonHash: string;
    nonce: string;
    deadline: string;
  };
}

export interface FeedbackModerationCommitteeVote {
  voterUserId: string;
  voterRole: FeedbackModerationCommitteeRole;
  signerAddress: string;
  decision: FeedbackModerationDecision;
  reason: string;
  signature: string;
  signedPayload: FeedbackModerationSignedPayload;
  votedAt: Date;
}

export interface FeedbackModerationSupersededVoteRound {
  committeeSnapshot: FeedbackModerationCommitteeSnapshotMember[];
  votes: FeedbackModerationCommitteeVote[];
  supersededAt: Date;
  reason: string;
}

export interface FeedbackModerationCommitteeVoteRecord {
  decisionId: string;
  feedbackId: string;
  action: FeedbackModerationAction;
  proposalReason: string;
  proposedByUserId: string | null;
  proposedByRole: string | null;
  status: FeedbackModerationCommitteeStatus;
  committeeSnapshot: FeedbackModerationCommitteeSnapshotMember[];
  requiredMemberVotes: number;
  votes: FeedbackModerationCommitteeVote[];
  supersededVoteRounds: FeedbackModerationSupersededVoteRound[];
  openedAt: Date;
  deadlineAt: Date;
  resolvedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const snapshotMemberSchema = new Schema<FeedbackModerationCommitteeSnapshotMember>({
  userId: { type: String, required: true },
  role: { type: String, enum: [EXECUTIVE_CHAIR_ROLE, EXECUTIVE_MEMBER_ROLE], required: true },
  fullName: { type: String, required: true },
  walletAddress: { type: String, required: true },
  governanceWalletAddress: { type: String, default: null }
}, { _id: false });

const typedDataFieldSchema = new Schema<{ name: string; type: string }>({
  name: { type: String, required: true },
  type: { type: String, required: true }
}, { _id: false });

const signedPayloadSchema = new Schema<FeedbackModerationSignedPayload>({
  domain: {
    name: { type: String, required: true },
    version: { type: String, required: true },
    chainId: { type: Number, required: true }
  },
  types: {
    FeedbackModerationVote: { type: [typedDataFieldSchema], required: true }
  },
  value: {
    decisionId: { type: String, required: true },
    feedbackIdHash: { type: String, required: true },
    action: { type: Number, required: true },
    approved: { type: Boolean, required: true },
    reasonHash: { type: String, required: true },
    nonce: { type: String, required: true },
    deadline: { type: String, required: true }
  }
}, { _id: false });

const voteSchema = new Schema<FeedbackModerationCommitteeVote>({
  voterUserId: { type: String, required: true },
  voterRole: { type: String, enum: [EXECUTIVE_CHAIR_ROLE, EXECUTIVE_MEMBER_ROLE], required: true },
  signerAddress: { type: String, required: true, lowercase: true },
  decision: { type: String, enum: ['APPROVE', 'REJECT'], required: true },
  reason: { type: String, required: true },
  signature: { type: String, required: true },
  signedPayload: { type: signedPayloadSchema, required: true },
  votedAt: { type: Date, required: true }
}, { _id: false });

const supersededVoteRoundSchema = new Schema<FeedbackModerationSupersededVoteRound>({
  committeeSnapshot: { type: [snapshotMemberSchema], required: true },
  votes: { type: [voteSchema], required: true },
  supersededAt: { type: Date, required: true },
  reason: { type: String, required: true }
}, { _id: false });

const feedbackModerationCommitteeVoteSchema = new Schema<FeedbackModerationCommitteeVoteRecord>({
  decisionId: { type: String, required: true, unique: true },
  feedbackId: { type: String, required: true, index: true },
  action: { type: String, enum: ['FLAG', 'UNFLAG', 'DELETE', 'RESTORE'], required: true },
  proposalReason: { type: String, required: true },
  proposedByUserId: { type: String, default: null },
  proposedByRole: { type: String, default: null },
  status: { type: String, enum: ['PENDING', 'APPROVED', 'REJECTED'], required: true, default: 'PENDING' },
  committeeSnapshot: { type: [snapshotMemberSchema], required: true, default: [] },
  requiredMemberVotes: { type: Number, required: true },
  votes: { type: [voteSchema], required: true, default: [] },
  supersededVoteRounds: { type: [supersededVoteRoundSchema], required: true, default: [] },
  openedAt: { type: Date, required: true },
  deadlineAt: { type: Date, required: true },
  resolvedAt: { type: Date, default: null }
}, { collection: 'feedback_moderation_committee_votes', timestamps: true });

feedbackModerationCommitteeVoteSchema.index({ status: 1, deadlineAt: 1, decisionId: 1 });
feedbackModerationCommitteeVoteSchema.index({ feedbackId: 1, status: 1 });
feedbackModerationCommitteeVoteSchema.index({ 'committeeSnapshot.userId': 1, status: 1, deadlineAt: 1 });
feedbackModerationCommitteeVoteSchema.index(
  { feedbackId: 1 },
  { unique: true, partialFilterExpression: { status: 'PENDING' } }
);

export const FeedbackModerationCommitteeVoteMongoModel = mongoose.models?.FeedbackModerationCommitteeVote
  || mongoose.model<FeedbackModerationCommitteeVoteRecord>('FeedbackModerationCommitteeVote', feedbackModerationCommitteeVoteSchema);

/** Tạo một đề xuất moderation với snapshot Ủy ban bất biến tại thời điểm mở hồ sơ. */
export async function createFeedbackModerationCommitteeVote(
  payload: Omit<FeedbackModerationCommitteeVoteRecord, 'decisionId' | 'votes' | 'supersededVoteRounds' | 'resolvedAt' | 'createdAt' | 'updatedAt'>
): Promise<FeedbackModerationCommitteeVoteRecord> {
  const created = await FeedbackModerationCommitteeVoteMongoModel.create({
    ...payload,
    decisionId: crypto.randomUUID(),
    votes: [],
    supersededVoteRounds: [],
    resolvedAt: null
  });
  return created.toObject() as FeedbackModerationCommitteeVoteRecord;
}

/** Đọc hồ sơ quyết định theo ID public để vote, proof API và luồng kiểm tra cùng dùng một nguồn. */
export async function findFeedbackModerationCommitteeVoteById(
  decisionId: string
): Promise<FeedbackModerationCommitteeVoteRecord | null> {
  return FeedbackModerationCommitteeVoteMongoModel.findOne({ decisionId })
    .lean<FeedbackModerationCommitteeVoteRecord>()
    .exec();
}

/** Đọc proposal còn mở của feedback để ngăn hai quyết định trái chiều chạy song song. */
export async function findPendingFeedbackModerationCommitteeVoteByFeedbackId(
  feedbackId: string
): Promise<FeedbackModerationCommitteeVoteRecord | null> {
  return FeedbackModerationCommitteeVoteMongoModel.findOne({ feedbackId, status: 'PENDING' })
    .lean<FeedbackModerationCommitteeVoteRecord>()
    .exec();
}

/** Liệt kê hàng chờ chỉ thuộc snapshot của ủy viên đang đăng nhập. */
export async function findPendingFeedbackModerationCommitteeVotes(
  voterUserId: string,
  limitCount: number = 20
): Promise<FeedbackModerationCommitteeVoteRecord[]> {
  const limit = Number.isInteger(limitCount) ? Math.max(1, Math.min(50, limitCount)) : 20;
  return FeedbackModerationCommitteeVoteMongoModel.find({
    status: 'PENDING',
    deadlineAt: { $gt: new Date() },
    'committeeSnapshot.userId': voterUserId,
    'votes.voterUserId': { $ne: voterUserId }
  })
    .sort({ deadlineAt: 1, decisionId: 1 })
    .limit(limit)
    .lean<FeedbackModerationCommitteeVoteRecord[]>()
    .exec();
}
