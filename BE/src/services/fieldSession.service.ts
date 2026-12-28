import crypto from 'crypto';
import { EVIDENCE_CAPTURE_POLICY, type PositioningSource } from '../constants/evidenceCapturePolicy';
import {
  closeFieldSessionRecord,
  commitFieldSessionPhotoReservation,
  createFieldSession,
  findFieldSessionById,
  findRecoverableFieldSessionPhotoReservations,
  markFieldSessionPhotoReservationForRelease,
  releaseFieldSessionPhotoSlots,
  replaceFieldSessionTrackPoints,
  reserveFieldSessionPhotoSlots,
  type FieldSessionRecord,
  type FieldTrackPoint
} from '../models/fieldSessionModel';
import { requeuePostHocLocalizationForClosedSession } from '../models/evidencePostHocLocalizationModel';
import { AuditorFieldReportMongoModel } from '../models/auditorFieldReportModel';
import { AuditorListingVerificationMongoModel } from '../models/auditorListingVerificationModel';
import { DisbursementMongoModel } from '../models/disbursementModel';
import { ProjectChallengeMongoModel } from '../models/projectChallengeModel';
import { ActiveProjectChallengeModel } from '../models/activeProjectChallengeModel';
import { DisbursementFieldVerificationMongoModel } from '../models/disbursementFieldVerificationModel';
import { EmergencyDisbursementMongoModel } from '../models/emergencyDisbursementModel';
import { DisbursementCreationIntentMongoModel } from '../models/disbursementCreationIntentModel';
import { findProjectById } from '../repositories/projectRepository';
import { ApplicationError } from '../utils/applicationError';

export const MAX_FIELD_SESSION_TRACK_POINTS = 2_000;
const MAX_TRACK_APPEND_RETRIES = 3;
export const PHOTO_RESERVATION_RECOVERY_DELAY_MS = 15 * 60 * 1000;

/** Mở phiên thực địa và ghi độ lệch đồng hồ phục vụ hiệu chỉnh, không dùng làm cổng từ chối ảnh. */
export async function openFieldSession(input: {
  auditorUserId: string;
  projectId: string;
  userRole: string;
  clientNowMs: number;
  serverNow?: Date;
}): Promise<FieldSessionRecord> {
  const project = await findProjectById(input.projectId);
  if (!project) throw new ApplicationError('Không tìm thấy dự án.', 404, 'NOT_FOUND');
  if (input.userRole === 'organizations' && project.organizationId !== input.auditorUserId) {
    throw new ApplicationError('Bạn không có quyền mở phiên cho dự án này.', 403, 'FORBIDDEN');
  }
  if (input.userRole !== 'organizations' && input.userRole !== 'auditor') {
    throw new ApplicationError('Vai trò không được phép mở phiên thực địa.', 403, 'FORBIDDEN');
  }
  const startedAt = input.serverNow || new Date();
  if (!Number.isFinite(input.clientNowMs)) throw new ApplicationError('Thời gian thiết bị không hợp lệ.', 400, 'VALIDATION_ERROR');
  return createFieldSession({
    auditorUserId: input.auditorUserId,
    projectId: project.projectId,
    startedAt,
    endedAt: null,
    trackPoints: [],
    trackRevision: 0,
    status: 'ACTIVE',
    sessionKeyId: crypto.randomUUID(),
    sessionKeyExpiresAt: new Date(startedAt.getTime() + EVIDENCE_CAPTURE_POLICY.maxPhotoAgeMs),
    maxPhotoCount: EVIDENCE_CAPTURE_POLICY.maxPhotos,
    submittedPhotoCount: 0,
    photoReservations: [],
    clockOffsetAtSessionStartMs: startedAt.getTime() - input.clientNowMs
  });
}

