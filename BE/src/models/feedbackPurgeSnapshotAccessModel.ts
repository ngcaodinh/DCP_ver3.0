import crypto from 'crypto';
import mongoose, { Schema } from 'mongoose';
import { EXECUTIVE_CHAIR_ROLE, EXECUTIVE_MEMBER_ROLE } from '../constants/governanceRoles';
import type { FeedbackModerationCommitteeSnapshotMember, FeedbackModerationDecision, FeedbackModerationSignedPayload } from './feedbackModerationCommitteeVoteModel';

export type FeedbackPurgeSnapshotAccessStatus = 'PENDING' | 'APPROVED' | 'REJECTED';

export interface FeedbackPurgeSnapshotAccessSigningRequest {
  signingRequestId: string;
  voterUserId: string;
  decision: FeedbackModerationDecision;
  reasonCommitment: string;
  nonce: string;
  deadline: Date;
  consumedAt: Date | null;
}

export interface FeedbackPurgeSnapshotAccessVote {
  voterUserId: string;
  voterRole: typeof EXECUTIVE_CHAIR_ROLE | typeof EXECUTIVE_MEMBER_ROLE;
  signerAddress: string;
  decision: FeedbackModerationDecision;
  reason: string;
  signature: string;
  signedPayload: FeedbackModerationSignedPayload;
  votedAt: Date;
}

export interface FeedbackPurgeSnapshotAccessRecord {
  accessDecisionId: string;
  snapshotId: string;
  feedbackId: string;
  status: FeedbackPurgeSnapshotAccessStatus;
  committeeSnapshot: FeedbackModerationCommitteeSnapshotMember[];
  votes: FeedbackPurgeSnapshotAccessVote[];
  signingRequests: FeedbackPurgeSnapshotAccessSigningRequest[];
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
  domain: { name: { type: String, required: true }, version: { type: String, required: true }, chainId: { type: Number, required: true } },
  types: { FeedbackModerationVote: { type: [typedDataFieldSchema], required: true } },
  value: {
    decisionId: { type: String, required: true }, feedbackIdHash: { type: String, required: true }, action: { type: Number, required: true },
    approved: { type: Boolean, required: true }, reasonHash: { type: String, required: true }, nonce: { type: String, required: true }, deadline: { type: String, required: true }
  }
}, { _id: false });

const signingRequestSchema = new Schema<FeedbackPurgeSnapshotAccessSigningRequest>({
  signingRequestId: { type: String, required: true }, voterUserId: { type: String, required: true },
  decision: { type: String, enum: ['APPROVE', 'REJECT'], required: true }, reasonCommitment: { type: String, required: true },
  nonce: { type: String, required: true }, deadline: { type: Date, required: true }, consumedAt: { type: Date, default: null }
}, { _id: false });

const voteSchema = new Schema<FeedbackPurgeSnapshotAccessVote>({
  voterUserId: { type: String, required: true }, voterRole: { type: String, enum: [EXECUTIVE_CHAIR_ROLE, EXECUTIVE_MEMBER_ROLE], required: true },
  signerAddress: { type: String, required: true, lowercase: true }, decision: { type: String, enum: ['APPROVE', 'REJECT'], required: true },
  reason: { type: String, required: true }, signature: { type: String, required: true }, signedPayload: { type: signedPayloadSchema, required: true }, votedAt: { type: Date, required: true }
}, { _id: false });

const feedbackPurgeSnapshotAccessSchema = new Schema<FeedbackPurgeSnapshotAccessRecord>({
  accessDecisionId: { type: String, required: true, unique: true }, snapshotId: { type: String, required: true, index: true }, feedbackId: { type: String, required: true },
  status: { type: String, enum: ['PENDING', 'APPROVED', 'REJECTED'], default: 'PENDING', index: true }, committeeSnapshot: { type: [snapshotMemberSchema], default: [] },
  votes: { type: [voteSchema], default: [] }, signingRequests: { type: [signingRequestSchema], default: [] }, openedAt: { type: Date, required: true }, deadlineAt: { type: Date, required: true }, resolvedAt: { type: Date, default: null }
}, { collection: 'feedback_purge_snapshot_accesses', timestamps: true });

feedbackPurgeSnapshotAccessSchema.index({ snapshotId: 1 }, { unique: true, partialFilterExpression: { status: 'PENDING' } });
feedbackPurgeSnapshotAccessSchema.index({ status: 1, deadlineAt: 1 });

export const FeedbackPurgeSnapshotAccessMongoModel = mongoose.models?.FeedbackPurgeSnapshotAccess
  || mongoose.model<FeedbackPurgeSnapshotAccessRecord>('FeedbackPurgeSnapshotAccess', feedbackPurgeSnapshotAccessSchema);

/** Tạo một phiên mở khoá snapshot duy nhất, snapshot Ủy ban được cố định cho toàn bộ phiên 2/5. */
export async function createFeedbackPurgeSnapshotAccess(input: Omit<FeedbackPurgeSnapshotAccessRecord, 'accessDecisionId' | 'votes' | 'signingRequests' | 'resolvedAt' | 'createdAt' | 'updatedAt'>): Promise<FeedbackPurgeSnapshotAccessRecord> {
  const created = await FeedbackPurgeSnapshotAccessMongoModel.create({
    ...input, accessDecisionId: crypto.randomUUID(), votes: [], signingRequests: [], resolvedAt: null
  });
  return created.toObject() as FeedbackPurgeSnapshotAccessRecord;
}

/** Đọc phiên mở khoá theo ID để ký, vote hoặc kiểm tra quyền trả ciphertext đã giải mã. */
export async function findFeedbackPurgeSnapshotAccessById(accessDecisionId: string): Promise<FeedbackPurgeSnapshotAccessRecord | null> {
  return FeedbackPurgeSnapshotAccessMongoModel.findOne({ accessDecisionId }).lean<FeedbackPurgeSnapshotAccessRecord>().exec();
}

/** Đọc phiên mở khoá còn chờ của một snapshot để các Ủy viên cùng tham gia đúng một quorum. */
export async function findPendingFeedbackPurgeSnapshotAccess(snapshotId: string): Promise<FeedbackPurgeSnapshotAccessRecord | null> {
  return FeedbackPurgeSnapshotAccessMongoModel.findOne({ snapshotId, status: 'PENDING' }).lean<FeedbackPurgeSnapshotAccessRecord>().exec();
}
