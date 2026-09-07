import { readPositiveNumber, type ConstraintBundle, type EvidenceConstraint, type PositioningSource } from './evidenceCapturePolicy';
import type { ProjectGeofenceRecord } from '../models/projectGeofenceModel';
import { ellipseBoundingRadiusMeters, haversineDistance, isCircleInsidePolygon, isEllipseInsidePolygon, isPointInsideReachabilityEllipse } from '../utils/geoDistance';

export type AssuranceLevel = 'L0' | 'L1' | 'L2' | 'L3' | 'L4';
export type AssuranceConflict = 'CONSTRAINT_CONFLICT';

export const ASSURANCE_SEVERITY: Record<AssuranceLevel, number> = {
  L0: 0,
  L1: 1,
  L2: 2,
  L3: 3,
  L4: 4
};

export const EVIDENCE_ASSURANCE_POLICY = {
  l3MaxAccuracyMeters: readPositiveNumber('EVIDENCE_ASSURANCE_L3_MAX_ACCURACY_METERS', 30),
  l2MaxUncertaintyRadiusMeters: readPositiveNumber('EVIDENCE_ASSURANCE_L2_MAX_UNCERTAINTY_METERS', 150),
  clockSkewDegradeMs: readPositiveNumber('EVIDENCE_ASSURANCE_CLOCK_SKEW_DEGRADE_MS', 5 * 60 * 1000),
  maximumWalkingSpeedMetersPerSecond: readPositiveNumber('EVIDENCE_ASSURANCE_MAX_WALKING_SPEED_MPS', 1.4),
  postHocMaximumAttempts: readPositiveNumber('EVIDENCE_POSTHOC_MAX_ATTEMPTS', 3),
  postHocRetryDelayMs: readPositiveNumber('EVIDENCE_POSTHOC_RETRY_DELAY_MS', 5 * 60 * 1000),
  qrAnchorSessionWindowMs: readPositiveNumber('EVIDENCE_QR_ANCHOR_SESSION_WINDOW_MS', 10 * 60 * 1000),
  shadowMode: process.env.EVIDENCE_ASSURANCE_SHADOW_MODE !== 'false'
} as const;

export interface ConstraintIntersection {
  containedInGeofence: boolean;
  uncertaintyRadiusMeters: number;
  isEmpty: boolean;
}

interface ConstraintDisk {
  latitude: number;
  longitude: number;
  radiusMeters: number;
  containedInGeofence: boolean;
}

export interface QrAnchorScan {
  isValid: boolean;
  isRevoked: boolean;
  isWithinServerWindow: boolean;
}

export interface AssuranceResult {
  assuranceLevel: AssuranceLevel | null;
  uncertaintyRadiusMeters: number;
  conflict: AssuranceConflict | null;
}

/** Chấm mức bảo chứng thuần từ các dữ kiện đã lưu; hàm không có I/O để test và hậu kiểm dùng cùng một luật. */
export function determineAssuranceLevel(input: {
  constraintBundle: ConstraintBundle;
  positioningSource: PositioningSource;
  geofence: ProjectGeofenceRecord | null;
  isLowAccuracyOverride: boolean;
  fieldSessionId?: string | null;
  accuracyMeters?: number | null;
  qrAnchorScan?: QrAnchorScan | null;
  isClockSkewDegraded?: boolean;
  isGeolocationTimestampDegraded?: boolean;
}): AssuranceResult {
  const intersection = intersectConstraints(input.constraintBundle, input.geofence);
  if (intersection.isEmpty) {
    return { assuranceLevel: null, uncertaintyRadiusMeters: intersection.uncertaintyRadiusMeters, conflict: 'CONSTRAINT_CONFLICT' };
  }

  if (!input.fieldSessionId) return { assuranceLevel: 'L0', uncertaintyRadiusMeters: intersection.uncertaintyRadiusMeters, conflict: null };

  const hasReachability = input.constraintBundle.some(constraint => constraint.kind === 'REACHABILITY_ELLIPSE');
  const hasSessionAnchor = input.constraintBundle.some(constraint => constraint.kind === 'SESSION_TRACK_ANCHOR');
  const hasValidQrAnchor = Boolean(
    input.qrAnchorScan?.isValid
    && !input.qrAnchorScan.isRevoked
    && input.qrAnchorScan.isWithinServerWindow
    && input.fieldSessionId
    && hasReachability
    && intersection.containedInGeofence
  );
  if (hasValidQrAnchor) return applyAssuranceDegradation('L4', intersection.uncertaintyRadiusMeters, input);

  if (
    input.positioningSource === 'GNSS'
    && !input.isLowAccuracyOverride
    && (input.accuracyMeters ?? Number.POSITIVE_INFINITY) <= EVIDENCE_ASSURANCE_POLICY.l3MaxAccuracyMeters
    && input.fieldSessionId
    && hasSessionAnchor
    && intersection.containedInGeofence
  ) return applyAssuranceDegradation('L3', intersection.uncertaintyRadiusMeters, input);

  if (intersection.containedInGeofence && intersection.uncertaintyRadiusMeters <= EVIDENCE_ASSURANCE_POLICY.l2MaxUncertaintyRadiusMeters) {
    return applyAssuranceDegradation('L2', intersection.uncertaintyRadiusMeters, input);
  }
  if (hasReachability || input.positioningSource === 'NETWORK_INFERRED') {
    return applyAssuranceDegradation('L1', intersection.uncertaintyRadiusMeters, input);
  }
  return applyAssuranceDegradation('L0', intersection.uncertaintyRadiusMeters, input);
}

