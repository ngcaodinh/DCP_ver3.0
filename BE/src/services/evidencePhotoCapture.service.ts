import crypto from 'crypto';
import { determineAssuranceLevel, EVIDENCE_ASSURANCE_POLICY, type QrAnchorScan } from '../constants/evidenceAssurancePolicy';
import { EVIDENCE_CAPTURE_POLICY, type ConstraintBundle, type EvidenceSensorWindowFix, type PositioningSource } from '../constants/evidenceCapturePolicy';
import { type EvidencePhotoModule } from '../models/evidencePhotoRegistryModel';
import { findGeofenceByProjectId } from '../models/projectGeofenceModel';
import { findEvidencePhotoRegistryBySha256FromRepository } from '../repositories/evidencePhotoRegistryRepository';
import { detectFileTypeFromBuffer } from './upload-validation.service';
import { unpinProjectEvidenceCidFromPinataWithRetry, uploadProjectEvidenceFileToPinataWithRetry } from './projectService';
import { ApplicationError } from '../utils/applicationError';
import { getLogger } from '../config/logger';
import { findLastGoodFixBeforeInTrack, releaseSessionPhotos, reserveSessionPhotos, validateFieldSessionEvidence } from './fieldSession.service';
import type { FieldSessionRecord } from '../models/fieldSessionModel';
import { buildReachabilityEllipse } from './reachabilityConstraint.service';
import { recordEvidenceAssuranceTelemetry } from './evidenceAssuranceTelemetry.service';
import { validateQrAnchorScanForEvidence } from './qrAnchorWindow.service';

export interface CapturedEvidencePhotoInput {
  fileName: string;
  mimeType: 'image/jpeg';
  contentBase64: string;
  gps: { latitude: number; longitude: number } | null;
  accuracyMeters: number | null;
  positioningSource?: PositioningSource;
  fieldSessionId?: string | null;
  qrAnchorWindowId?: string | null;
  constraintBundle?: ConstraintBundle;
  sensorWindow?: EvidenceSensorWindowFix[];
  capturedAtClient: string;
  geolocationTimestamp: string;
  lowAccuracyOverride: boolean;
  overrideUnlockedAfterMs: number | null;
  lowAccuracyReason: string | null;
}

export interface StoredEvidencePhoto extends Omit<CapturedEvidencePhotoInput, 'contentBase64' | 'capturedAtClient'> {
  cid: string;
  contentSha256: string;
  capturedAt: Date;
  capturedAtClient: Date;
  clockSkewSeconds: number;
  assuranceLevel: 'L0' | 'L1' | 'L2' | 'L3' | 'L4' | null;
  assuranceConflict: 'CONSTRAINT_CONFLICT' | null;
  uncertaintyRadiusMeters: number | null;
  geolocationTimestampDeltaMs: number | null;
  isClockSkewDegraded: boolean;
  isGeolocationTimestampDegraded: boolean;
  fieldSessionReservationId: string | null;
}

const logger = getLogger();

/** Kiểm tra chuỗi base64 canonical để Node không âm thầm bỏ qua ký tự không hợp lệ. */
function isValidBase64(value: string): boolean {
  return /^[A-Za-z0-9+/]*={0,2}$/.test(value) && value.length % 4 === 0;
}

/** Gỡ các CID vừa upload nhưng chưa được registry tham chiếu để tránh ảnh mồ côi trên Pinata. */
export async function cleanupCapturedEvidencePhotos(
  photos: Array<Pick<StoredEvidencePhoto, 'cid' | 'contentSha256'>>
): Promise<void> {
  const cleanupCandidates = await Promise.all(photos.map(async photo => {
    try {
      // Kiểm tra lại registry trước khi gỡ pin để không xóa CID đã được request khác ghi nhận thành công.
      const existingPhoto = await findEvidencePhotoRegistryBySha256FromRepository(photo.contentSha256);
      return existingPhoto ? null : photo.cid;
    } catch (error) {
      logger.warn('Không thể kiểm tra registry trước khi cleanup ảnh Pinata.', {
        contentSha256: photo.contentSha256,
        errorMessage: error instanceof Error ? error.message : 'Unknown error'
      });
      return null;
    }
  }));

  const uniqueCids = [...new Set(cleanupCandidates.filter((cid): cid is string => Boolean(cid)))];
  const cleanupResults = await Promise.allSettled(uniqueCids.map(cid => unpinProjectEvidenceCidFromPinataWithRetry(cid)));
  cleanupResults.forEach((result, index) => {
    if (result.status === 'rejected') {
      logger.warn('Không thể cleanup ảnh mồ côi trên Pinata.', {
        cid: uniqueCids[index],
        errorMessage: result.reason instanceof Error ? result.reason.message : 'Unknown error'
      });
    }
  });
}

