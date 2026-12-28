import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockFindByHash, mockUnpin, mockUpload, mockFindGeofence, mockValidateFieldSessionEvidence, mockReserveSessionPhotos, mockReleaseSessionPhotos, mockBuildReachabilityEllipse, mockRecordTelemetry, mockValidateQrAnchorScan } = vi.hoisted(() => ({ mockFindByHash: vi.fn(), mockUnpin: vi.fn(), mockUpload: vi.fn(), mockFindGeofence: vi.fn(), mockValidateFieldSessionEvidence: vi.fn(), mockReserveSessionPhotos: vi.fn(), mockReleaseSessionPhotos: vi.fn(), mockBuildReachabilityEllipse: vi.fn(), mockRecordTelemetry: vi.fn(), mockValidateQrAnchorScan: vi.fn() }));
vi.mock('../../repositories/evidencePhotoRegistryRepository', () => ({ findEvidencePhotoRegistryBySha256FromRepository: mockFindByHash }));
vi.mock('../../services/projectService', () => ({ unpinProjectEvidenceCidFromPinataWithRetry: mockUnpin, uploadProjectEvidenceFileToPinataWithRetry: mockUpload }));
vi.mock('../../models/projectGeofenceModel', () => ({ findGeofenceByProjectId: mockFindGeofence }));
vi.mock('../../services/fieldSession.service', () => ({ validateFieldSessionEvidence: mockValidateFieldSessionEvidence, reserveSessionPhotos: mockReserveSessionPhotos, releaseSessionPhotos: mockReleaseSessionPhotos, findLastGoodFixBeforeInTrack: vi.fn() }));
vi.mock('../../services/reachabilityConstraint.service', () => ({ buildReachabilityEllipse: mockBuildReachabilityEllipse }));
vi.mock('../../services/evidenceAssuranceTelemetry.service', () => ({ recordEvidenceAssuranceTelemetry: mockRecordTelemetry }));
vi.mock('../../services/qrAnchorWindow.service', () => ({ validateQrAnchorScanForEvidence: mockValidateQrAnchorScan }));

import { cleanupCapturedEvidencePhotos, processCapturedEvidencePhotos } from '../../services/evidencePhotoCapture.service';

const submittedAt = new Date('2026-08-20T10:00:00.000Z');
const validJpegBase64 = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xdb]), Buffer.alloc(1020)]).toString('base64');
const validJpegBase64Variant = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xdb]), Buffer.alloc(1019), Buffer.from([1])]).toString('base64');
const photo = { fileName: 'capture-1.jpg', mimeType: 'image/jpeg' as const, contentBase64: validJpegBase64, gps: { latitude: 21, longitude: 105 }, accuracyMeters: 20, capturedAtClient: submittedAt.toISOString(), geolocationTimestamp: submittedAt.toISOString(), lowAccuracyOverride: false, overrideUnlockedAfterMs: null, lowAccuracyReason: null };

/** Tạo snapshot session thật tối thiểu để test kiểm tra clock, quota và track trên cùng shape service. */
function sessionSnapshot(clockOffsetAtSessionStartMs = 0): { fieldSessionId: string; auditorUserId: string; projectId: string; startedAt: Date; endedAt: null; trackPoints: never[]; trackRevision: number; status: 'ACTIVE'; sessionKeyId: string; sessionKeyExpiresAt: Date; maxPhotoCount: number; submittedPhotoCount: number; photoReservations: never[]; clockOffsetAtSessionStartMs: number; createdAt: Date; updatedAt: Date } {
  const startedAt = new Date(submittedAt.getTime() - 72 * 60 * 60 * 1000);
  return { fieldSessionId: 'field-session-1', auditorUserId: 'auditor-1', projectId: 'project-1', startedAt, endedAt: null, trackPoints: [], trackRevision: 0, status: 'ACTIVE', sessionKeyId: 'key-1', sessionKeyExpiresAt: new Date(startedAt.getTime() + 72 * 60 * 60 * 1000), maxPhotoCount: 5, submittedPhotoCount: 0, photoReservations: [], clockOffsetAtSessionStartMs, createdAt: startedAt, updatedAt: submittedAt };
}

