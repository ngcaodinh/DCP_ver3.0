import { describe, expect, it } from 'vitest';
import { determineAssuranceLevel } from '../../constants/evidenceAssurancePolicy';
import type { ConstraintBundle } from '../../constants/evidenceCapturePolicy';
import type { ProjectGeofenceRecord } from '../../models/projectGeofenceModel';

const geofence = {
  projectId: 'project-1',
  polygon: [{ lat: -0.01, lng: -0.01 }, { lat: -0.01, lng: 0.01 }, { lat: 0.01, lng: 0.01 }, { lat: 0.01, lng: -0.01 }],
  centroid: { lat: 0, lng: 0 },
  radiusMeters: 1_000,
  createdAt: new Date('2026-09-03T00:00:00.000Z'),
  updatedAt: new Date('2026-09-03T00:00:00.000Z')
} satisfies ProjectGeofenceRecord;

/** Tạo constraint GNSS nhỏ để các ca kiểm tập trung vào policy thay vì dữ liệu serialize. */
function gnssConstraint(latitude: number, longitude: number, uncertaintyRadiusMeters = 10): ConstraintBundle {
  return [{ kind: 'GNSS_FIX', capturedAtMs: 1, params: { latitude, longitude }, uncertaintyRadiusMeters }];
}

describe('determineAssuranceLevel', () => {
  it('giữ ảnh không có tọa độ ở L0 thay vì từ chối', () => {
    expect(determineAssuranceLevel({ constraintBundle: [], positioningSource: 'NONE', geofence: null, isLowAccuracyOverride: false })).toMatchObject({ assuranceLevel: 'L0', conflict: null });
  });

  it('giữ bằng chứng không có phiên ở L0 dù vị trí suy ra từ mạng nằm gần geofence', () => {
    expect(determineAssuranceLevel({ constraintBundle: gnssConstraint(0, 0, 500), positioningSource: 'NETWORK_INFERRED', geofence, isLowAccuracyOverride: false, accuracyMeters: 500 })).toMatchObject({ assuranceLevel: 'L0', conflict: null });
  });

  it('chấm L1 cho vị trí suy ra từ mạng trong một phiên hợp lệ', () => {
    expect(determineAssuranceLevel({ constraintBundle: gnssConstraint(0, 0, 500), positioningSource: 'NETWORK_INFERRED', geofence, isLowAccuracyOverride: false, accuracyMeters: 500, fieldSessionId: 'session-1' })).toMatchObject({ assuranceLevel: 'L1', conflict: null });
  });

  it('chấm L2 cho elip khả đạt nằm trọn trong geofence dù ảnh không có GPS', () => {
    const constraints: ConstraintBundle = [{ kind: 'REACHABILITY_ELLIPSE', capturedAtMs: 1, params: { focus1: { lat: 0, lng: 0 }, focus2: { lat: 0, lng: 0.0001 }, majorAxisMeters: 80 }, uncertaintyRadiusMeters: 40 }];
    expect(determineAssuranceLevel({ constraintBundle: constraints, positioningSource: 'NONE', geofence, isLowAccuracyOverride: false, fieldSessionId: 'session-1' })).toMatchObject({ assuranceLevel: 'L2', conflict: null });
  });

  it('chấm L3 khi GNSS tốt có phiên và mốc track trong geofence', () => {
    const constraints: ConstraintBundle = [...gnssConstraint(0, 0, 10), { kind: 'SESSION_TRACK_ANCHOR', capturedAtMs: 1, params: { latitude: 0, longitude: 0 }, uncertaintyRadiusMeters: 10 }];
    expect(determineAssuranceLevel({ constraintBundle: constraints, positioningSource: 'GNSS', geofence, isLowAccuracyOverride: false, fieldSessionId: 'session-1', accuracyMeters: 10 })).toMatchObject({ assuranceLevel: 'L3', conflict: null });
  });

  it('hạ ảnh dùng van thoát khỏi L3 dù vị trí đang nằm trong geofence', () => {
    const constraints: ConstraintBundle = [...gnssConstraint(0, 0, 10), { kind: 'SESSION_TRACK_ANCHOR', capturedAtMs: 1, params: { latitude: 0, longitude: 0 }, uncertaintyRadiusMeters: 10 }];
    expect(determineAssuranceLevel({ constraintBundle: constraints, positioningSource: 'GNSS', geofence, isLowAccuracyOverride: true, fieldSessionId: 'session-1', accuracyMeters: 10 })).toMatchObject({ assuranceLevel: 'L2', conflict: null });
  });

  it('hạ đúng một bậc khi đồng hồ lệch lớn nhưng vẫn giữ ảnh để kiểm tra', () => {
    const constraints: ConstraintBundle = [...gnssConstraint(0, 0, 10), { kind: 'SESSION_TRACK_ANCHOR', capturedAtMs: 1, params: { latitude: 0, longitude: 0 }, uncertaintyRadiusMeters: 10 }];
    expect(determineAssuranceLevel({ constraintBundle: constraints, positioningSource: 'GNSS', geofence, isLowAccuracyOverride: false, fieldSessionId: 'session-1', accuracyMeters: 10, isClockSkewDegraded: true })).toMatchObject({ assuranceLevel: 'L2', conflict: null });
  });

  it('hạ về L1 khi thời điểm GNSS không khớp thời điểm ảnh', () => {
    const constraints: ConstraintBundle = [...gnssConstraint(0, 0, 10), { kind: 'SESSION_TRACK_ANCHOR', capturedAtMs: 1, params: { latitude: 0, longitude: 0 }, uncertaintyRadiusMeters: 10 }];
    expect(determineAssuranceLevel({ constraintBundle: constraints, positioningSource: 'GNSS', geofence, isLowAccuracyOverride: false, fieldSessionId: 'session-1', accuracyMeters: 10, isGeolocationTimestampDegraded: true })).toMatchObject({ assuranceLevel: 'L1', conflict: null });
  });

  it('bật CONSTRAINT_CONFLICT khi hai vùng ràng buộc không giao nhau', () => {
    const constraints: ConstraintBundle = [...gnssConstraint(0, 0, 10), ...gnssConstraint(0.1, 0.1, 10)];
    expect(determineAssuranceLevel({ constraintBundle: constraints, positioningSource: 'GNSS', geofence, isLowAccuracyOverride: false })).toMatchObject({ assuranceLevel: null, conflict: 'CONSTRAINT_CONFLICT' });
  });

  it('bật CONSTRAINT_CONFLICT khi tọa độ ảnh nằm ngoài elip khả đạt dù vẫn lọt vào vòng bao elip', () => {
    const constraints: ConstraintBundle = [
      ...gnssConstraint(0.018, 0.009, 10),
      { kind: 'REACHABILITY_ELLIPSE', capturedAtMs: 1, params: { focus1: { lat: 0, lng: 0 }, focus2: { lat: 0, lng: 0.018 }, majorAxisMeters: 2_520 }, uncertaintyRadiusMeters: 1_260 }
    ];
    expect(determineAssuranceLevel({ constraintBundle: constraints, positioningSource: 'GNSS', geofence, isLowAccuracyOverride: false })).toMatchObject({ assuranceLevel: null, conflict: 'CONSTRAINT_CONFLICT' });
  });
});
