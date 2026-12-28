import mongoose, { Schema } from 'mongoose';

export interface EmergencyGdacsSignature {
  signingRequestId: string; emergencyRequestId: string; userId: string; signer: string;
  signerRole: 'CHAIR' | 'MEMBER'; chainId: number; vaultAddress: string;
  projectId: string; amount: string; vendorRef: string; evidenceHash: string;
  committeeEpoch: string; nonce: string; deadline: string; expiresAt: Date; signature: string | null;
}
const schema = new Schema<EmergencyGdacsSignature>({
  signingRequestId: { type: String, required: true, unique: true }, emergencyRequestId: { type: String, required: true },
  userId: { type: String, required: true }, signer: { type: String, required: true }, signerRole: { type: String, enum: ['CHAIR', 'MEMBER'], required: true },
  chainId: { type: Number, required: true }, vaultAddress: { type: String, required: true }, projectId: { type: String, required: true },
  amount: { type: String, required: true }, vendorRef: { type: String, required: true }, evidenceHash: { type: String, required: true },
  committeeEpoch: { type: String, required: true }, nonce: { type: String, required: true }, deadline: { type: String, required: true },
  expiresAt: { type: Date, required: true }, signature: { type: String, default: null }
}, { timestamps: true, strict: 'throw' });
schema.index({ emergencyRequestId: 1, signer: 1 }, { unique: true });
schema.index({ emergencyRequestId: 1, committeeEpoch: 1 });
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 86400 });
const Model = mongoose.models?.EmergencyGdacsSignature || mongoose.model<EmergencyGdacsSignature>('EmergencyGdacsSignature', schema);

/** Mỗi ví chỉ giữ một challenge ngoại lệ hiện hành, tách hoàn toàn chữ ký chi và hủy. */
export async function saveEmergencyGdacsSignature(record: EmergencyGdacsSignature): Promise<void> {
  await Model.findOneAndUpdate({ emergencyRequestId: record.emergencyRequestId, signer: record.signer }, { $set: record }, { upsert: true, runValidators: true }).exec();
}

/** Đọc challenge server cấp theo mã opaque để kiểm ownership trước consume. */
export async function findEmergencyGdacsSignature(signingRequestId: string): Promise<EmergencyGdacsSignature | null> {
  return Model.findOne({ signingRequestId }).lean<EmergencyGdacsSignature>().exec();
}

/** Chỉ consume một lần khi challenge còn hạn sau khi xác minh chữ ký. */
export async function consumeEmergencyGdacsSignature(signingRequestId: string, signature: string): Promise<boolean> {
  const result = await Model.updateOne({ signingRequestId, signature: null, expiresAt: { $gt: new Date() } }, { $set: { signature } }).exec();
  return result.modifiedCount === 1;
}

/** Lọc epoch trước limit để tối đa năm phiếu hiện tại không bị phiếu lịch sử che mất. */
export async function listEmergencyGdacsSignatures(emergencyRequestId: string, committeeEpoch: string): Promise<EmergencyGdacsSignature[]> {
  return Model.find({ emergencyRequestId, committeeEpoch, signature: { $ne: null }, expiresAt: { $gt: new Date() } }).limit(5).lean<EmergencyGdacsSignature[]>().exec();
}
