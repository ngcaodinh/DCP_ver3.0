import crypto from 'crypto';
import { EVIDENCE_ASSURANCE_POLICY, type QrAnchorScan } from '../constants/evidenceAssurancePolicy';
import { findFieldSessionById, type FieldSessionRecord } from '../models/fieldSessionModel';
import {
  claimQrAnchorWindowRecord,
  createQrAnchorWindowRecord,
  findQrAnchorWindowById,
  type QrAnchorWindowRecord
} from '../models/qrAnchorWindowModel';
import { findProjectById } from '../repositories/projectRepository';
import { ApplicationError } from '../utils/applicationError';
import { haversineDistance } from '../utils/geoDistance';

export const QR_ANCHOR_MIN_RADIUS_METERS = 10;
export const QR_ANCHOR_MAX_RADIUS_METERS = 150;
const QR_ANCHOR_TOKEN_BYTES = 32;

export interface QrAnchorCoordinate {
  latitude: number;
  longitude: number;
}

export interface IssuedQrAnchorWindow {
  qrAnchorWindowId: string;
  qrPayload: string;
  anchor: QrAnchorCoordinate;
  radiusMeters: number;
  expiresAt: Date;
}

export interface ClaimedQrAnchorWindow {
  qrAnchorWindowId: string;
  scanDistanceMeters: number;
  expiresAt: Date;
}

/** Kiểm tra một tọa độ hợp lệ trước khi dùng nó trong tính khoảng cách Haversine. */
function isValidCoordinate(coordinate: QrAnchorCoordinate): boolean {
  return Number.isFinite(coordinate.latitude)
    && Number.isFinite(coordinate.longitude)
    && coordinate.latitude >= -90
    && coordinate.latitude <= 90
    && coordinate.longitude >= -180
    && coordinate.longitude <= 180;
}

/** Băm token QR bằng SHA-256 để mã quét thô không nằm trong cơ sở dữ liệu hay log. */
function hashQrAnchorToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/** Tính khoảng cách mốc QR và tọa độ thiết bị, đồng thời coi đúng biên bán kính là hợp lệ. */
export function evaluateQrAnchorProximity(
  anchor: QrAnchorCoordinate,
  reportedLocation: QrAnchorCoordinate,
  radiusMeters: number
): { distanceMeters: number; isWithinRadius: boolean } {
  if (!isValidCoordinate(anchor) || !isValidCoordinate(reportedLocation) || !Number.isFinite(radiusMeters) || radiusMeters < 0) {
    return { distanceMeters: Number.POSITIVE_INFINITY, isWithinRadius: false };
  }
  const distanceMeters = haversineDistance(
    { lat: anchor.latitude, lng: anchor.longitude },
    { lat: reportedLocation.latitude, lng: reportedLocation.longitude }
  );
  return { distanceMeters, isWithinRadius: distanceMeters <= radiusMeters + 0.05 };
}

/** Phát hành QR một lần cho field session đang hoạt động do đúng tổ chức sở hữu project yêu cầu. */
export async function issueQrAnchorWindow(input: {
  projectId: string;
  fieldSessionId: string;
  issuedByUserId: string;
  anchor: QrAnchorCoordinate;
  radiusMeters: number;
  now?: Date;
}): Promise<IssuedQrAnchorWindow> {
  if (!isValidCoordinate(input.anchor) || !Number.isFinite(input.radiusMeters) || input.radiusMeters < QR_ANCHOR_MIN_RADIUS_METERS || input.radiusMeters > QR_ANCHOR_MAX_RADIUS_METERS) {
    throw new ApplicationError('Tọa độ hoặc bán kính mốc QR không hợp lệ.', 400, 'VALIDATION_ERROR');
  }
  const [project, fieldSession] = await Promise.all([
    findProjectById(input.projectId),
    findFieldSessionById(input.fieldSessionId)
  ]);
  if (!project) throw new ApplicationError('Không tìm thấy dự án.', 404, 'NOT_FOUND');
  if (project.organizationId !== input.issuedByUserId) throw new ApplicationError('Bạn không có quyền phát hành QR cho dự án này.', 403, 'FORBIDDEN');
  assertActiveSessionForProject(fieldSession, input.projectId);

  const now = input.now || new Date();
  const token = crypto.randomBytes(QR_ANCHOR_TOKEN_BYTES).toString('base64url');
  const qrAnchorWindowId = crypto.randomUUID();
  const expiresAt = new Date(now.getTime() + EVIDENCE_ASSURANCE_POLICY.qrAnchorSessionWindowMs);
  await createQrAnchorWindowRecord({
    qrAnchorWindowId,
    projectId: input.projectId,
    fieldSessionId: input.fieldSessionId,
    issuedByUserId: input.issuedByUserId,
    anchorLatitude: input.anchor.latitude,
    anchorLongitude: input.anchor.longitude,
    radiusMeters: input.radiusMeters,
    tokenDigest: hashQrAnchorToken(token),
    expiresAt
  });
  return {
    qrAnchorWindowId,
    qrPayload: `dcp://qr-anchor/${qrAnchorWindowId}?token=${token}`,
    anchor: input.anchor,
    radiusMeters: input.radiusMeters,
    expiresAt
  };
}