/** Ghi batch track idempotent theo recordedAt và nén đều khi vượt trần để giữ cả đầu lẫn cuối chuyến đi. */
export async function appendTrackPoints(input: {
  fieldSessionId: string;
  auditorUserId: string;
  trackPoints: Array<{ lat: number; lng: number; accuracyMeters: number; positioningSource: PositioningSource; recordedAt: string | Date }>;
}): Promise<FieldSessionRecord> {
  for (let attempt = 0; attempt < MAX_TRACK_APPEND_RETRIES; attempt += 1) {
    const session = await findOwnedActiveSession(input.fieldSessionId, input.auditorUserId);
    const normalizedPoints = input.trackPoints.map(point => normalizeTrackPoint(point, session.clockOffsetAtSessionStartMs));
    const compactedTrackPoints = mergeTrackPoints(session.trackPoints, normalizedPoints);
    // So sánh revision để batch song song không thể ghi đè track vừa được request khác thêm vào.
    const updated = await replaceFieldSessionTrackPoints(
      input.fieldSessionId,
      input.auditorUserId,
      compactedTrackPoints,
      session.trackRevision || 0
    );
    if (updated) return updated;
  }
  throw new ApplicationError('Không thể ghi track do phiên vừa thay đổi hoặc đã đóng.', 409, 'FIELD_SESSION_NOT_ACTIVE');
}

/** Đóng phiên sau khi client đã gửi batch track cuối để hậu kiểm có thể sử dụng đủ hai mốc. */
export async function closeFieldSession(fieldSessionId: string, auditorUserId: string): Promise<FieldSessionRecord> {
  const closed = await closeFieldSessionRecord(fieldSessionId, auditorUserId);
  if (!closed) throw new ApplicationError('Không thể đóng phiên thực địa.', 409, 'FIELD_SESSION_NOT_ACTIVE');
  await requeuePostHocLocalizationForClosedSession(fieldSessionId);
  return closed;
}

/** Lấy mốc GNSS tốt gần nhất trước thời điểm ảnh chụp cho ràng buộc khả đạt. */
export async function findLastGoodFixBefore(fieldSessionId: string, atMs: number): Promise<FieldTrackPoint | null> {
  const session = await requireFieldSession(fieldSessionId);
  return findLastGoodFixBeforeInTrack(session.trackPoints, atMs);
}

/** Lấy mốc GNSS tốt đầu tiên sau thời điểm ảnh chụp để elip có đủ hai tiêu điểm khi có thể. */
export async function findFirstGoodFixAfter(fieldSessionId: string, atMs: number): Promise<FieldTrackPoint | null> {
  const session = await requireFieldSession(fieldSessionId);
  return findFirstGoodFixAfterInTrack(session.trackPoints, atMs);
}

/** Tìm mốc GNSS tốt trước thời điểm ảnh trên snapshot track để một request không đọc nhiều phiên bản session. */
export function findLastGoodFixBeforeInTrack(trackPoints: FieldTrackPoint[], atMs: number): FieldTrackPoint | null {
  return trackPoints
    .filter(point => point.positioningSource === 'GNSS' && point.accuracyMeters <= EVIDENCE_CAPTURE_POLICY.gnssAccuracyThresholdMeters && point.recordedAt.getTime() <= atMs)
    .sort((left, right) => right.recordedAt.getTime() - left.recordedAt.getTime())[0] || null;
}

/** Tìm mốc GNSS tốt sau thời điểm ảnh trên snapshot track để builder không phát sinh thêm truy vấn session. */
export function findFirstGoodFixAfterInTrack(trackPoints: FieldTrackPoint[], atMs: number): FieldTrackPoint | null {
  return trackPoints
    .filter(point => point.positioningSource === 'GNSS' && point.accuracyMeters <= EVIDENCE_CAPTURE_POLICY.gnssAccuracyThresholdMeters && point.recordedAt.getTime() >= atMs)
    .sort((left, right) => left.recordedAt.getTime() - right.recordedAt.getTime())[0] || null;
}

/** Kiểm tra session trước khi ảnh được nhận để 72 giờ không trở thành cửa sổ tạo ảnh hồi tố vô hạn. */
export async function validateFieldSessionEvidence(input: {
  fieldSessionId: string;
  auditorUserId: string;
  projectId: string;
  capturedAtMs: number;
  session?: FieldSessionRecord;
}): Promise<FieldSessionRecord> {
  const session = input.session || await requireFieldSession(input.fieldSessionId);
  if (session.auditorUserId !== input.auditorUserId || session.projectId !== input.projectId) {
    throw new ApplicationError('Phiên thực địa không thuộc bằng chứng này.', 403, 'FIELD_SESSION_FORBIDDEN');
  }
  const serverAlignedCaptureAtMs = input.capturedAtMs + session.clockOffsetAtSessionStartMs;
  if (serverAlignedCaptureAtMs < session.startedAt.getTime()) {
    throw new ApplicationError('Ảnh được khai chụp trước khi phiên bắt đầu.', 400, 'CONSTRAINT_CONFLICT');
  }
  if (session.status === 'CLOSED' && session.endedAt && serverAlignedCaptureAtMs > session.endedAt.getTime()) {
    throw new ApplicationError('Ảnh được khai chụp sau khi phiên đã kết thúc.', 400, 'CONSTRAINT_CONFLICT');
  }
  return session;
}