/** Hoàn quota của các ảnh đã reserve nhưng chưa được nghiệp vụ ghi nhận sau khi transaction rollback. */
export async function releaseCapturedEvidencePhotoReservations(
  photos: StoredEvidencePhoto[],
  ownerUserId: string
): Promise<void> {
  const photoCountByReservation = new Map<string, { fieldSessionId: string; photoCount: number; reservationId: string | null }>();
  photos.forEach(photo => {
    if (!photo.fieldSessionId) return;
    const reservationKey = `${photo.fieldSessionId}:${photo.fieldSessionReservationId || ''}`;
    const current = photoCountByReservation.get(reservationKey);
    photoCountByReservation.set(reservationKey, {
      fieldSessionId: photo.fieldSessionId,
      reservationId: photo.fieldSessionReservationId || null,
      photoCount: (current?.photoCount || 0) + 1
    });
  });
  const results = await Promise.allSettled([...photoCountByReservation.values()].map(({ fieldSessionId, photoCount, reservationId }) => (
    releaseSessionPhotos(fieldSessionId, ownerUserId, photoCount, reservationId || undefined)
  )));
  results.forEach((result, index) => {
    if (result.status === 'rejected') {
      const reservation = [...photoCountByReservation.values()][index];
      logger.error('Chưa xác nhận ghi được ý định hoàn quota evidence; worker sẽ đối chiếu HELD với aggregate đã commit trước khi khôi phục.', {
        fieldSessionId: reservation?.fieldSessionId,
        reservationId: reservation?.reservationId,
        errorMessage: result.reason instanceof Error ? result.reason.message : 'Unknown error'
      });
    }
  });
}