/** Áp dụng hạ mức theo thời gian: fix GPS cũ không thể đóng vai một fix vừa bấm ảnh, dù vẫn được giữ cho audit. */
function applyAssuranceDegradation(
  assuranceLevel: AssuranceLevel,
  uncertaintyRadiusMeters: number,
  input: Pick<Parameters<typeof determineAssuranceLevel>[0], 'isClockSkewDegraded' | 'isGeolocationTimestampDegraded'>
): AssuranceResult {
  const temporallyDegradedLevel = input.isGeolocationTimestampDegraded && assuranceLevel !== 'L0' ? 'L1' : assuranceLevel;
  return applyClockSkewDegradation(temporallyDegradedLevel, uncertaintyRadiusMeters, input.isClockSkewDegraded);
}

/** Hạ đúng một bậc khi đồng hồ lệch lớn, nhưng không biến mâu thuẫn ràng buộc thành mức tin cậy thường. */
function applyClockSkewDegradation(assuranceLevel: AssuranceLevel, uncertaintyRadiusMeters: number, isClockSkewDegraded?: boolean): AssuranceResult {
  const degradedLevel: Record<AssuranceLevel, AssuranceLevel> = { L0: 'L0', L1: 'L0', L2: 'L1', L3: 'L2', L4: 'L3' };
  return {
    assuranceLevel: isClockSkewDegraded ? degradedLevel[assuranceLevel] : assuranceLevel,
    uncertaintyRadiusMeters,
    conflict: null
  };
}

/** Giao các ràng buộc hiện có bằng bao tròn bảo thủ, giữ chữ ký mảng để giai đoạn sau thêm constraint không đổi API. */
export function intersectConstraints(bundle: ConstraintBundle, geofence: ProjectGeofenceRecord | null): ConstraintIntersection {
  if (hasInfeasibleReachabilityEllipse(bundle) || hasGnssFixOutsideReachabilityEllipse(bundle)) {
    return { containedInGeofence: false, uncertaintyRadiusMeters: 0, isEmpty: true };
  }
  const disks = bundle.map(constraint => toConstraintDisk(constraint, geofence)).filter((disk): disk is ConstraintDisk => disk !== null);
  const uncertaintyRadiusMeters = disks.length ? Math.min(...disks.map(disk => disk.radiusMeters)) : 0;
  for (let index = 0; index < disks.length; index += 1) {
    for (let otherIndex = index + 1; otherIndex < disks.length; otherIndex += 1) {
      const current = disks[index];
      const other = disks[otherIndex];
      if (current && other && haversineDistance({ lat: current.latitude, lng: current.longitude }, { lat: other.latitude, lng: other.longitude }) > current.radiusMeters + other.radiusMeters) {
        return { containedInGeofence: false, uncertaintyRadiusMeters, isEmpty: true };
      }
    }
  }
  return {
    // Nếu một ràng buộc đã nằm trọn trong geofence thì giao của nó với mọi ràng buộc khác cũng nằm trong geofence.
    containedInGeofence: disks.some(disk => disk.containedInGeofence),
    uncertaintyRadiusMeters,
    isEmpty: false
  };
}