describe('processCapturedEvidencePhotos', () => {
  beforeEach(() => { vi.clearAllMocks(); mockFindByHash.mockResolvedValue(null); mockFindGeofence.mockResolvedValue(null); mockValidateFieldSessionEvidence.mockResolvedValue(sessionSnapshot()); mockReserveSessionPhotos.mockResolvedValue(undefined); mockReleaseSessionPhotos.mockResolvedValue(undefined); mockBuildReachabilityEllipse.mockResolvedValue(null); mockRecordTelemetry.mockResolvedValue(undefined); mockValidateQrAnchorScan.mockResolvedValue({ isValid: false, isRevoked: false, isWithinServerWindow: false }); mockUpload.mockResolvedValue({ cid: 'bafy-photo', fileName: photo.fileName, mimeType: photo.mimeType }); });

  it('pins a valid JPEG and returns normalized metadata without raw image content', async () => {
    const evidencePhotos = await processCapturedEvidencePhotos({ photos: [photo], module: 'PROJECT_CHALLENGE', ownerUserId: 'auditor-1', clientSubmittedAt: submittedAt.toISOString(), serverReceivedAt: submittedAt });

    expect(evidencePhotos).toMatchObject([{ cid: 'bafy-photo', accuracyMeters: 20, contentSha256: expect.any(String) }]);
    expect(evidencePhotos[0]).not.toHaveProperty('contentBase64');
  });

  it('accepts an L0 camera photo without GPS or accuracy metadata', async () => {
    const evidencePhotos = await processCapturedEvidencePhotos({ photos: [{ ...photo, gps: null, accuracyMeters: null, positioningSource: 'NONE' }], module: 'PROJECT_CHALLENGE', ownerUserId: 'auditor-1', clientSubmittedAt: submittedAt.toISOString(), serverReceivedAt: submittedAt });

    expect(evidencePhotos).toMatchObject([{ gps: null, accuracyMeters: null, positioningSource: 'NONE', assuranceLevel: 'L0' }]);
  });

  it('rejects duplicate registry evidence before invoking Pinata', async () => {
    mockFindByHash.mockResolvedValue({ contentSha256: 'existing' });
    await expect(processCapturedEvidencePhotos({ photos: [photo], module: 'PROJECT_CHALLENGE', ownerUserId: 'auditor-1', clientSubmittedAt: submittedAt.toISOString(), serverReceivedAt: submittedAt })).rejects.toMatchObject({ errorCode: 'DUPLICATE_EVIDENCE_PHOTO', statusCode: 409 });
    expect(mockUpload).not.toHaveBeenCalled();
  });

  it('rejects expired, malformed and undersized camera evidence', async () => {
    await expect(processCapturedEvidencePhotos({ photos: [{ ...photo, capturedAtClient: new Date(submittedAt.getTime() - 61 * 60 * 1000).toISOString() }], module: 'PROJECT_CHALLENGE', ownerUserId: 'auditor-1', clientSubmittedAt: submittedAt.toISOString(), serverReceivedAt: submittedAt })).rejects.toMatchObject({ errorCode: 'CAPTURE_EXPIRED' });
    await expect(processCapturedEvidencePhotos({ photos: [{ ...photo, contentBase64: '/9j/2w==' }], module: 'PROJECT_CHALLENGE', ownerUserId: 'auditor-1', clientSubmittedAt: submittedAt.toISOString(), serverReceivedAt: submittedAt })).rejects.toMatchObject({ errorCode: 'VALIDATION_ERROR' });
    await expect(processCapturedEvidencePhotos({ photos: [{ ...photo, contentBase64: 'data:image/jpeg;base64,/9j/2w==' }], module: 'PROJECT_CHALLENGE', ownerUserId: 'auditor-1', clientSubmittedAt: submittedAt.toISOString(), serverReceivedAt: submittedAt })).rejects.toMatchObject({ errorCode: 'VALIDATION_ERROR' });
  });

  it('requires a bounded and time-unlocked low-accuracy override', async () => {
    await expect(processCapturedEvidencePhotos({ photos: [{ ...photo, accuracyMeters: 150, lowAccuracyOverride: true, overrideUnlockedAfterMs: 44_999, lowAccuracyReason: 'Khu vực hiện trường có vật cản làm tín hiệu GPS suy giảm.' }], module: 'PROJECT_CHALLENGE', ownerUserId: 'auditor-1', clientSubmittedAt: submittedAt.toISOString(), serverReceivedAt: submittedAt })).rejects.toMatchObject({ errorCode: 'VALIDATION_ERROR' });
    await expect(processCapturedEvidencePhotos({ photos: [{ ...photo, accuracyMeters: 2_001, lowAccuracyOverride: true, overrideUnlockedAfterMs: 45_000, lowAccuracyReason: 'Khu vực hiện trường có vật cản làm tín hiệu GPS suy giảm.' }], module: 'PROJECT_CHALLENGE', ownerUserId: 'auditor-1', clientSubmittedAt: submittedAt.toISOString(), serverReceivedAt: submittedAt })).rejects.toMatchObject({ errorCode: 'VALIDATION_ERROR' });
  });

  it('only extends the 72-hour submission window for a server-validated field session', async () => {
    const ageHours = (hours: number): string => new Date(submittedAt.getTime() - hours * 60 * 60 * 1000).toISOString();
    const sessionPhoto = { ...photo, fieldSessionId: 'field-session-1', capturedAtClient: ageHours(70) };
    await expect(processCapturedEvidencePhotos({ photos: [sessionPhoto], module: 'AUDITOR_FIELD_REPORT', ownerUserId: 'auditor-1', projectId: 'project-1', clientSubmittedAt: submittedAt.toISOString(), serverReceivedAt: submittedAt })).resolves.toHaveLength(1);
    expect(mockValidateFieldSessionEvidence).toHaveBeenCalledWith(expect.objectContaining({ fieldSessionId: 'field-session-1', projectId: 'project-1' }));

    await expect(processCapturedEvidencePhotos({ photos: [{ ...sessionPhoto, capturedAtClient: ageHours(80) }], module: 'AUDITOR_FIELD_REPORT', ownerUserId: 'auditor-1', projectId: 'project-1', clientSubmittedAt: submittedAt.toISOString(), serverReceivedAt: submittedAt })).rejects.toMatchObject({ errorCode: 'CAPTURE_EXPIRED' });
    await expect(processCapturedEvidencePhotos({ photos: [{ ...photo, capturedAtClient: ageHours(2) }], module: 'AUDITOR_FIELD_REPORT', ownerUserId: 'auditor-1', projectId: 'project-1', clientSubmittedAt: submittedAt.toISOString(), serverReceivedAt: submittedAt })).rejects.toMatchObject({ errorCode: 'CAPTURE_EXPIRED' });
  });

  it('rejects a declared QR anchor without a valid, fresh server scan before uploading', async () => {
    const sessionPhoto = { ...photo, fieldSessionId: 'field-session-1', qrAnchorWindowId: 'c0af126e-c30b-4f7e-8996-6420d5bb6bd8' };

    await expect(processCapturedEvidencePhotos({ photos: [sessionPhoto], module: 'AUDITOR_FIELD_REPORT', ownerUserId: 'auditor-1', projectId: 'project-1', clientSubmittedAt: submittedAt.toISOString(), serverReceivedAt: submittedAt })).rejects.toMatchObject({ errorCode: 'CONSTRAINT_CONFLICT' });
    expect(mockValidateQrAnchorScan).toHaveBeenCalledWith(expect.objectContaining({ qrAnchorWindowId: sessionPhoto.qrAnchorWindowId }));
    expect(mockUpload).not.toHaveBeenCalled();
  });

  it('uses the session-aligned timestamp so a device twenty minutes fast can submit a new session photo', async () => {
    mockValidateFieldSessionEvidence.mockResolvedValue(sessionSnapshot(-20 * 60 * 1000));
    const fastDevicePhoto = { ...photo, fieldSessionId: 'field-session-1', capturedAtClient: new Date(submittedAt.getTime() + 20 * 60 * 1000).toISOString() };

    await expect(processCapturedEvidencePhotos({ photos: [fastDevicePhoto], module: 'AUDITOR_FIELD_REPORT', ownerUserId: 'auditor-1', projectId: 'project-1', clientSubmittedAt: submittedAt.toISOString(), serverReceivedAt: submittedAt })).resolves.toMatchObject([{ capturedAt: submittedAt }]);
  });

  it('uses the submission clock context for non-session photos without extending their one-hour window', async () => {
    const fastClockPhoto = { ...photo, capturedAtClient: new Date(submittedAt.getTime() + 20 * 60 * 1000).toISOString() };
    await expect(processCapturedEvidencePhotos({ photos: [fastClockPhoto], module: 'PROJECT_CHALLENGE', ownerUserId: 'auditor-1', clientSubmittedAt: fastClockPhoto.capturedAtClient, serverReceivedAt: submittedAt })).resolves.toHaveLength(1);
    await expect(processCapturedEvidencePhotos({ photos: [{ ...fastClockPhoto, capturedAtClient: new Date(submittedAt.getTime() - 39 * 60 * 1000).toISOString() }], module: 'PROJECT_CHALLENGE', ownerUserId: 'auditor-1', clientSubmittedAt: fastClockPhoto.capturedAtClient, serverReceivedAt: submittedAt })).resolves.toHaveLength(1);
    await expect(processCapturedEvidencePhotos({ photos: [{ ...fastClockPhoto, capturedAtClient: new Date(submittedAt.getTime() - 41 * 60 * 1000).toISOString() }], module: 'PROJECT_CHALLENGE', ownerUserId: 'auditor-1', clientSubmittedAt: fastClockPhoto.capturedAtClient, serverReceivedAt: submittedAt })).rejects.toMatchObject({ errorCode: 'CAPTURE_EXPIRED' });
  });

  it('releases only reservations that succeeded when a later session reservation rejects', async () => {
    mockReserveSessionPhotos.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('quota full'));
    const secondSessionPhoto = { ...photo, fileName: 'capture-2.jpg', contentBase64: validJpegBase64Variant, fieldSessionId: 'field-session-2' };

    await expect(processCapturedEvidencePhotos({ photos: [{ ...photo, fieldSessionId: 'field-session-1' }, secondSessionPhoto], module: 'AUDITOR_FIELD_REPORT', ownerUserId: 'auditor-1', projectId: 'project-1', clientSubmittedAt: submittedAt.toISOString(), serverReceivedAt: submittedAt })).rejects.toThrow('quota full');

    expect(mockReleaseSessionPhotos).toHaveBeenCalledTimes(1);
    expect(mockReleaseSessionPhotos).toHaveBeenCalledWith('field-session-1', 'auditor-1', 1, mockReserveSessionPhotos.mock.calls[0]?.[3]);
  });

  it('cleans up already-uploaded photos when a later Pinata upload fails', async () => {
    mockUpload.mockResolvedValueOnce({ cid: 'bafy-photo-1', fileName: photo.fileName, mimeType: photo.mimeType });
    mockUpload.mockRejectedValueOnce(new Error('Pinata timeout'));
    mockUpload.mockRejectedValueOnce(new Error('Pinata timeout'));

    await expect(processCapturedEvidencePhotos({ photos: [photo, { ...photo, fileName: 'capture-2.jpg', contentBase64: validJpegBase64Variant }], module: 'PROJECT_CHALLENGE', ownerUserId: 'auditor-1', clientSubmittedAt: submittedAt.toISOString(), serverReceivedAt: submittedAt })).rejects.toThrow('Pinata timeout');
    expect(mockUnpin).toHaveBeenCalledWith('bafy-photo-1');
  });

  it('keeps a CID when its content hash is already registered', async () => {
    mockFindByHash.mockResolvedValue({ contentSha256: 'hash-1', cid: 'bafy-photo-1' });

    await cleanupCapturedEvidencePhotos([{ cid: 'bafy-photo-1', contentSha256: 'hash-1' }]);

    expect(mockUnpin).not.toHaveBeenCalled();
  });
});
