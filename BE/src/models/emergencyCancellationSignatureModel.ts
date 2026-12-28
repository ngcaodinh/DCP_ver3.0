import mongoose, { Schema } from 'mongoose';
import type { EmergencySignatureRecord } from './emergencySignatureModel';

export interface EmergencyCancellationSignatureRecord extends EmergencySignatureRecord { reasonHash: string; recoveryCommitteeEpoch?: string; }

// Collection riêng giữ nguyên unique index approval và ngăn chữ ký hai nghiệp vụ dùng thay nhau.
const schema = new Schema<EmergencyCancellationSignatureRecord>({
  signingRequestId: { type: String, required: true, unique: true },
  emergencyRequestId: { type: String, required: true }, userId: { type: String, required: true },
  signer: { type: String, required: true }, signerRole: { type: String, enum: ['CHAIR', 'MEMBER', 'REGULATORY'], required: true },
  chainId: { type: Number, required: true }, vaultAddress: { type: String, required: true },
  requestId: { type: String, required: true }, projectId: { type: String, required: true }, amount: { type: String, required: true },
  vendorRef: { type: String, required: true }, drawnMember: { type: String, required: true }, committeeEpoch: { type: String, required: true },
  reasonHash: { type: String, required: true }, nonce: { type: String, required: true }, deadline: { type: String, required: true },
  expiresAt: { type: Date, required: true }, signature: { type: String, default: null }
}, { timestamps: true, strict: 'throw' });
schema.index({ emergencyRequestId: 1, signer: 1 }, { unique: true });
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 86400 });
const CancellationSignatureModel = mongoose.models?.EmergencyCancellationSignature
  || mongoose.model<EmergencyCancellationSignatureRecord>('EmergencyCancellationSignature', schema);
const recoverySchema = schema.clone();
recoverySchema.add({ recoveryCommitteeEpoch: { type: String, required: true } });
recoverySchema.index({ emergencyRequestId: 1, recoveryCommitteeEpoch: 1, signerRole: 1 });
const RecoverySignatureModel = mongoose.models?.EmergencyRecoverySignature
  || mongoose.model<EmergencyCancellationSignatureRecord>('EmergencyRecoverySignature', recoverySchema);

/** Cấp lại nonce chỉ thay challenge hủy, không chạm chữ ký phê duyệt chi. */
export async function saveEmergencyCancellationSignature(record: EmergencyCancellationSignatureRecord, recovery = false): Promise<void> {
  const model = recovery ? RecoverySignatureModel : CancellationSignatureModel;
  await model.findOneAndUpdate({ emergencyRequestId: record.emergencyRequestId, signer: record.signer }, { $set: record }, { upsert: true, runValidators: true }).exec();
}

/** Đọc challenge hủy do server cấp để xác minh chủ sở hữu và tuple. */
export async function findEmergencyCancellationSignature(signingRequestId: string, recovery = false): Promise<EmergencyCancellationSignatureRecord | null> {
  return (recovery ? RecoverySignatureModel : CancellationSignatureModel).findOne({ signingRequestId }).lean<EmergencyCancellationSignatureRecord>().exec();
}

/** Tiêu thụ chữ ký hủy một lần, kiểm hạn tại thời điểm ghi sau RPC. */
export async function consumeEmergencyCancellationSignature(signingRequestId: string, signature: string, recovery = false): Promise<boolean> {
  const result = await (recovery ? RecoverySignatureModel : CancellationSignatureModel).updateOne({ signingRequestId, signature: null, expiresAt: { $gt: new Date() } }, { $set: { signature } }).exec();
  return result.modifiedCount === 1;
}

/** Lọc epoch trước limit để phiếu nhiệm kỳ cũ không che mất năm ghế hiện tại; không trả ra danh sách công khai. */
export async function findEmergencyCancellationSignatures(emergencyRequestId: string, recovery = false, recoveryCommitteeEpoch?: string): Promise<EmergencyCancellationSignatureRecord[]> {
  return (recovery ? RecoverySignatureModel : CancellationSignatureModel).find({ emergencyRequestId, signature: { $ne: null }, expiresAt: { $gt: new Date() },
    ...(recovery && recoveryCommitteeEpoch !== undefined ? { recoveryCommitteeEpoch } : {})
  }).sort({ signerRole: 1 }).limit(50).lean<EmergencyCancellationSignatureRecord[]>().exec();
}
