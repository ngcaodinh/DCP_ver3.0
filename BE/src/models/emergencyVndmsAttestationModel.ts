import { randomUUID } from 'node:crypto';
import mongoose, { Schema } from 'mongoose';

/** Bằng chứng VNDMS được Regulatory xác nhận độc lập trước khi tổ chức có thể tạo hồ sơ CERF. */
export interface EmergencyVndmsAttestationRecord {
  attestationId: string;
  projectId: string;
  publicationUrl: string;
  evidenceCid: string;
  attachedBy: string;
  attachedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const emergencyVndmsAttestationSchema = new Schema<EmergencyVndmsAttestationRecord>({
  attestationId: { type: String, required: true, unique: true },
  projectId: { type: String, required: true, trim: true, index: true },
  publicationUrl: { type: String, required: true, trim: true },
  evidenceCid: { type: String, required: true, trim: true },
  attachedBy: { type: String, required: true, trim: true, index: true },
  attachedAt: { type: Date, required: true }
}, { timestamps: true });

emergencyVndmsAttestationSchema.index({ projectId: 1, publicationUrl: 1, evidenceCid: 1 }, { unique: true });

const EmergencyVndmsAttestationMongoModel = mongoose.models?.EmergencyVndmsAttestation
  || mongoose.model<EmergencyVndmsAttestationRecord>(
    'EmergencyVndmsAttestation',
    emergencyVndmsAttestationSchema,
    'emergency_vndms_attestations'
  );

/** Lưu chứng thực bất biến; retry cùng actor/nội dung trả mã cũ, không đổi người hoặc thời điểm chứng thực. */
export async function createEmergencyVndmsAttestation(payload: {
  projectId: string;
  publicationUrl: string;
  evidenceCid: string;
  attachedBy: string;
  attachedAt: Date;
}): Promise<EmergencyVndmsAttestationRecord> {
  try {
    const created = await EmergencyVndmsAttestationMongoModel.create({ attestationId: randomUUID(), ...payload });
    return created.toObject() as EmergencyVndmsAttestationRecord;
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 11000) {
      // Unique index bảo vệ cả hai request cạnh tranh; chỉ chủ chứng thực ban đầu được phục hồi kết quả.
      const existing = await EmergencyVndmsAttestationMongoModel.findOne({ projectId: payload.projectId,
        publicationUrl: payload.publicationUrl, evidenceCid: payload.evidenceCid, attachedBy: payload.attachedBy
      }).lean<EmergencyVndmsAttestationRecord>().exec();
      if (existing) return existing;
    }
    throw error;
  }
}

/** Đọc attestation immutable theo mã opaque để CERF chỉ dùng bằng chứng đã được xác thực server-side. */
export async function findEmergencyVndmsAttestationById(attestationId: string): Promise<EmergencyVndmsAttestationRecord | null> {
  return EmergencyVndmsAttestationMongoModel.findOne({ attestationId })
    .lean<EmergencyVndmsAttestationRecord>()
    .exec();
}
