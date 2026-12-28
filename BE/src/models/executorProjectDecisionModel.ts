import mongoose, { Schema, type ClientSession } from 'mongoose';

export type ExecutorProjectAction = 'FREEZE' | 'UNFREEZE' | 'CLEAR_EVIDENCE' | 'CLOSE_PROJECT' | 'SLASH_AUDITOR';
export interface ExecutorAuditorPenalty { fieldReportId: string; auditorUserId: string; staker: string; amount: string; reasonCode: string }
export interface ExecutorProjectDecision {
  decisionId: string; projectId: string; action: ExecutorProjectAction; reason: string; evidenceCids: string[];
  reasonHash: string; subjectId: string; sequence: string | null; lockId: string | null;
  chainId: number; executorAddress: string; createdBy: string; createdAt: Date; confirmedTransactionHash: string | null;
  penalty?: ExecutorAuditorPenalty | null;
  activeChallengeId?: string | null;
}
export interface ExecutorProjectSignature {
  signingRequestId: string; decisionId: string; userId: string; signer: string; seat: number;
  kind: number; committeeEpoch: string; nonce: string; deadline: string; expiresAt: Date; signature: string | null;
}
const decisionSchema = new Schema<ExecutorProjectDecision>({
  activeChallengeId: { type: String, default: null },
  decisionId: { type: String, required: true, unique: true }, projectId: { type: String, required: true },
  action: { type: String, required: true, enum: ['FREEZE', 'UNFREEZE', 'CLEAR_EVIDENCE', 'CLOSE_PROJECT', 'SLASH_AUDITOR'] },
  penalty: { type: new Schema({ fieldReportId: { type: String, required: true }, auditorUserId: { type: String, required: true }, staker: { type: String, required: true }, amount: { type: String, required: true }, reasonCode: { type: String, required: true } }, { _id: false, strict: 'throw' }), default: null },
  reason: { type: String, required: true, maxlength: 2000 }, evidenceCids: { type: [String], required: true },
  reasonHash: { type: String, required: true }, subjectId: { type: String, required: true },
  sequence: { type: String, default: null }, lockId: { type: String, default: null },
  chainId: { type: Number, required: true }, executorAddress: { type: String, required: true },
  createdBy: { type: String, required: true }, createdAt: { type: Date, required: true }, confirmedTransactionHash: { type: String, default: null }
}, { collection: 'executor_project_decisions', strict: 'throw' });
decisionSchema.index({ projectId: 1, createdAt: -1, decisionId: 1 });
const signatureSchema = new Schema<ExecutorProjectSignature>({
  signingRequestId: { type: String, required: true, unique: true }, decisionId: { type: String, required: true },
  userId: { type: String, required: true }, signer: { type: String, required: true }, seat: { type: Number, required: true },
  kind: { type: Number, required: true }, committeeEpoch: { type: String, required: true },
  nonce: { type: String, required: true }, deadline: { type: String, required: true }, expiresAt: { type: Date, required: true }, signature: { type: String, default: null }
}, { collection: 'executor_project_signatures', strict: 'throw' });
signatureSchema.index({ decisionId: 1, signer: 1 }, { unique: true });
signatureSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 86400 });
const DecisionModel = mongoose.models?.ExecutorProjectDecision || mongoose.model<ExecutorProjectDecision>('ExecutorProjectDecision', decisionSchema);
const SignatureModel = mongoose.models?.ExecutorProjectSignature || mongoose.model<ExecutorProjectSignature>('ExecutorProjectSignature', signatureSchema);

/** Tạo đề xuất bất biến về nội dung, mỗi chữ ký sẽ gắn với cùng subject và reasonHash. */
export async function createExecutorProjectDecision(record: ExecutorProjectDecision, session?: ClientSession): Promise<ExecutorProjectDecision> {
  const [created] = await DecisionModel.create([record], session ? { session } : {});
  return created.toObject() as ExecutorProjectDecision;
}

/** Đọc hồ sơ quyết định theo UUID sau khi controller xác thực đầu vào. */
export async function findExecutorProjectDecision(decisionId: string): Promise<ExecutorProjectDecision | null> {
  return DecisionModel.findOne({ decisionId }, { _id: 0, __v: 0 }).lean<ExecutorProjectDecision>().exec();
}

/** Phân trang lịch sử dự án để portal không đọc toàn bộ quyết định một lần. */
export async function listExecutorProjectDecisions(projectId: string, page: number): Promise<{ items: ExecutorProjectDecision[]; hasMore: boolean }> {
  const items = await DecisionModel.find({ projectId }, { _id: 0, __v: 0 }).sort({ createdAt: -1, decisionId: 1 }).skip((page - 1) * 25).limit(26).lean<ExecutorProjectDecision[]>().exec();
  return { items: items.slice(0, 25), hasMore: items.length > 25 };
}

/** Thay challenge của đúng ví; cấp lại nonce sẽ vô hiệu hóa challenge trước đó. */
export async function saveExecutorProjectSignature(record: ExecutorProjectSignature): Promise<void> {
  await SignatureModel.updateOne({ decisionId: record.decisionId, signer: record.signer }, { $set: record }, { upsert: true }).exec();
}

/** Đọc challenge do server phát, không nhận typed data tùy ý từ FE. */
export async function findExecutorProjectSignature(signingRequestId: string): Promise<ExecutorProjectSignature | null> {
  return SignatureModel.findOne({ signingRequestId }).lean<ExecutorProjectSignature>().exec();
}

/** CAS tiêu thụ challenge còn hạn; hai tab không thể ghi đè chữ ký đã nộp. */
export async function consumeExecutorProjectSignature(signingRequestId: string, signature: string): Promise<boolean> {
  return (await SignatureModel.updateOne({ signingRequestId, signature: null, expiresAt: { $gt: new Date() } }, { $set: { signature } }).exec()).modifiedCount === 1;
}

/** Lọc roster/epoch ngay tại DB để chữ ký của các ghế cũ không chiếm giới hạn của năm ghế hiện tại. */
export async function findExecutorProjectSignatures(decisionId: string, current?: { signers: string[]; committeeEpoch: string; kind: number }): Promise<ExecutorProjectSignature[]> {
  return SignatureModel.find({ decisionId, signature: { $ne: null }, expiresAt: { $gt: new Date() },
    ...(current ? { signer: { $in: current.signers }, committeeEpoch: current.committeeEpoch, kind: current.kind } : {})
  }).limit(current ? 5 : 50).lean<ExecutorProjectSignature[]>().exec();
}

/** Chỉ lưu hash sau khi service xác minh event đủ xác nhận; retry cùng hash vẫn an toàn. */
export async function confirmExecutorProjectDecision(decisionId: string, transactionHash: string): Promise<void> {
  const result = await DecisionModel.updateOne({ decisionId, confirmedTransactionHash: { $in: [null, transactionHash] } }, { $set: { confirmedTransactionHash: transactionHash } }).exec();
  if (result.matchedCount !== 1) throw new Error('Quyết định đã gắn với giao dịch xác nhận khác.');
}
