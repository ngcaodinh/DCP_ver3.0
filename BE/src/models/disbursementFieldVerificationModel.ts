import crypto from 'crypto';
import mongoose, { type ClientSession, Schema } from 'mongoose';
import type { ConstraintBundle, EvidenceSensorWindowFix, PositioningSource } from '../constants/evidenceCapturePolicy';
import type { AssuranceConflict, AssuranceLevel } from '../constants/evidenceAssurancePolicy';
import { evidenceConstraintSchema, evidenceSensorWindowFixSchema } from './evidenceCaptureMetadataSchema';

export interface DisbursementFieldVerificationPhoto {
  cid: string;
  contentSha256: string;
  fileName: string;
  mimeType: 'image/jpeg';
  gps: { latitude: number; longitude: number } | null;
  accuracyMeters: number | null;
  positioningSource?: PositioningSource;
  fieldSessionId?: string | null;
  fieldSessionReservationId?: string | null;
  qrAnchorWindowId?: string | null;
  constraintBundle?: ConstraintBundle;
  sensorWindow?: EvidenceSensorWindowFix[];
  assuranceLevel?: AssuranceLevel | null;
  assuranceConflict?: AssuranceConflict | null;
  uncertaintyRadiusMeters?: number | null;
  geolocationTimestampDeltaMs?: number | null;
  isClockSkewDegraded?: boolean;
  isGeolocationTimestampDegraded?: boolean;
  isLowAccuracyOverride: boolean;
  overrideUnlockedAfterMs: number | null;
  lowAccuracyReason: string | null;
  capturedAt: Date;
  capturedAtClient: Date;
  geolocationTimestamp: string;
  clockSkewSeconds: number;
}

const gpsSchema = new Schema({ latitude: { type: Number, required: true, min: -90, max: 90 }, longitude: { type: Number, required: true, min: -180, max: 180 } }, { _id: false });
const photoSchema = new Schema<DisbursementFieldVerificationPhoto>({
  cid: { type: String, required: true }, contentSha256: { type: String, required: true }, fileName: { type: String, required: true }, mimeType: { type: String, enum: ['image/jpeg'], required: true },
  gps: { type: gpsSchema, default: null }, accuracyMeters: { type: Number, default: null, min: 0 }, positioningSource: { type: String, enum: ['GNSS', 'FUSED_UNKNOWN', 'NETWORK_INFERRED', 'NONE'], default: 'FUSED_UNKNOWN' },
  fieldSessionId: { type: String, default: null }, fieldSessionReservationId: { type: String, default: null }, qrAnchorWindowId: { type: String, default: null }, constraintBundle: { type: [evidenceConstraintSchema], default: [] }, sensorWindow: { type: [evidenceSensorWindowFixSchema], default: [] },
  assuranceLevel: { type: String, enum: ['L0', 'L1', 'L2', 'L3', 'L4'], default: null }, assuranceConflict: { type: String, enum: ['CONSTRAINT_CONFLICT'], default: null }, uncertaintyRadiusMeters: { type: Number, default: null, min: 0 }, geolocationTimestampDeltaMs: { type: Number, default: null, min: 0 }, isClockSkewDegraded: { type: Boolean, default: false }, isGeolocationTimestampDegraded: { type: Boolean, default: false },
  isLowAccuracyOverride: { type: Boolean, required: true },
  overrideUnlockedAfterMs: { type: Number, default: null }, lowAccuracyReason: { type: String, default: null }, capturedAt: { type: Date, required: true },
  capturedAtClient: { type: Date, required: true }, geolocationTimestamp: { type: String, required: true }, clockSkewSeconds: { type: Number, required: true }
}, { _id: false, strict: 'throw' });

