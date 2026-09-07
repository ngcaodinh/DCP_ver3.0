import { EVIDENCE_ASSURANCE_POLICY } from '../constants/evidenceAssurancePolicy';
import type { EvidenceConstraint } from '../constants/evidenceCapturePolicy';
import type { FieldTrackPoint } from '../models/fieldSessionModel';
import { haversineDistance } from '../utils/geoDistance';
import { findFirstGoodFixAfter, findFirstGoodFixAfterInTrack, findLastGoodFixBefore, findLastGoodFixBeforeInTrack } from './fieldSession.service';

/** Dựng elip (hoặc vòng tròn suy biến) khả đạt từ hai mốc GNSS của phiên thực địa. */
export async function buildReachabilityEllipse(input: {
  sessionId: string;
  capturedAtMs: number;
  maximumSpeedMetersPerSecond?: number;
  trackPoints?: FieldTrackPoint[];
}): Promise<EvidenceConstraint | null> {
  const maximumSpeedMetersPerSecond = input.maximumSpeedMetersPerSecond ?? EVIDENCE_ASSURANCE_POLICY.maximumWalkingSpeedMetersPerSecond;
  const before = input.trackPoints
    ? findLastGoodFixBeforeInTrack(input.trackPoints, input.capturedAtMs)
    : await findLastGoodFixBefore(input.sessionId, input.capturedAtMs);
  if (!before) return null;
  const after = input.trackPoints
    ? findFirstGoodFixAfterInTrack(input.trackPoints, input.capturedAtMs)
    : await findFirstGoodFixAfter(input.sessionId, input.capturedAtMs);
  const focus1 = { lat: before.lat, lng: before.lng };
  if (!after || after.recordedAt.getTime() === before.recordedAt.getTime()) {
    const majorAxisMeters = Math.max(0, maximumSpeedMetersPerSecond * ((input.capturedAtMs - before.recordedAt.getTime()) / 1000)) + before.accuracyMeters;
    return {
      kind: 'REACHABILITY_ELLIPSE',
      capturedAtMs: input.capturedAtMs,
      params: { focus1, majorAxisMeters, isDegenerateCircle: true, anchorUncertaintyMeters: before.accuracyMeters, isInfeasible: false },
      uncertaintyRadiusMeters: majorAxisMeters
    };
  }
  const focus2 = { lat: after.lat, lng: after.lng };
  const availableTravelMeters = Math.max(0, maximumSpeedMetersPerSecond * ((after.recordedAt.getTime() - before.recordedAt.getTime()) / 1000));
  // Elip không thể có trục lớn ngắn hơn khoảng cách hai tiêu điểm; track vi phạm được giữ làm constraint để chấm conflict.
  const anchorUncertaintyMeters = before.accuracyMeters + after.accuracyMeters;
  const majorAxisMeters = availableTravelMeters + anchorUncertaintyMeters;
  const isInfeasible = haversineDistance(focus1, focus2) > majorAxisMeters;
  return {
    kind: 'REACHABILITY_ELLIPSE',
    capturedAtMs: input.capturedAtMs,
    params: { focus1, focus2, majorAxisMeters, isDegenerateCircle: false, anchorUncertaintyMeters, isInfeasible },
    uncertaintyRadiusMeters: majorAxisMeters / 2
  };
}
