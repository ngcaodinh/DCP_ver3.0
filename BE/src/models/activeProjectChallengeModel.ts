import mongoose, { Schema, type ClientSession } from 'mongoose';
import { projectChallengeEvidencePhotoSchema, type ProjectChallengeEvidencePhoto } from './projectChallengeModel';

export interface ActiveProjectChallenge {
  challengeId: string; projectId: string; auditorUserId: string; reason: string;
  evidencePhotos: ProjectChallengeEvidencePhoto[]; freezeDecisionId: string;
  status: 'AWAITING_SIGNATURES' | 'AWAITING_CONFIRMATIONS' | 'FROZEN' | 'RESOLVED'; active: boolean; createdAt: Date;
  freezeTransactionHash?: string | null; resolutionTransactionHash?: string | null;
}
const schema = new Schema<ActiveProjectChallenge>({
  challengeId: { type: String, required: true, unique: true }, projectId: { type: String, required: true }, auditorUserId: { type: String, required: true },
  reason: { type: String, required: true, minlength: 30, maxlength: 2000 }, evidencePhotos: { type: [projectChallengeEvidencePhotoSchema], default: [] },
  freezeDecisionId: { type: String, required: true, unique: true }, status: { type: String, enum: ['AWAITING_SIGNATURES', 'AWAITING_CONFIRMATIONS', 'FROZEN', 'RESOLVED'], required: true },
  active: { type: Boolean, required: true }, createdAt: { type: Date, required: true },
  freezeTransactionHash: { type: String, default: null }, resolutionTransactionHash: { type: String, default: null }
}, { strict: 'throw' });
schema.index({ projectId: 1 }, { unique: true, partialFilterExpression: { active: true } });
schema.index({ auditorUserId: 1, createdAt: -1, challengeId: 1 });
schema.index({ 'evidencePhotos.fieldSessionReservationId': 1 }, { sparse: true });
export const ActiveProjectChallengeModel = mongoose.models?.ActiveProjectChallenge || mongoose.model<ActiveProjectChallenge>('ActiveProjectChallenge', schema);

/** Ghi hồ sơ ACTIVE trong cùng transaction với guard và đề xuất, tách khỏi vòng niêm yết cũ. */
export async function createActiveProjectChallenge(record: ActiveProjectChallenge, session?: ClientSession): Promise<void> {
  await ActiveProjectChallengeModel.create([record], session ? { session } : {});
}

/** Chỉ trả lịch sử của chính auditor với phân trang ổn định, không đọc các vụ của người khác. */
export async function listActiveProjectChallenges(auditorUserId: string, page: number): Promise<Array<Pick<ActiveProjectChallenge, 'challengeId' | 'projectId' | 'status' | 'freezeDecisionId' | 'freezeTransactionHash' | 'resolutionTransactionHash' | 'createdAt'>>> {
  return ActiveProjectChallengeModel.find({ auditorUserId }, { _id: 0, challengeId: 1, projectId: 1, status: 1, freezeDecisionId: 1, freezeTransactionHash: 1, resolutionTransactionHash: 1, createdAt: 1 }).sort({ createdAt: -1, challengeId: 1 }).skip((page - 1) * 25).limit(25).lean<ActiveProjectChallenge[]>().exec();
}
