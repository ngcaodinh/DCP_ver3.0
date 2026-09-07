import type { CachedProjectGeofence, CapturedEvidencePhoto, PositioningSource } from '@/app/components/common/evidenceCamera/types';
import { EVIDENCE_CAPTURE_POLICY } from './evidenceCapturePolicy';

export type PreviewAssuranceLevel = 'L0' | 'L1' | 'L2' | 'L3';

/** Bản sao UX rút gọn của policy BE; backend vẫn là nguồn sự thật khi ảnh được nộp. */
export function classifyPositioningSource(position: GeolocationPosition): PositioningSource {
  if (position.coords.accuracy <= 50 && position.coords.altitude !== null) return 'GNSS';
  if (position.coords.accuracy > EVIDENCE_CAPTURE_POLICY.networkInferredAccuracyMeters) return 'NETWORK_INFERRED';
  return 'FUSED_UNKNOWN';
}

/** Hiển thị mức dự kiến không dùng làm cổng chặn, giúp người chụp quyết định có cần chờ thêm tín hiệu. */
export function getPreviewAssuranceLevel(input: Pick<CapturedEvidencePhoto, 'gps' | 'accuracyMeters' | 'positioningSource' | 'fieldSessionId'> & { geofence?: CachedProjectGeofence | null }): PreviewAssuranceLevel {
  const positioningSource = input.positioningSource || (input.gps ? 'FUSED_UNKNOWN' : 'NONE');
  if (!input.gps || positioningSource === 'NONE') return 'L0';
  if (positioningSource === 'NETWORK_INFERRED') return 'L1';
  const isInsideCachedGeofence = Boolean(input.geofence && isPointInsidePolygon({ lat: input.gps.latitude, lng: input.gps.longitude }, input.geofence.polygon));
  if (positioningSource === 'GNSS' && (input.accuracyMeters ?? Number.POSITIVE_INFINITY) <= EVIDENCE_CAPTURE_POLICY.gnssTargetAccuracyMeters && input.fieldSessionId && isInsideCachedGeofence) return 'L3';
  if (isInsideCachedGeofence && (input.accuracyMeters ?? Number.POSITIVE_INFINITY) <= EVIDENCE_CAPTURE_POLICY.l2MaxUncertaintyMeters) return 'L2';
  return 'L1';
}

/** Kiểm tra điểm trong polygon theo ray-casting để preview offline chỉ là UX, backend vẫn chấm kết quả cuối. */
function isPointInsidePolygon(point: { lat: number; lng: number }, polygon: Array<{ lat: number; lng: number }>): boolean {
  let isInside = false;
  for (let current = 0, previous = polygon.length - 1; current < polygon.length; previous = current, current += 1) {
    const currentPoint = polygon[current];
    const previousPoint = polygon[previous];
    if (!currentPoint || !previousPoint) continue;
    const crossesLatitude = (currentPoint.lat > point.lat) !== (previousPoint.lat > point.lat);
    const projectedLongitude = ((previousPoint.lng - currentPoint.lng) * (point.lat - currentPoint.lat)) / (previousPoint.lat - currentPoint.lat) + currentPoint.lng;
    if (crossesLatitude && point.lng < projectedLongitude) isInside = !isInside;
  }
  return isInside;
}