/** Xác nhận quét QR tại server, ràng buộc người quét với auditor của session và tiêu thụ token một lần. */
export async function claimQrAnchorWindow(input: {
  qrAnchorWindowId: string;
  token: string;
  scannerUserId: string;
  reportedLocation: QrAnchorCoordinate;
  now?: Date;
}): Promise<ClaimedQrAnchorWindow> {
  if (!isValidCoordinate(input.reportedLocation) || !input.token || input.token.length > 128) {
    throw new ApplicationError('Dữ liệu quét QR không hợp lệ.', 400, 'VALIDATION_ERROR');
  }
  const now = input.now || new Date();
  const qrAnchor = await findQrAnchorWindowById(input.qrAnchorWindowId);
  if (!qrAnchor || qrAnchor.expiresAt.getTime() <= now.getTime() || qrAnchor.scannedAt) {
    throw new ApplicationError('Mã QR không còn hợp lệ hoặc đã được sử dụng.', 409, 'CONFLICT');
  }
  const fieldSession = await findFieldSessionById(qrAnchor.fieldSessionId);
  assertActiveSessionForProject(fieldSession, qrAnchor.projectId);
  if (fieldSession.auditorUserId !== input.scannerUserId) {
    throw new ApplicationError('Bạn không có quyền quét QR cho phiên thực địa này.', 403, 'FORBIDDEN');
  }
  const proximity = evaluateQrAnchorProximity(
    { latitude: qrAnchor.anchorLatitude, longitude: qrAnchor.anchorLongitude },
    input.reportedLocation,
    qrAnchor.radiusMeters
  );
  if (!proximity.isWithinRadius) {
    throw new ApplicationError('Thiết bị nằm ngoài bán kính mốc QR.', 400, 'CONSTRAINT_CONFLICT');
  }

  // Cập nhật nguyên tử là hàng rào chống hai request cùng dùng một ảnh QR trong cùng thời điểm.
  const claimed = await claimQrAnchorWindowRecord({
    qrAnchorWindowId: qrAnchor.qrAnchorWindowId,
    tokenDigest: hashQrAnchorToken(input.token),
    now,
    scannedByUserId: input.scannerUserId,
    scanLatitude: input.reportedLocation.latitude,
    scanLongitude: input.reportedLocation.longitude,
    scanDistanceMeters: proximity.distanceMeters
  });
  if (!claimed) throw new ApplicationError('Mã QR không còn hợp lệ hoặc đã được sử dụng.', 409, 'CONFLICT');
  return { qrAnchorWindowId: claimed.qrAnchorWindowId, scanDistanceMeters: proximity.distanceMeters, expiresAt: claimed.expiresAt };
}

/** Đọc verdict QR cho ảnh evidence mà không trả ra tọa độ quét hoặc token nhạy cảm. */
export async function validateQrAnchorScanForEvidence(input: {
  qrAnchorWindowId: string | null;
  fieldSessionId: string | null;
  projectId: string | undefined;
  ownerUserId: string;
  capturedAt: Date;
}): Promise<QrAnchorScan> {
  if (!input.qrAnchorWindowId || !input.fieldSessionId || !input.projectId) return { isValid: false, isRevoked: false, isWithinServerWindow: false };
  const qrAnchor = await findQrAnchorWindowById(input.qrAnchorWindowId);
  if (!qrAnchor) return { isValid: false, isRevoked: false, isWithinServerWindow: false };
  const isBoundToEvidence = qrAnchor.fieldSessionId === input.fieldSessionId
    && qrAnchor.projectId === input.projectId
    && qrAnchor.scannedByUserId === input.ownerUserId
    && qrAnchor.scannedAt !== null;
  const scannedAtMs = qrAnchor.scannedAt?.getTime() ?? Number.POSITIVE_INFINITY;
  const capturedAtMs = input.capturedAt.getTime();
  const isWithinServerWindow = isBoundToEvidence
    && capturedAtMs >= scannedAtMs
    && capturedAtMs <= qrAnchor.expiresAt.getTime()
    && capturedAtMs - scannedAtMs <= EVIDENCE_ASSURANCE_POLICY.qrAnchorSessionWindowMs;
  return { isValid: isBoundToEvidence, isRevoked: false, isWithinServerWindow };
}

/** Xác thực field session tồn tại, đang hoạt động và thuộc project trước khi cấp hoặc quét QR. */
function assertActiveSessionForProject(fieldSession: FieldSessionRecord | null, projectId: string): asserts fieldSession is FieldSessionRecord {
  if (!fieldSession) throw new ApplicationError('Không tìm thấy phiên thực địa.', 404, 'FIELD_SESSION_NOT_FOUND');
  if (fieldSession.projectId !== projectId) throw new ApplicationError('Phiên thực địa không thuộc dự án này.', 403, 'FIELD_SESSION_FORBIDDEN');
  if (fieldSession.status !== 'ACTIVE') throw new ApplicationError('Phiên thực địa không còn hoạt động.', 409, 'FIELD_SESSION_NOT_ACTIVE');
}