/** Kiểm tra, chống trùng và pin ảnh camera mà không phụ thuộc vào nghiệp vụ gọi nó. */
export async function processCapturedEvidencePhotos(input: {
  photos: CapturedEvidencePhotoInput[];
  module: EvidencePhotoModule;
  ownerUserId: string;
  projectId?: string;
  clientSubmittedAt: string;
  serverReceivedAt: Date;
}): Promise<StoredEvidencePhoto[]> {
  const clientSubmittedAt = new Date(input.clientSubmittedAt);
  if (Number.isNaN(clientSubmittedAt.getTime())) throw new ApplicationError('Thời điểm gửi không hợp lệ.', 400, 'VALIDATION_ERROR');
  if (input.photos.length > EVIDENCE_CAPTURE_POLICY.maxPhotos) throw new ApplicationError('Số lượng ảnh vượt giới hạn.', 400, 'VALIDATION_ERROR');

  const clockOffsetMs = input.serverReceivedAt.getTime() - clientSubmittedAt.getTime();

  const decoded = input.photos.map(photo => {
    if (!isValidBase64(photo.contentBase64)) throw new ApplicationError('Nội dung ảnh không hợp lệ.', 400, 'VALIDATION_ERROR');
    return { photo, buffer: Buffer.from(photo.contentBase64, 'base64') };
  });
  let totalBytes = 0;
  const hashes = new Set<string>();
  const photoHashes: string[] = [];
  const normalizedMetadataByPhoto = new Map<CapturedEvidencePhotoInput, {
    positioningSource: PositioningSource;
    accuracyMeters: number | null;
    fieldSessionId: string | null;
    qrAnchorWindowId: string | null;
    sensorWindow: EvidenceSensorWindowFix[];
    geolocationTimestampDeltaMs: number | null;
    clockOffsetMs: number;
    isClockSkewDegraded: boolean;
    isGeolocationTimestampDegraded: boolean;
  }>();
  const reservedPhotoCountBySessionId = new Map<string, { photoCount: number; reservationId: string }>();
  const sessionSnapshots = new Map<string, FieldSessionRecord>();
  const qrAnchorScanByPhoto = new Map<CapturedEvidencePhotoInput, QrAnchorScan>();

  for (const item of decoded) {
    const capturedAtClient = new Date(item.photo.capturedAtClient);
    const geolocationTimestamp = new Date(item.photo.geolocationTimestamp);
    const fieldSessionId = item.photo.fieldSessionId?.trim() || null;
    const maxPhotoAgeMs = fieldSessionId ? EVIDENCE_CAPTURE_POLICY.maxPhotoAgeMs : EVIDENCE_CAPTURE_POLICY.maxPhotoAgeWithoutSessionMs;
    if (Number.isNaN(geolocationTimestamp.getTime())) throw new ApplicationError('Thời điểm định vị không hợp lệ.', 400, 'VALIDATION_ERROR');
    if (item.buffer.length < EVIDENCE_CAPTURE_POLICY.minPhotoBytes) throw new ApplicationError('Nội dung ảnh không hợp lệ.', 400, 'VALIDATION_ERROR');

    totalBytes += item.buffer.length;
    if (item.buffer.length > EVIDENCE_CAPTURE_POLICY.maxPhotoBytes || totalBytes > EVIDENCE_CAPTURE_POLICY.maxTotalBytes) {
      throw new ApplicationError('Kích thước ảnh vượt giới hạn.', 413, 'FILE_TOO_LARGE');
    }
    if (detectFileTypeFromBuffer(item.buffer.subarray(0, 16)).mimeType !== 'image/jpeg') {
      throw new ApplicationError('Chỉ chấp nhận ảnh JPEG chụp từ camera.', 415, 'UNSUPPORTED_MEDIA_TYPE');
    }
    const positioningSource = normalizePositioningSource(item.photo);
    const accuracyMeters = normalizeAccuracyMeters(item.photo, positioningSource);
    if (accuracyMeters !== null && accuracyMeters > EVIDENCE_CAPTURE_POLICY.maxOverrideAccuracyMeters) {
      throw new ApplicationError('Độ chính xác GPS vượt ngưỡng van thoát cho phép.', 400, 'VALIDATION_ERROR');
    }
    if (positioningSource !== 'NETWORK_INFERRED' && !item.photo.lowAccuracyOverride && accuracyMeters !== null && accuracyMeters > EVIDENCE_CAPTURE_POLICY.maxAccuracyMeters) {
      throw new ApplicationError('Độ chính xác GPS chưa đạt ngưỡng.', 400, 'VALIDATION_ERROR');
    }
    const lowAccuracyReason = item.photo.lowAccuracyReason?.trim() || '';
    if (item.photo.lowAccuracyOverride && (lowAccuracyReason.length < 20 || lowAccuracyReason.length > 300)) {
      throw new ApplicationError('Cần nêu lý do chụp qua van thoát từ 20 đến 300 ký tự.', 400, 'LOW_ACCURACY_REASON_REQUIRED');
    }
    if (item.photo.lowAccuracyOverride && (item.photo.overrideUnlockedAfterMs === null || item.photo.overrideUnlockedAfterMs < EVIDENCE_CAPTURE_POLICY.overrideUnlockDelayMs)) {
      throw new ApplicationError('Van thoát độ chính xác chưa đủ thời gian chờ.', 400, 'VALIDATION_ERROR');
    }
    if (!item.photo.lowAccuracyOverride && item.photo.overrideUnlockedAfterMs !== null) {
      throw new ApplicationError('Metadata van thoát không hợp lệ.', 400, 'VALIDATION_ERROR');
    }

    let sessionClockOffsetMs = clockOffsetMs;
    if (fieldSessionId) {
      if (!input.projectId) throw new ApplicationError('Ảnh có phiên thực địa phải đi kèm dự án.', 400, 'VALIDATION_ERROR');
      const snapshot = sessionSnapshots.get(fieldSessionId);
      const fieldSession = await validateFieldSessionEvidence({
        fieldSessionId,
        auditorUserId: input.ownerUserId,
        projectId: input.projectId,
        capturedAtMs: capturedAtClient.getTime(),
        session: snapshot
      });
      if (!snapshot) sessionSnapshots.set(fieldSessionId, fieldSession);
      sessionClockOffsetMs = fieldSession.clockOffsetAtSessionStartMs;
      const reservation = reservedPhotoCountBySessionId.get(fieldSessionId);
      reservedPhotoCountBySessionId.set(fieldSessionId, {
        photoCount: (reservation?.photoCount || 0) + 1,
        reservationId: reservation?.reservationId || crypto.randomUUID()
      });
    }
    const serverAlignedPhotoAgeMs = input.serverReceivedAt.getTime() - (capturedAtClient.getTime() + sessionClockOffsetMs);
    if (Number.isNaN(serverAlignedPhotoAgeMs) || serverAlignedPhotoAgeMs > maxPhotoAgeMs || serverAlignedPhotoAgeMs < -EVIDENCE_CAPTURE_POLICY.maxFuturePhotoAgeMs) {
      throw new ApplicationError('Ảnh chụp đã hết hiệu lực.', 400, 'CAPTURE_EXPIRED');
    }
    normalizedMetadataByPhoto.set(item.photo, {
      positioningSource,
      accuracyMeters,
      fieldSessionId,
      qrAnchorWindowId: item.photo.qrAnchorWindowId?.trim() || null,
      sensorWindow: normalizeSensorWindow(item.photo.sensorWindow || [], capturedAtClient.getTime()),
      geolocationTimestampDeltaMs: Math.abs(geolocationTimestamp.getTime() - capturedAtClient.getTime()),
      clockOffsetMs: sessionClockOffsetMs,
      isClockSkewDegraded: Math.abs(sessionClockOffsetMs) > EVIDENCE_ASSURANCE_POLICY.clockSkewDegradeMs,
      isGeolocationTimestampDegraded: Math.abs(geolocationTimestamp.getTime() - capturedAtClient.getTime()) > EVIDENCE_CAPTURE_POLICY.maxGeolocationTimestampDeltaMs
    });

    const contentSha256 = crypto.createHash('sha256').update(item.buffer).digest('hex');
    if (hashes.has(contentSha256)) throw new ApplicationError('Ảnh này đã được dùng cho bản ghi khác.', 409, 'DUPLICATE_EVIDENCE_PHOTO');
    hashes.add(contentSha256);
    photoHashes.push(contentSha256);
  }

  const existingPhotos = await Promise.all(photoHashes.map(contentSha256 => findEvidencePhotoRegistryBySha256FromRepository(contentSha256)));
  if (existingPhotos.some(Boolean)) throw new ApplicationError('Ảnh này đã được dùng cho bản ghi khác.', 409, 'DUPLICATE_EVIDENCE_PHOTO');

  await Promise.all(decoded.map(async item => {
    const normalizedMetadata = normalizedMetadataByPhoto.get(item.photo);
    if (!normalizedMetadata) throw new ApplicationError('Không thể chuẩn hóa metadata ảnh.', 500, 'INTERNAL_ERROR');
    const qrAnchorScan = await validateQrAnchorScanForEvidence({
      qrAnchorWindowId: normalizedMetadata.qrAnchorWindowId,
      fieldSessionId: normalizedMetadata.fieldSessionId,
      projectId: input.projectId,
      ownerUserId: input.ownerUserId,
      capturedAt: new Date(new Date(item.photo.capturedAtClient).getTime() + normalizedMetadata.clockOffsetMs)
    });
    // Khi client tự khai QR, server phải buộc nó là lượt quét hợp lệ thay vì âm thầm hạ mức assurance.
    if (normalizedMetadata.qrAnchorWindowId && (!qrAnchorScan.isValid || !qrAnchorScan.isWithinServerWindow)) {
      throw new ApplicationError('Mốc QR không hợp lệ, đã hết hạn hoặc không thuộc phiên thực địa.', 400, 'CONSTRAINT_CONFLICT');
    }
    qrAnchorScanByPhoto.set(item.photo, qrAnchorScan);
  }));

  const storedPhotos: StoredEvidencePhoto[] = [];
  const uploadedPhotoCleanupCandidates: Array<Pick<StoredEvidencePhoto, 'cid' | 'contentSha256'>> = [];
  const successfullyReservedPhotoCountBySessionId = new Map<string, { photoCount: number; reservationId: string }>();
  const geofence = input.projectId ? await findGeofenceByProjectId(input.projectId) : null;
  try {
    for (const [fieldSessionId, reservation] of reservedPhotoCountBySessionId.entries()) {
      await reserveSessionPhotos(fieldSessionId, input.ownerUserId, reservation.photoCount, reservation.reservationId);
      successfullyReservedPhotoCountBySessionId.set(fieldSessionId, reservation);
    }
    for (const [index, item] of decoded.entries()) {
      // Upload tuần tự để luôn biết đầy đủ CID đã tạo nếu một ảnh tiếp theo bị lỗi và cần bù trừ.
      const uploaded = await uploadProjectEvidenceFileToPinataWithRetry({ fileName: item.photo.fileName, mimeType: item.photo.mimeType, contentBase64: item.photo.contentBase64 });
      uploadedPhotoCleanupCandidates.push({ cid: uploaded.cid, contentSha256: photoHashes[index] || '' });
      const capturedAtClient = new Date(item.photo.capturedAtClient);
      const normalizedMetadata = normalizedMetadataByPhoto.get(item.photo);
      if (!normalizedMetadata) throw new ApplicationError('Không thể chuẩn hóa metadata ảnh.', 500, 'INTERNAL_ERROR');
      const constraintBundle = await buildServerConstraintBundle({
        photo: item.photo,
        capturedAtMs: capturedAtClient.getTime() + normalizedMetadata.clockOffsetMs,
        geolocationTimestampMs: new Date(item.photo.geolocationTimestamp).getTime() + normalizedMetadata.clockOffsetMs,
        positioningSource: normalizedMetadata.positioningSource,
        accuracyMeters: normalizedMetadata.accuracyMeters,
        fieldSessionId: normalizedMetadata.fieldSessionId,
        fieldSession: normalizedMetadata.fieldSessionId ? sessionSnapshots.get(normalizedMetadata.fieldSessionId) : undefined
      });
      const assurance = determineAssuranceLevel({
        constraintBundle,
        positioningSource: normalizedMetadata.positioningSource,
        geofence,
        isLowAccuracyOverride: item.photo.lowAccuracyOverride,
        fieldSessionId: normalizedMetadata.fieldSessionId,
        accuracyMeters: normalizedMetadata.accuracyMeters,
        qrAnchorScan: qrAnchorScanByPhoto.get(item.photo),
        isClockSkewDegraded: normalizedMetadata.isClockSkewDegraded,
        isGeolocationTimestampDegraded: normalizedMetadata.isGeolocationTimestampDegraded
      });
      // Telemetry shadow không được làm thất bại upload; lỗi hạ tầng sẽ được log để operator xử lý riêng.
      void recordEvidenceAssuranceTelemetry({
        photoContentSha256: photoHashes[index] || '',
        projectId: input.projectId,
        module: input.module,
        positioningSource: normalizedMetadata.positioningSource,
        accuracyMeters: normalizedMetadata.accuracyMeters,
        fieldSessionId: normalizedMetadata.fieldSessionId,
        isLowAccuracyOverride: item.photo.lowAccuracyOverride,
        constraintBundle,
        geofence,
        assurance
      }).catch(error => logger.warn('Không thể ghi telemetry evidence assurance.', { errorMessage: error instanceof Error ? error.message : 'Unknown error' }));
      const { contentBase64, ...photoMetadata } = item.photo;
      // Cố ý loại bỏ dữ liệu nhị phân thô khỏi metadata trước khi lưu Mongo.
      void contentBase64;
      storedPhotos.push({
        // Không đưa base64 vào metadata lưu Mongo để tránh vừa lộ dữ liệu thô vừa vi phạm schema strict.
        ...photoMetadata,
        gps: item.photo.gps,
        accuracyMeters: normalizedMetadata.accuracyMeters,
        positioningSource: normalizedMetadata.positioningSource,
        fieldSessionId: normalizedMetadata.fieldSessionId,
        fieldSessionReservationId: normalizedMetadata.fieldSessionId ? reservedPhotoCountBySessionId.get(normalizedMetadata.fieldSessionId)?.reservationId || null : null,
        qrAnchorWindowId: normalizedMetadata.qrAnchorWindowId,
        constraintBundle,
        sensorWindow: normalizedMetadata.sensorWindow,
        assuranceLevel: assurance.assuranceLevel,
        assuranceConflict: assurance.conflict,
        uncertaintyRadiusMeters: assurance.uncertaintyRadiusMeters,
        geolocationTimestampDeltaMs: normalizedMetadata.geolocationTimestampDeltaMs,
        isClockSkewDegraded: normalizedMetadata.isClockSkewDegraded,
        isGeolocationTimestampDegraded: normalizedMetadata.isGeolocationTimestampDegraded,
        cid: uploaded.cid,
        contentSha256: photoHashes[index],
        capturedAt: new Date(capturedAtClient.getTime() + normalizedMetadata.clockOffsetMs),
        capturedAtClient,
        clockSkewSeconds: Math.round(normalizedMetadata.clockOffsetMs / 1000)
      });
    }
    return storedPhotos;
  } catch (error) {
    await cleanupCapturedEvidencePhotos(uploadedPhotoCleanupCandidates);
    await releaseCapturedEvidencePhotoReservations(
      [...successfullyReservedPhotoCountBySessionId.entries()].flatMap(([fieldSessionId, reservation]) => Array.from({ length: reservation.photoCount }, () => ({ fieldSessionId, fieldSessionReservationId: reservation.reservationId } as StoredEvidencePhoto))),
      input.ownerUserId
    );
    throw error;
  }
}