/** Dành quota ảnh của session trước upload để cùng một key không phát sinh ảnh offline vô hạn. */
export async function reserveSessionPhotos(fieldSessionId: string, auditorUserId: string, photoCount: number, reservationId?: string): Promise<void> {
  const session = await reserveFieldSessionPhotoSlots(fieldSessionId, auditorUserId, photoCount, reservationId);
  if (!session) throw new ApplicationError('Phiên đã hết hạn hoặc vượt số ảnh được phép.', 409, 'FIELD_SESSION_PHOTO_LIMIT');
}

/** Hoàn quota đã dành khi chuỗi upload bị lỗi để người dùng còn có thể nộp lại đúng ảnh. */
export async function releaseSessionPhotos(fieldSessionId: string, auditorUserId: string, photoCount: number, reservationId?: string): Promise<void> {
  await markFieldSessionPhotoReservationForRelease(fieldSessionId, auditorUserId, photoCount, reservationId);
  await releaseFieldSessionPhotoSlots(fieldSessionId, auditorUserId, photoCount, reservationId);
}

/** Đối soát quota sau thời gian đệm; CAS với transaction nghiệp vụ bảo đảm không hoàn ảnh đang commit. */
export async function reconcilePendingSessionPhotoReleases(limit = 50): Promise<number> {
  const sessions = await findRecoverableFieldSessionPhotoReservations(limit, new Date(Date.now() - PHOTO_RESERVATION_RECOVERY_DELAY_MS));
  let releasedCount = 0;
  for (const session of sessions) {
    const recoverableReservations = session.photoReservations.filter(reservation => reservation.status === 'RELEASE_PENDING' || reservation.status === 'HELD');
    for (const reservation of recoverableReservations) {
      // Thời gian đệm tránh hủy upload đang chạy; CAS ở transaction nghiệp vụ mới là chốt chống race.
      if (reservation.status === 'HELD' && reservation.reservedAt && Date.now() - reservation.reservedAt.getTime() < PHOTO_RESERVATION_RECOVERY_DELAY_MS) continue;
      if (reservation.status === 'HELD' && await hasCommittedEvidencePhotoReservation(reservation.reservationId)) {
        // Hồ sơ cũ đã có chứng cứ bền vững: chốt trạng thái để không chiếm mãi batch recovery 50 phiên.
        await commitFieldSessionPhotoReservation(session.fieldSessionId, session.auditorUserId, reservation.reservationId, reservation.photoCount);
        continue;
      }
      if (reservation.status === 'HELD') {
        // Ý định hoàn có thể chưa được ghi trong lần caller gặp lỗi Mongo; chỉ đánh dấu sau khi chứng minh aggregate chưa commit ảnh này.
        await markFieldSessionPhotoReservationForRelease(session.fieldSessionId, session.auditorUserId, reservation.photoCount, reservation.reservationId);
      }
      await releaseFieldSessionPhotoSlots(session.fieldSessionId, session.auditorUserId, reservation.photoCount, reservation.reservationId);
      releasedCount += 1;
    }
  }
  return releasedCount;
}