export interface DisbursementFieldVerificationRecord {
  verificationId: string;
  projectId: string;
  batchIndex: number;
  auditorUserId: string;
  note: string;
  vatInvoiceCid?: string | null;
  supplyContractCid?: string | null;
  photos: DisbursementFieldVerificationPhoto[];
  consumedByDisbursementRequestId: string | null;
  submittedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const verificationSchema = new Schema<DisbursementFieldVerificationRecord>({
  verificationId: { type: String, required: true, unique: true },
  projectId: { type: String, required: true },
  batchIndex: { type: Number, required: true, min: 2, validate: Number.isSafeInteger },
  auditorUserId: { type: String, required: true },
  note: { type: String, required: true, maxlength: 2000 },
  vatInvoiceCid: { type: String, default: null, maxlength: 256 },
  supplyContractCid: { type: String, default: null, maxlength: 256 },
  photos: { type: [photoSchema], required: true, validate: (photos: DisbursementFieldVerificationPhoto[]) => photos.length >= 1 && photos.length <= 5 },
  consumedByDisbursementRequestId: { type: String, default: null },
  submittedAt: { type: Date, required: true }
}, { collection: 'disbursement_field_verifications', timestamps: true, strict: 'throw' });
verificationSchema.index({ projectId: 1, batchIndex: 1 }, { unique: true });
verificationSchema.index({ projectId: 1, consumedByDisbursementRequestId: 1 });
verificationSchema.index({ 'photos.fieldSessionReservationId': 1 }, { sparse: true });

export const DisbursementFieldVerificationMongoModel = mongoose.models?.DisbursementFieldVerification
  || mongoose.model<DisbursementFieldVerificationRecord>('DisbursementFieldVerification', verificationSchema);

/** Tạo biên bản theo đợt; unique index ngăn hai auditor nộp cùng lúc. */
export async function createDisbursementFieldVerification(
  payload: Omit<DisbursementFieldVerificationRecord, 'verificationId' | 'createdAt' | 'updatedAt' | 'consumedByDisbursementRequestId'>,
  session?: ClientSession
): Promise<DisbursementFieldVerificationRecord> {
  const records = await DisbursementFieldVerificationMongoModel.create([
    { ...payload, verificationId: crypto.randomUUID(), consumedByDisbursementRequestId: null }
  ], session ? { session } : undefined);
  return records[0].toObject() as DisbursementFieldVerificationRecord;
}

/** Đọc đúng biên bản của đợt, không thay thế bằng biên bản tổng quan dự án. */
export async function findDisbursementFieldVerification(projectId: string, batchIndex: number): Promise<DisbursementFieldVerificationRecord | null> {
  return DisbursementFieldVerificationMongoModel.findOne({ projectId, batchIndex }).lean<DisbursementFieldVerificationRecord>().exec();
}

/** Đọc theo danh sách request đã phân trang; không lấy biên bản của đợt khác để chấm GPS. */
export async function findDisbursementFieldVerificationsByIds(verificationIds: string[]): Promise<DisbursementFieldVerificationRecord[]> {
  if (!verificationIds.length) return [];
  return DisbursementFieldVerificationMongoModel.find({ verificationId: { $in: [...new Set(verificationIds)] } })
    .lean<DisbursementFieldVerificationRecord[]>().exec();
}

/** Chiếm biên bản bằng intent trước khi broadcast; CAS chỉ cho một bên thắng. */
export async function claimDisbursementFieldVerification(verificationId: string, intentId: string, session?: ClientSession): Promise<boolean> {
  const result = await DisbursementFieldVerificationMongoModel.updateOne(
    { verificationId, consumedByDisbursementRequestId: null },
    { $set: { consumedByDisbursementRequestId: `INTENT:${intentId}` } }, session ? { session } : undefined
  ).exec();
  return result.modifiedCount === 1;
}

/** Chuyển chủ sở hữu từ intent sang request sau receipt, cùng transaction materialize. */
export async function bindDisbursementFieldVerification(verificationId: string, intentId: string, requestId: string, session?: ClientSession): Promise<boolean> {
  const result = await DisbursementFieldVerificationMongoModel.updateOne(
    { verificationId, consumedByDisbursementRequestId: { $in: [`INTENT:${intentId}`, requestId] } },
    { $set: { consumedByDisbursementRequestId: requestId } }, session ? { session } : undefined
  ).exec();
  return result.matchedCount === 1;
}
