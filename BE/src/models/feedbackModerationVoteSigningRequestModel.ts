import crypto from 'crypto';
import mongoose, { Schema } from 'mongoose';
import type { FeedbackModerationAction, FeedbackModerationDecision } from './feedbackModerationCommitteeVoteModel';

export interface FeedbackModerationVoteSigningRequest {
  signingRequestId: string;
  decisionId: string;
  feedbackId: string;
  action: FeedbackModerationAction;
  decision: FeedbackModerationDecision;
  voterUserId: string;
  reasonCommitment: string;
  nonce: string;
  deadline: Date;
  chainId: number;
  consumedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const feedbackModerationVoteSigningRequestSchema = new Schema<FeedbackModerationVoteSigningRequest>({
  signingRequestId: { type: String, required: true, unique: true },
  decisionId: { type: String, required: true, index: true },
  feedbackId: { type: String, required: true },
  action: { type: String, enum: ['FLAG', 'UNFLAG', 'DELETE', 'RESTORE'], required: true },
  decision: { type: String, enum: ['APPROVE', 'REJECT'], required: true },
  voterUserId: { type: String, required: true },
  reasonCommitment: { type: String, required: true, lowercase: true },
  nonce: { type: String, required: true },
  deadline: { type: Date, required: true, index: { expires: 0 } },
  chainId: { type: Number, required: true },
  consumedAt: { type: Date, default: null }
}, { collection: 'feedback_moderation_vote_signing_requests', timestamps: true });

feedbackModerationVoteSigningRequestSchema.index({ decisionId: 1, voterUserId: 1, consumedAt: 1, deadline: 1 });

export const FeedbackModerationVoteSigningRequestMongoModel = mongoose.models?.FeedbackModerationVoteSigningRequest
  || mongoose.model<FeedbackModerationVoteSigningRequest>('FeedbackModerationVoteSigningRequest', feedbackModerationVoteSigningRequestSchema);

/** Lưu một yêu cầu ký server-issued để nonce không thể do trình duyệt tự tạo hoặc replay. */
export async function createFeedbackModerationVoteSigningRequest(
  payload: Omit<FeedbackModerationVoteSigningRequest, 'signingRequestId' | 'consumedAt' | 'createdAt' | 'updatedAt'>
): Promise<FeedbackModerationVoteSigningRequest> {
  const created = await FeedbackModerationVoteSigningRequestMongoModel.create({
    ...payload,
    signingRequestId: crypto.randomUUID(),
    consumedAt: null
  });
  return created.toObject() as FeedbackModerationVoteSigningRequest;
}

/** Đọc yêu cầu ký trước khi server dựng lại đúng typed data để ecrecover. */
export async function findFeedbackModerationVoteSigningRequest(
  signingRequestId: string
): Promise<FeedbackModerationVoteSigningRequest | null> {
  return FeedbackModerationVoteSigningRequestMongoModel.findOne({ signingRequestId })
    .lean<FeedbackModerationVoteSigningRequest>()
    .exec();
}

/** Consume bằng CAS để một chữ ký chỉ có thể trở thành đúng một phiếu. */
export async function consumeFeedbackModerationVoteSigningRequest(signingRequestId: string): Promise<boolean> {
  const result = await FeedbackModerationVoteSigningRequestMongoModel.updateOne(
    { signingRequestId, consumedAt: null, deadline: { $gt: new Date() } },
    { $set: { consumedAt: new Date() } }
  ).exec();
  return result.modifiedCount === 1;
}