/** Suy nguồn định vị cũ thiếu field về FUSED_UNKNOWN thay vì nâng nhầm lên GNSS. */
function normalizePositioningSource(photo: CapturedEvidencePhotoInput): PositioningSource {
  const positioningSource = photo.positioningSource || (photo.gps ? 'FUSED_UNKNOWN' : 'NONE');
  if (!photo.gps && positioningSource !== 'NONE') throw new ApplicationError('Ảnh không có GPS phải khai nguồn định vị NONE.', 400, 'VALIDATION_ERROR');
  if (photo.gps && positioningSource === 'NONE') throw new ApplicationError('Ảnh có GPS không thể khai nguồn định vị NONE.', 400, 'VALIDATION_ERROR');
  return positioningSource;
}

/** Kiểm tra cặp GPS/sai số theo cùng bất biến để ảnh không có tọa độ vẫn đi được vào luồng L0. */
function normalizeAccuracyMeters(photo: CapturedEvidencePhotoInput, positioningSource: PositioningSource): number | null {
  if (!photo.gps) {
    if (photo.accuracyMeters !== null) throw new ApplicationError('Ảnh không có GPS phải có sai số null.', 400, 'VALIDATION_ERROR');
    return null;
  }
  if (photo.accuracyMeters === null || !Number.isFinite(photo.accuracyMeters) || photo.accuracyMeters <= 0) {
    throw new ApplicationError('Ảnh có GPS phải có sai số dương.', 400, 'VALIDATION_ERROR');
  }
  if (positioningSource === 'NONE') throw new ApplicationError('Nguồn định vị NONE không có sai số GPS.', 400, 'VALIDATION_ERROR');
  return photo.accuracyMeters;
}