/** Kiểm mọi aggregate sử dụng capture trước khi hoàn quota để không giải phóng ảnh đã commit ở luồng mới. */
async function hasCommittedEvidencePhotoReservation(reservationId: string): Promise<boolean> {
  const committedReservations = await Promise.all([
    ProjectChallengeMongoModel.exists({ 'evidencePhotos.fieldSessionReservationId': reservationId }),
    ActiveProjectChallengeModel.exists({ 'evidencePhotos.fieldSessionReservationId': reservationId }),
    DisbursementFieldVerificationMongoModel.exists({ 'photos.fieldSessionReservationId': reservationId }),
    EmergencyDisbursementMongoModel.exists({ 'postAuditPhotos.fieldSessionReservationId': reservationId }),
    DisbursementCreationIntentMongoModel.exists({ 'payload.evidencePhotos.fieldSessionReservationId': reservationId }),
    AuditorFieldReportMongoModel.exists({ 'photos.fieldSessionReservationId': reservationId }),
    AuditorListingVerificationMongoModel.exists({ 'photos.fieldSessionReservationId': reservationId }),
    DisbursementMongoModel.exists({ 'evidencePhotos.fieldSessionReservationId': reservationId })
  ]);
  return committedReservations.some(Boolean);
}

/** Nén track theo cửa sổ thời gian nhưng giữ điểm có accuracy tốt nhất, không cắt đuôi hành trình. */
function compactTrackPoints(trackPoints: FieldTrackPoint[]): FieldTrackPoint[] {
  if (trackPoints.length <= MAX_FIELD_SESSION_TRACK_POINTS) return trackPoints;
  const windowSize = Math.ceil(trackPoints.length / MAX_FIELD_SESSION_TRACK_POINTS);
  const compacted: FieldTrackPoint[] = [];
  for (let index = 0; index < trackPoints.length; index += windowSize) {
    const window = trackPoints.slice(index, index + windowSize);
    const bestPoint = window.reduce((best, point) => point.accuracyMeters < best.accuracyMeters ? point : best);
    compacted.push(bestPoint);
  }
  return compacted;
}

/** Gộp batch mới với snapshot hiện có, giữ chính xác nhất cho mỗi timestamp trước khi nén track. */
function mergeTrackPoints(existingTrackPoints: FieldTrackPoint[], incomingTrackPoints: FieldTrackPoint[]): FieldTrackPoint[] {
  const uniquePoints = new Map<number, FieldTrackPoint>();
  [...existingTrackPoints, ...incomingTrackPoints].forEach(point => {
    const current = uniquePoints.get(point.recordedAt.getTime());
    if (!current || point.accuracyMeters < current.accuracyMeters) uniquePoints.set(point.recordedAt.getTime(), point);
  });
  return compactTrackPoints([...uniquePoints.values()].sort((left, right) => left.recordedAt.getTime() - right.recordedAt.getTime()));
}

/** Chuẩn hóa track client tại boundary để dữ liệu hình học không nhận ngày hoặc tọa độ sai. */
function normalizeTrackPoint(point: { lat: number; lng: number; accuracyMeters: number; positioningSource: PositioningSource; recordedAt: string | Date }, clockOffsetMs: number): FieldTrackPoint {
  const recordedAt = new Date(point.recordedAt);
  if (!Number.isFinite(point.lat) || !Number.isFinite(point.lng) || point.lat < -90 || point.lat > 90 || point.lng < -180 || point.lng > 180 || !Number.isFinite(point.accuracyMeters) || point.accuracyMeters < 0 || Number.isNaN(recordedAt.getTime())) {
    throw new ApplicationError('Điểm hành trình không hợp lệ.', 400, 'VALIDATION_ERROR');
  }
  return { ...point, recordedAt: new Date(recordedAt.getTime() + clockOffsetMs) };
}

/** Đọc session và chuẩn hóa lỗi không tìm thấy để các caller không rò truy vấn Mongo. */
async function requireFieldSession(fieldSessionId: string): Promise<FieldSessionRecord> {
  const session = await findFieldSessionById(fieldSessionId);
  if (!session) throw new ApplicationError('Không tìm thấy phiên thực địa.', 404, 'FIELD_SESSION_NOT_FOUND');
  return session;
}

/** Chỉ cho append khi session còn ACTIVE và thuộc đúng user đã mở. */
async function findOwnedActiveSession(fieldSessionId: string, auditorUserId: string): Promise<FieldSessionRecord> {
  const session = await requireFieldSession(fieldSessionId);
  if (session.auditorUserId !== auditorUserId || session.status !== 'ACTIVE') {
    throw new ApplicationError('Phiên thực địa đã đóng hoặc không thuộc về bạn.', 403, 'FIELD_SESSION_FORBIDDEN');
  }
  return session;
}
