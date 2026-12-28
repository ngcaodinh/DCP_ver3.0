import crypto from 'crypto';
import mongoose, { Schema, type ClientSession } from 'mongoose';
import type { PositioningSource } from '../constants/evidenceCapturePolicy';

export type FieldSessionStatus = 'ACTIVE' | 'CLOSED' | 'EXPIRED';

export interface FieldTrackPoint {
  lat: number;
  lng: number;
  accuracyMeters: number;
  positioningSource: PositioningSource;
  recordedAt: Date;
}

export interface FieldSessionPhotoReservation {
  reservationId: string;
  photoCount: number;
  status: 'HELD' | 'COMMITTED' | 'RELEASE_PENDING' | 'RELEASED';
  reservedAt?: Date;
}

export interface FieldSessionRecord {
  fieldSessionId: string;
  auditorUserId: string;
  projectId: string;
  startedAt: Date;
  endedAt: Date | null;
  trackPoints: FieldTrackPoint[];
  trackRevision: number;
  status: FieldSessionStatus;
  sessionKeyId: string;
  sessionKeyExpiresAt: Date;
  maxPhotoCount: number;
  submittedPhotoCount: number;
  photoReservations: FieldSessionPhotoReservation[];
  clockOffsetAtSessionStartMs: number;
  createdAt: Date;
  updatedAt: Date;
}

const trackPointSchema = new Schema<FieldTrackPoint>({
  lat: { type: Number, required: true, min: -90, max: 90 },
  lng: { type: Number, required: true, min: -180, max: 180 },
  accuracyMeters: { type: Number, required: true, min: 0 },
  positioningSource: { type: String, enum: ['GNSS', 'FUSED_UNKNOWN', 'NETWORK_INFERRED', 'NONE'], required: true },
  recordedAt: { type: Date, required: true }
}, { _id: false, strict: 'throw' });

const photoReservationSchema = new Schema<FieldSessionPhotoReservation>({
  reservationId: { type: String, required: true },
  photoCount: { type: Number, required: true, min: 1 },
  status: { type: String, enum: ['HELD', 'COMMITTED', 'RELEASE_PENDING', 'RELEASED'], required: true },
  reservedAt: { type: Date }
}, { _id: false, strict: 'throw' });

const fieldSessionSchema = new Schema<FieldSessionRecord>({
  fieldSessionId: { type: String, required: true, unique: true },
  auditorUserId: { type: String, required: true, index: true },
  projectId: { type: String, required: true, index: true },
  startedAt: { type: Date, required: true },
  endedAt: { type: Date, default: null },
  trackPoints: { type: [trackPointSchema], default: [] },
  trackRevision: { type: Number, required: true, min: 0, default: 0 },
  status: { type: String, enum: ['ACTIVE', 'CLOSED', 'EXPIRED'], required: true, index: true },
  sessionKeyId: { type: String, required: true, unique: true },
  sessionKeyExpiresAt: { type: Date, required: true },
  maxPhotoCount: { type: Number, required: true, min: 1 },
  submittedPhotoCount: { type: Number, required: true, min: 0, default: 0 },
  photoReservations: { type: [photoReservationSchema], default: [] },
  clockOffsetAtSessionStartMs: { type: Number, required: true },
  createdAt: { type: Date, required: true },
  updatedAt: { type: Date, required: true }
}, { collection: 'field_sessions', strict: 'throw' });

fieldSessionSchema.index({ auditorUserId: 1, projectId: 1, startedAt: -1 });
fieldSessionSchema.index({ status: 1, sessionKeyExpiresAt: 1 });
fieldSessionSchema.index({ 'photoReservations.status': 1, 'photoReservations.reservedAt': 1 });

export const FieldSessionMongoModel = mongoose.models?.FieldSession
  || mongoose.model<FieldSessionRecord>('FieldSession', fieldSessionSchema);

/** Tạo phiên thực địa với định danh độc lập Mongo để ảnh có thể tham chiếu bền vững khi offline. */
export async function createFieldSession(payload: Omit<FieldSessionRecord, 'fieldSessionId' | 'createdAt' | 'updatedAt'>): Promise<FieldSessionRecord> {
  const now = new Date();
  const created = await FieldSessionMongoModel.create({
    ...payload,
    fieldSessionId: crypto.randomUUID(),
    createdAt: now,
    updatedAt: now
  });
  return created.toObject() as FieldSessionRecord;
}

/** Đọc một phiên theo định danh ứng dụng thay vì Mongo ObjectId. */
export async function findFieldSessionById(fieldSessionId: string): Promise<FieldSessionRecord | null> {
  return FieldSessionMongoModel.findOne({ fieldSessionId }).lean<FieldSessionRecord>().exec();
}

/** Ghi phiên đã chuẩn hóa để batch track không vượt trần document Mongo. */
export async function replaceFieldSessionTrackPoints(
  fieldSessionId: string,
  auditorUserId: string,
  trackPoints: FieldTrackPoint[],
  expectedTrackRevision: number
): Promise<FieldSessionRecord | null> {
  const updated = await FieldSessionMongoModel.findOneAndUpdate(
    {
      fieldSessionId,
      auditorUserId,
      status: 'ACTIVE',
      $or: expectedTrackRevision === 0
        ? [{ trackRevision: 0 }, { trackRevision: { $exists: false } }]
        : [{ trackRevision: expectedTrackRevision }]
    },
    { $set: { trackPoints, updatedAt: new Date() }, $inc: { trackRevision: 1 } },
    { returnDocument: 'after' }
  ).lean<FieldSessionRecord>().exec();
  return updated;
}

