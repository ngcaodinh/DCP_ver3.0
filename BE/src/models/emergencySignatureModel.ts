import mongoose, { Schema } from 'mongoose';

export interface EmergencySignatureRecord {
  signingRequestId: string; emergencyRequestId: string; userId: string; signer: string;
  signerRole: 'CHAIR' | 'MEMBER' | 'REGULATORY'; chainId: number; vaultAddress: string;
  requestId: string; projectId: string; amount: string; vendorRef: string; drawnMember: string;
  committeeEpoch: string; nonce: string; deadline: string; expiresAt: Date; signature: string | null;
}
const signatureSchema = new Schema<EmergencySignatureRecord>({
  signingRequestId: { type: String, required: true, unique: true },
  emergencyRequestId: { type: String, required: true }, userId: { type: String, required: true },
  signer: { type: String, required: true }, signerRole: { type: String, enum: ['CHAIR', 'MEMBER', 'REGULATORY'], required: true },
  chainId: { type: Number, required: true }, vaultAddress: { type: String, required: true },
  requestId: { type: String, required: true }, projectId: { type: String, required: true }, amount: { type: String, required: true },
  vendorRef: { type: String, required: true }, drawnMember: { type: String, required: true }, committeeEpoch: { type: String, required: true },
  nonce: { type: String, required: true }, deadline: { type: String, required: true },
  expiresAt: { type: Date, required: true }, signature: { type: String, default: null }
}, { timestamps: true, strict: 'throw' });
signatureSchema.index({ emergencyRequestId: 1, signer: 1 }, { unique: true });
signatureSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 86400 });
const SignatureModel = mongoose.models?.EmergencySignature || mongoose.model<EmergencySignatureRecord>('EmergencySignature', signatureSchema);

/** Mỗi ví chỉ có một payload hiện hành; chuẩn bị lại thay nonce và vô hiệu hóa payload cũ. */
export async function saveEmergencySigningRequest(record: EmergencySignatureRecord): Promise<void> {
  await SignatureModel.findOneAndUpdate({ emergencyRequestId: record.emergencyRequestId, signer: record.signer }, { $set: record }, { upsert: true }).exec();
}

/** Đọc payload server đã cấp, tuyệt đối không nhận domain/value từ trình duyệt. */
export async function findEmergencySigningRequest(signingRequestId: string): Promise<EmergencySignatureRecord | null> {
  return SignatureModel.findOne({ signingRequestId }).lean<EmergencySignatureRecord>().exec();
}

/** Tiêu thụ challenge và lưu chữ ký nguyên tử để retry hoặc hai tab không tạo hai phiếu. */
export async function consumeEmergencySignature(signingRequestId: string, signature: string): Promise<boolean> {
  const result = await SignatureModel.updateOne({ signingRequestId, signature: null, expiresAt: { $gt: new Date() } }, { $set: { signature } }).exec();
  return result.modifiedCount === 1;
}

/** Chỉ đọc chữ ký còn hạn của hồ sơ cần relay; ba vai được service xác minh lại từ chain. */
export async function findEmergencySignatures(emergencyRequestId: string): Promise<EmergencySignatureRecord[]> {
  return SignatureModel.find({ emergencyRequestId, signature: { $ne: null }, expiresAt: { $gt: new Date() } }).limit(50).lean<EmergencySignatureRecord[]>().exec();
}