/** Giới hạn cửa sổ sensor vào ±30 giây để client không cài lịch sử vị trí tùy ý vào một ảnh. */
function normalizeSensorWindow(sensorWindow: EvidenceSensorWindowFix[], capturedAtMs: number): EvidenceSensorWindowFix[] {
  return sensorWindow
    .filter(fix => Number.isFinite(fix.latitude) && Number.isFinite(fix.longitude) && fix.latitude >= -90 && fix.latitude <= 90 && fix.longitude >= -180 && fix.longitude <= 180 && Number.isFinite(fix.accuracyMeters) && fix.accuracyMeters >= 0 && Number.isFinite(fix.recordedAtMs) && Math.abs(fix.recordedAtMs - capturedAtMs) <= EVIDENCE_CAPTURE_POLICY.sensorWindowMs)
    .slice(0, 20);
}

/** Sinh constraint phía server từ GPS ảnh và track phiên; không tin bundle client có thể bị chỉnh sửa offline. */
async function buildServerConstraintBundle(input: {
  photo: CapturedEvidencePhotoInput;
  capturedAtMs: number;
  geolocationTimestampMs: number;
  positioningSource: PositioningSource;
  accuracyMeters: number | null;
  fieldSessionId: string | null;
  fieldSession?: FieldSessionRecord;
}): Promise<ConstraintBundle> {
  const constraintBundle: ConstraintBundle = [];
  if (input.photo.gps && input.accuracyMeters !== null) {
    constraintBundle.push({
      kind: 'GNSS_FIX',
      capturedAtMs: input.geolocationTimestampMs,
      params: { latitude: input.photo.gps.latitude, longitude: input.photo.gps.longitude, positioningSource: input.positioningSource },
      uncertaintyRadiusMeters: input.accuracyMeters
    });
  }
  if (!input.fieldSessionId) return constraintBundle;
  const lastGoodFix = input.fieldSession
    ? findLastGoodFixBeforeInTrack(input.fieldSession.trackPoints, input.capturedAtMs)
    : null;
  if (lastGoodFix) {
    constraintBundle.push({
      kind: 'SESSION_TRACK_ANCHOR',
      capturedAtMs: lastGoodFix.recordedAt.getTime(),
      params: { latitude: lastGoodFix.lat, longitude: lastGoodFix.lng },
      uncertaintyRadiusMeters: lastGoodFix.accuracyMeters
    });
  }
  const reachabilityEllipse = await buildReachabilityEllipse({
    sessionId: input.fieldSessionId,
    capturedAtMs: input.capturedAtMs,
    trackPoints: input.fieldSession?.trackPoints
  });
  if (reachabilityEllipse) constraintBundle.push(reachabilityEllipse);
  return constraintBundle;
}
