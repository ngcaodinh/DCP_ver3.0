import mongoose, { Schema } from 'mongoose';
import type { AssuranceConflict, AssuranceLevel } from '../constants/evidenceAssurancePolicy';
import type { ConstraintBundle, PositioningSource } from '../constants/evidenceCapturePolicy';
import type { EvidencePhotoModule } from './evidencePhotoRegistryModel';
import { evidenceConstraintSchema } from './evidenceCaptureMetadataSchema';

export interface EvidenceAssuranceTelemetryRecord {
  photoContentSha256: string;
  projectId: string | null;
  module: EvidencePhotoModule;
  positioningSource: PositioningSource;
  accuracyMeters: number | null;
  fieldSessionId: string | null;
  isLowAccuracyOverride: boolean;
  constraintBundle: ConstraintBundle;
  geofenceSnapshot: Record<string, unknown> | null;
  assuranceLevel: AssuranceLevel | null;
  assuranceConflict: AssuranceConflict | null;
  uncertaintyRadiusMeters: number;
  createdAt: Date;
}

/** Lưu đầu vào chấm mức trong shadow mode để hiệu chuẩn từ chuyến thực địa thật mà không thêm luồng người dùng. */
const evidenceAssuranceTelemetrySchema = new Schema<EvidenceAssuranceTelemetryRecord>({
  photoContentSha256: { type: String, required: true, unique: true },
  projectId: { type: String, default: null, index: true },
  module: { type: String, required: true, enum: ['PROJECT_CHALLENGE', 'AUDITOR_FIELD_REPORT', 'LISTING_VERIFICATION', 'DISBURSEMENT', 'DISBURSEMENT_FIELD_VERIFICATION', 'CERF_POST_AUDIT'] },
  positioningSource: { type: String, required: true, enum: ['GNSS', 'FUSED_UNKNOWN', 'NETWORK_INFERRED', 'NONE'] },
  accuracyMeters: { type: Number, default: null, min: 0 },
  fieldSessionId: { type: String, default: null, index: true },
  isLowAccuracyOverride: { type: Boolean, required: true },
  constraintBundle: { type: [evidenceConstraintSchema], required: true },
  geofenceSnapshot: { type: Schema.Types.Mixed, default: null },
  assuranceLevel: { type: String, enum: ['L0', 'L1', 'L2', 'L3', 'L4'], default: null },
  assuranceConflict: { type: String, enum: ['CONSTRAINT_CONFLICT'], default: null },
  uncertaintyRadiusMeters: { type: Number, required: true, min: 0 },
  createdAt: { type: Date, required: true, default: Date.now }
}, { collection: 'evidence_assurance_telemetry', strict: 'throw' });

evidenceAssuranceTelemetrySchema.index({ projectId: 1, positioningSource: 1, createdAt: -1 });
evidenceAssuranceTelemetrySchema.index({ fieldSessionId: 1, createdAt: -1 });

export const EvidenceAssuranceTelemetryMongoModel = mongoose.models?.EvidenceAssuranceTelemetry
  || mongoose.model<EvidenceAssuranceTelemetryRecord>('EvidenceAssuranceTelemetry', evidenceAssuranceTelemetrySchema);

/** Ghi idempotent một mẫu telemetry theo hash ảnh để retry upload không làm sai phân bố hiệu chuẩn. */
export async function upsertEvidenceAssuranceTelemetry(record: EvidenceAssuranceTelemetryRecord): Promise<void> {
  await EvidenceAssuranceTelemetryMongoModel.updateOne(
    { photoContentSha256: record.photoContentSha256 },
    { $setOnInsert: record },
    { upsert: true }
  ).exec();
}
