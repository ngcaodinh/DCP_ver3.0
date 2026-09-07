import { describe, expect, it } from 'vitest';
import { AuditorFieldReportMongoModel } from '../../models/auditorFieldReportModel';
import { AuditorListingVerificationMongoModel } from '../../models/auditorListingVerificationModel';
import { DisbursementMongoModel } from '../../models/disbursementModel';
import { ProjectChallengeMongoModel } from '../../models/projectChallengeModel';

const capturedAt = new Date('2026-09-03T10:00:00.000Z');
const l0Photo = {
  cid: 'bafy-test', contentSha256: 'a'.repeat(64), fileName: 'capture.jpg', mimeType: 'image/jpeg' as const,
  gps: null, accuracyMeters: null, positioningSource: 'NONE' as const, fieldSessionId: null, constraintBundle: [], sensorWindow: [],
  assuranceLevel: 'L0' as const, assuranceConflict: null, uncertaintyRadiusMeters: 0, geolocationTimestampDeltaMs: 0,
  isLowAccuracyOverride: false, lowAccuracyOverride: false, overrideUnlockedAfterMs: null, lowAccuracyReason: null,
  capturedAt, capturedAtClient: capturedAt, geolocationTimestamp: capturedAt.toISOString(), clockSkewSeconds: 0
};

/** Xác nhận mọi schema strict của bốn luồng vẫn nhận đúng ảnh L0 thay vì loại field gps=null. */
describe('evidence photo schemas accept nullable GPS', () => {
  it.each([
    ['project challenge', new ProjectChallengeMongoModel({ evidencePhotos: [l0Photo] }), 'evidencePhotos.0.gps'],
    ['auditor field report', new AuditorFieldReportMongoModel({ photos: [l0Photo] }), 'photos.0.gps'],
    ['auditor listing verification', new AuditorListingVerificationMongoModel({ photos: [l0Photo] }), 'photos.0.gps'],
    ['disbursement', new DisbursementMongoModel({ evidencePhotos: [l0Photo] }), 'evidencePhotos.0.gps']
  ] as const)('allows gps=null in %s schema', (_name, document, gpsPath) => {
    expect(document.validateSync()?.errors[gpsPath]).toBeUndefined();
  });
});
