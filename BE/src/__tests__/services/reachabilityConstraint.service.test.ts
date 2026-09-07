import { describe, expect, it } from 'vitest';
import { determineAssuranceLevel } from '../../constants/evidenceAssurancePolicy';
import { buildReachabilityEllipse } from '../../services/reachabilityConstraint.service';

/** Tạo mốc GNSS nhỏ để kiểm tra hình học trên snapshot, không cần phụ thuộc Mongo. */
function trackPoint(lat: number, lng: number, accuracyMeters: number, recordedAt: number) {
  return { lat, lng, accuracyMeters, positioningSource: 'GNSS' as const, recordedAt: new Date(recordedAt) };
}

describe('reachability constraint', () => {
  it('keeps an impossible track as an explicit conflict instead of widening it into a valid ellipse', async () => {
    const constraint = await buildReachabilityEllipse({
      sessionId: 'session-1',
      capturedAtMs: 500,
      maximumSpeedMetersPerSecond: 1.4,
      trackPoints: [trackPoint(0, 0, 0, 0), trackPoint(0, 0.01, 0, 1_000)]
    });

    expect(constraint?.params).toMatchObject({ isInfeasible: true, majorAxisMeters: 1.4 });
    expect(determineAssuranceLevel({ constraintBundle: constraint ? [constraint] : [], positioningSource: 'NONE', geofence: null, isLowAccuracyOverride: false, fieldSessionId: 'session-1' })).toMatchObject({ assuranceLevel: null, conflict: 'CONSTRAINT_CONFLICT' });
  });

  it('expands reachability with the anchor accuracy instead of claiming a zero-radius location', async () => {
    const constraint = await buildReachabilityEllipse({
      sessionId: 'session-1',
      capturedAtMs: 1_000,
      maximumSpeedMetersPerSecond: 1.4,
      trackPoints: [trackPoint(0, 0, 50, 1_000)]
    });

    expect(constraint).toMatchObject({ params: { isDegenerateCircle: true, majorAxisMeters: 50, anchorUncertaintyMeters: 50 }, uncertaintyRadiusMeters: 50 });
  });
});