/** Đóng phiên theo đúng chủ sở hữu để track cũ không tiếp tục bị append sau khi đã nộp. */
export async function closeFieldSessionRecord(fieldSessionId: string, auditorUserId: string): Promise<FieldSessionRecord | null> {
  return FieldSessionMongoModel.findOneAndUpdate(
    { fieldSessionId, auditorUserId, status: 'ACTIVE' },
    { $set: { status: 'CLOSED', endedAt: new Date(), updatedAt: new Date() } },
    { returnDocument: 'after' }
  ).lean<FieldSessionRecord>().exec();
}

/** Dành trước số ảnh của phiên bằng cập nhật nguyên tử để các lượt gửi lại không vượt quota đã cấp. */
export async function reserveFieldSessionPhotoSlots(
  fieldSessionId: string,
  auditorUserId: string,
  photoCount: number,
  reservationId?: string
): Promise<FieldSessionRecord | null> {
  return FieldSessionMongoModel.findOneAndUpdate(
    {
      fieldSessionId,
      auditorUserId,
      status: { $in: ['ACTIVE', 'CLOSED'] },
      sessionKeyExpiresAt: { $gte: new Date() },
      ...(reservationId ? { 'photoReservations.reservationId': { $ne: reservationId } } : {}),
      $expr: { $lte: [{ $add: ['$submittedPhotoCount', photoCount] }, '$maxPhotoCount'] }
    },
    {
      $inc: { submittedPhotoCount: photoCount },
      $set: { updatedAt: new Date() },
      ...(reservationId ? { $push: { photoReservations: { reservationId, photoCount, status: 'HELD', reservedAt: new Date() } } } : {})
    },
    { returnDocument: 'after' }
  ).lean<FieldSessionRecord>().exec();
}

/** Hoàn quota khi upload hoặc transaction nghiệp vụ thất bại sau khi đã dành chỗ cho phiên. */
export async function releaseFieldSessionPhotoSlots(fieldSessionId: string, auditorUserId: string, photoCount: number, reservationId?: string): Promise<void> {
  await FieldSessionMongoModel.updateOne(
    reservationId
      ? { fieldSessionId, auditorUserId, photoReservations: { $elemMatch: { reservationId, photoCount, status: 'RELEASE_PENDING' } } }
      : { fieldSessionId, auditorUserId },
    reservationId
      ? { $inc: { submittedPhotoCount: -photoCount }, $set: { 'photoReservations.$.status': 'RELEASED', updatedAt: new Date() } }
      : [{ $set: { submittedPhotoCount: { $max: [0, { $subtract: ['$submittedPhotoCount', photoCount] }] }, updatedAt: new Date() } }]
  ).exec();
}

/** Khóa quota trong cùng transaction lưu chứng cứ; worker đã hoàn quota thì request buộc rollback. */
export async function commitFieldSessionPhotoReservation(fieldSessionId: string, auditorUserId: string, reservationId: string, photoCount: number, session?: ClientSession): Promise<boolean> {
  const result = await FieldSessionMongoModel.updateOne({ fieldSessionId, auditorUserId,
    photoReservations: { $elemMatch: { reservationId, photoCount, status: { $in: ['HELD', 'COMMITTED'] } } }
  }, { $set: { 'photoReservations.$.status': 'COMMITTED', updatedAt: new Date() } }, { session }).exec();
  return result.matchedCount === 1;
}

/** Đánh dấu bù trừ trước khi đổi quota để lỗi tạm thời còn một ý định bền vững cho worker khôi phục. */
export async function markFieldSessionPhotoReservationForRelease(fieldSessionId: string, auditorUserId: string, photoCount: number, reservationId?: string): Promise<void> {
  if (!reservationId) return;
  await FieldSessionMongoModel.updateOne(
    { fieldSessionId, auditorUserId, photoReservations: { $elemMatch: { reservationId, photoCount, status: 'HELD' } } },
    { $set: { 'photoReservations.$.status': 'RELEASE_PENDING', updatedAt: new Date() } }
  ).exec();
}

/** Lấy reservation còn HELD hoặc đã có ý định hoàn để worker đối chiếu evidence nghiệp vụ trước khi hoàn quota. */
export async function findRecoverableFieldSessionPhotoReservations(limit: number, heldBefore: Date): Promise<Array<Pick<FieldSessionRecord, 'fieldSessionId' | 'auditorUserId' | 'photoReservations'>>> {
  return FieldSessionMongoModel.find(
    { photoReservations: { $elemMatch: { $or: [
      { status: 'RELEASE_PENDING' },
      { status: 'HELD', reservedAt: { $lte: heldBefore } },
      { status: 'HELD', reservedAt: { $exists: false } }
    ] } } },
    { fieldSessionId: 1, auditorUserId: 1, photoReservations: 1 }
  ).limit(limit).lean<Array<Pick<FieldSessionRecord, 'fieldSessionId' | 'auditorUserId' | 'photoReservations'>>>().exec();
}