/** Bảo toàn mâu thuẫn vận tốc sau khi đã cộng sai số mốc, không biến track bất khả thi thành elip hợp lệ. */
function hasInfeasibleReachabilityEllipse(bundle: ConstraintBundle): boolean {
  return bundle.some(constraint => constraint.kind === 'REACHABILITY_ELLIPSE' && constraint.params.isInfeasible === true);
}

/** Bắt mâu thuẫn trực tiếp giữa fix ảnh và elip khả đạt, tránh vòng bao elip che khuất tọa độ bất khả đạt. */
function hasGnssFixOutsideReachabilityEllipse(bundle: ConstraintBundle): boolean {
  const gnssFixes = bundle.filter(constraint => constraint.kind === 'GNSS_FIX');
  const reachabilityEllipses = bundle.filter(constraint => constraint.kind === 'REACHABILITY_ELLIPSE');
  return gnssFixes.some(gnssFix => {
    const latitude = readFiniteNumber(gnssFix.params.latitude);
    const longitude = readFiniteNumber(gnssFix.params.longitude);
    if (latitude === null || longitude === null) return false;
    return reachabilityEllipses.some(ellipse => {
      const focus1 = readCoordinate(ellipse.params.focus1);
      const focus2 = readCoordinate(ellipse.params.focus2);
      const majorAxisMeters = readFiniteNumber(ellipse.params.majorAxisMeters);
      if (!focus1 || majorAxisMeters === null) return false;
      return !isPointInsideReachabilityEllipse({ lat: latitude, lng: longitude }, focus1, focus2, majorAxisMeters);
    });
  });
}

/** Chuẩn hóa ràng buộc giai đoạn 1 thành bao tròn để phép giao không suy diễn độ chính xác vượt quá dữ liệu. */
function toConstraintDisk(constraint: EvidenceConstraint, geofence: ProjectGeofenceRecord | null): ConstraintDisk | null {
  const latitude = readFiniteNumber(constraint.params.latitude);
  const longitude = readFiniteNumber(constraint.params.longitude);
  if (constraint.kind === 'GNSS_FIX' && latitude !== null && longitude !== null) {
    const radiusMeters = Math.max(0, constraint.uncertaintyRadiusMeters);
    return {
      latitude,
      longitude,
      radiusMeters,
      containedInGeofence: Boolean(geofence && isCircleInsidePolygon({ lat: latitude, lng: longitude }, radiusMeters, geofence.polygon))
    };
  }
  if (constraint.kind !== 'REACHABILITY_ELLIPSE') return null;
  const focus1 = readCoordinate(constraint.params.focus1);
  const focus2 = readCoordinate(constraint.params.focus2);
  const majorAxisMeters = readFiniteNumber(constraint.params.majorAxisMeters);
  if (!focus1 || majorAxisMeters === null || majorAxisMeters < 0) return null;
  if (!focus2) {
    return {
      latitude: focus1.lat,
      longitude: focus1.lng,
      radiusMeters: majorAxisMeters,
      containedInGeofence: Boolean(geofence && isCircleInsidePolygon(focus1, majorAxisMeters, geofence.polygon))
    };
  }
  const radiusMeters = ellipseBoundingRadiusMeters(focus1, focus2, majorAxisMeters);
  return {
    latitude: (focus1.lat + focus2.lat) / 2,
    longitude: (focus1.lng + focus2.lng) / 2,
    radiusMeters,
    containedInGeofence: Boolean(geofence && isEllipseInsidePolygon(focus1, focus2, majorAxisMeters, geofence.polygon))
  };
}

/** Đọc số hữu hạn từ payload constraint có schema mở mà không cho NaN đi vào phép hình học. */
function readFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Đọc tọa độ đã được serialize trong params của constraint. */
function readCoordinate(value: unknown): { lat: number; lng: number } | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Record<string, unknown>;
  const lat = readFiniteNumber(candidate.lat);
  const lng = readFiniteNumber(candidate.lng);
  return lat === null || lng === null ? null : { lat, lng };
}
