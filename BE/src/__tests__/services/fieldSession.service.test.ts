import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FieldSessionRecord } from '../../models/fieldSessionModel';
const newAggregateMocks = vi.hoisted(() => ({ active: vi.fn(), verification: vi.fn(), cerf: vi.fn(), intent: vi.fn() }));
vi.mock('../../models/disbursementCreationIntentModel', () => ({ DisbursementCreationIntentMongoModel: { exists: newAggregateMocks.intent } }));
vi.mock('../../models/activeProjectChallengeModel', () => ({ ActiveProjectChallengeModel: { exists: newAggregateMocks.active } }));
vi.mock('../../models/disbursementFieldVerificationModel', () => ({ DisbursementFieldVerificationMongoModel: { exists: newAggregateMocks.verification } }));
vi.mock('../../models/emergencyDisbursementModel', () => ({ EmergencyDisbursementMongoModel: { exists: newAggregateMocks.cerf } }));

const { mockFindSession, mockReplaceTrackPoints, mockFindRecoverableReservations, mockMarkReservationForRelease, mockReleaseSlots, mockChallengeExists, mockFieldReportExists, mockListingExists, mockDisbursementExists } = vi.hoisted(() => ({
  mockFindSession: vi.fn(),
  mockReplaceTrackPoints: vi.fn(),
  mockFindRecoverableReservations: vi.fn(),
  mockMarkReservationForRelease: vi.fn(),
  mockReleaseSlots: vi.fn(),
  mockChallengeExists: vi.fn(),
  mockFieldReportExists: vi.fn(),
  mockListingExists: vi.fn(),
  mockDisbursementExists: vi.fn()
}));

vi.mock('../../models/fieldSessionModel', () => ({
  commitFieldSessionPhotoReservation: vi.fn().mockResolvedValue(true),
  findFieldSessionById: mockFindSession,
  findRecoverableFieldSessionPhotoReservations: mockFindRecoverableReservations,
  markFieldSessionPhotoReservationForRelease: mockMarkReservationForRelease,
  replaceFieldSessionTrackPoints: mockReplaceTrackPoints,
  closeFieldSessionRecord: vi.fn(),
  createFieldSession: vi.fn(),
  releaseFieldSessionPhotoSlots: mockReleaseSlots,
  reserveFieldSessionPhotoSlots: vi.fn()
}));
vi.mock('../../models/projectChallengeModel', () => ({ ProjectChallengeMongoModel: { exists: mockChallengeExists } }));
vi.mock('../../models/auditorFieldReportModel', () => ({ AuditorFieldReportMongoModel: { exists: mockFieldReportExists } }));
vi.mock('../../models/auditorListingVerificationModel', () => ({ AuditorListingVerificationMongoModel: { exists: mockListingExists } }));
vi.mock('../../models/disbursementModel', () => ({ DisbursementMongoModel: { exists: mockDisbursementExists } }));
vi.mock('../../repositories/projectRepository', () => ({ findProjectById: vi.fn() }));

import { appendTrackPoints, findLastGoodFixBefore, reconcilePendingSessionPhotoReleases, releaseSessionPhotos, validateFieldSessionEvidence } from '../../services/fieldSession.service';

/** Tạo phiên tối thiểu cho test thuần service, tránh phụ thuộc Mongo nhưng vẫn giữ đúng shape nghiệp vụ. */
function createSession(overrides: Partial<FieldSessionRecord> = {}): FieldSessionRecord {
  return {
    fieldSessionId: 'session-1',
    auditorUserId: 'auditor-1',
    projectId: 'project-1',
    startedAt: new Date(100_000),
    endedAt: null,
    trackPoints: [],
    status: 'ACTIVE',
    sessionKeyId: 'key-1',
    sessionKeyExpiresAt: new Date(1_000_000),
    maxPhotoCount: 5,
    submittedPhotoCount: 0,
    photoReservations: [],
    trackRevision: 0,
    clockOffsetAtSessionStartMs: 2_000,
    createdAt: new Date(100_000),
    updatedAt: new Date(100_000),
    ...overrides
  };
}

describe('field session service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.values(newAggregateMocks).forEach(mock => mock.mockResolvedValue(null));
    mockReplaceTrackPoints.mockResolvedValue(createSession());
    mockFindRecoverableReservations.mockResolvedValue([]);
    mockMarkReservationForRelease.mockResolvedValue(undefined);
    mockReleaseSlots.mockResolvedValue(undefined);
    mockChallengeExists.mockResolvedValue(null);
    mockFieldReportExists.mockResolvedValue(null);
    mockListingExists.mockResolvedValue(null);
    mockDisbursementExists.mockResolvedValue(null);
  });

  it('aligns the photo timestamp with the persisted session clock offset before enforcing startedAt', async () => {
    mockFindSession.mockResolvedValue(createSession());

    await expect(validateFieldSessionEvidence({ fieldSessionId: 'session-1', auditorUserId: 'auditor-1', projectId: 'project-1', capturedAtMs: 98_000 })).resolves.toMatchObject({ fieldSessionId: 'session-1' });
    await expect(validateFieldSessionEvidence({ fieldSessionId: 'session-1', auditorUserId: 'auditor-1', projectId: 'project-1', capturedAtMs: 97_999 })).rejects.toMatchObject({ errorCode: 'CONSTRAINT_CONFLICT' });
  });

  it('rejects a photo aligned after a closed session even when its client clock appears earlier', async () => {
    mockFindSession.mockResolvedValue(createSession({ status: 'CLOSED', endedAt: new Date(104_000) }));

    await expect(validateFieldSessionEvidence({ fieldSessionId: 'session-1', auditorUserId: 'auditor-1', projectId: 'project-1', capturedAtMs: 102_001 })).rejects.toMatchObject({ errorCode: 'CONSTRAINT_CONFLICT' });
  });

  it('aligns track timestamps and uses only the nearest good GNSS fix for a reachability anchor', async () => {
    const trackPoints = [
      { lat: 21, lng: 105, accuracyMeters: 30, positioningSource: 'GNSS' as const, recordedAt: new Date(102_000) },
      { lat: 21.1, lng: 105.1, accuracyMeters: 2, positioningSource: 'FUSED_UNKNOWN' as const, recordedAt: new Date(103_000) },
      { lat: 21.2, lng: 105.2, accuracyMeters: 70, positioningSource: 'GNSS' as const, recordedAt: new Date(104_000) }
    ];
    mockFindSession.mockResolvedValueOnce(createSession()).mockResolvedValueOnce(createSession({ trackPoints }));

    await appendTrackPoints({ fieldSessionId: 'session-1', auditorUserId: 'auditor-1', trackPoints: [{ lat: 21, lng: 105, accuracyMeters: 20, positioningSource: 'GNSS', recordedAt: new Date(100_000) }] });

    expect(mockReplaceTrackPoints).toHaveBeenCalledWith('session-1', 'auditor-1', [expect.objectContaining({ recordedAt: new Date(102_000) })], 0);
    await expect(findLastGoodFixBefore('session-1', 103_500)).resolves.toEqual(trackPoints[0]);
  });

  it('compacts an oversized track by retaining the best accuracy in each time window instead of dropping the trail tail', async () => {
    mockFindSession.mockResolvedValue(createSession());
    const oversizedTrack = Array.from({ length: 2_001 }, (_, index) => ({
      lat: 21 + index / 100_000,
      lng: 105,
      accuracyMeters: index % 2 === 0 ? 50 : 5,
      positioningSource: 'GNSS' as const,
      recordedAt: new Date(100_000 + index * 1_000)
    }));

    await appendTrackPoints({ fieldSessionId: 'session-1', auditorUserId: 'auditor-1', trackPoints: oversizedTrack });

    const compacted = mockReplaceTrackPoints.mock.calls[0]?.[2] as FieldSessionRecord['trackPoints'];
    expect(compacted).toHaveLength(1_001);
    expect(compacted[0]).toMatchObject({ accuracyMeters: 5 });
    expect(compacted.at(-1)?.recordedAt.getTime()).toBe(100_000 + 2_000 * 1_000 + 2_000);
  });

  it('retries a compare-and-swap conflict and merges the new batch with the refreshed snapshot', async () => {
    const firstSnapshot = createSession({ trackPoints: [{ lat: 21, lng: 105, accuracyMeters: 10, positioningSource: 'GNSS', recordedAt: new Date(100_000) }], trackRevision: 0 });
    const refreshedSnapshot = createSession({ trackPoints: [{ lat: 21, lng: 105, accuracyMeters: 10, positioningSource: 'GNSS', recordedAt: new Date(100_000) }, { lat: 21.1, lng: 105.1, accuracyMeters: 10, positioningSource: 'GNSS', recordedAt: new Date(101_000) }], trackRevision: 1 });
    mockFindSession.mockResolvedValueOnce(firstSnapshot).mockResolvedValueOnce(refreshedSnapshot);
    mockReplaceTrackPoints.mockResolvedValueOnce(null).mockResolvedValueOnce(createSession({ trackRevision: 2 }));

    await appendTrackPoints({ fieldSessionId: 'session-1', auditorUserId: 'auditor-1', trackPoints: [{ lat: 21.2, lng: 105.2, accuracyMeters: 10, positioningSource: 'GNSS', recordedAt: new Date(100_000) }] });

    expect(mockReplaceTrackPoints).toHaveBeenLastCalledWith('session-1', 'auditor-1', expect.arrayContaining([expect.objectContaining({ recordedAt: new Date(101_000) }), expect.objectContaining({ recordedAt: new Date(102_000) })]), 1);
  });

  it('persists the release intent before decrementing quota and recovers a pending reservation exactly once', async () => {
    await releaseSessionPhotos('session-1', 'auditor-1', 2, 'reservation-1');
    expect(mockMarkReservationForRelease).toHaveBeenCalledWith('session-1', 'auditor-1', 2, 'reservation-1');
    expect(mockReleaseSlots).toHaveBeenCalledWith('session-1', 'auditor-1', 2, 'reservation-1');

    mockFindRecoverableReservations.mockResolvedValue([{ fieldSessionId: 'session-1', auditorUserId: 'auditor-1', photoReservations: [{ reservationId: 'reservation-2', photoCount: 1, status: 'RELEASE_PENDING' }, { reservationId: 'committed', photoCount: 1, status: 'HELD' }] }]);
    mockChallengeExists.mockResolvedValueOnce({ _id: 'committed-evidence' });
    await expect(reconcilePendingSessionPhotoReleases()).resolves.toBe(1);
    expect(mockReleaseSlots).toHaveBeenLastCalledWith('session-1', 'auditor-1', 1, 'reservation-2');
  });

  it('recovers a held reservation with no committed evidence after the caller could not persist release intent', async () => {
    mockFindRecoverableReservations.mockResolvedValue([{ fieldSessionId: 'session-1', auditorUserId: 'auditor-1', photoReservations: [{ reservationId: 'uncommitted', photoCount: 2, status: 'HELD' }] }]);

    await expect(reconcilePendingSessionPhotoReleases()).resolves.toBe(1);

    expect(mockMarkReservationForRelease).toHaveBeenCalledWith('session-1', 'auditor-1', 2, 'uncommitted');
    expect(mockReleaseSlots).toHaveBeenCalledWith('session-1', 'auditor-1', 2, 'uncommitted');
  });

  it('retries recovery after the initial release-intent write fails before Mongo applies it', async () => {
    mockMarkReservationForRelease.mockRejectedValueOnce(new Error('Mongo temporarily unavailable'));

    await expect(releaseSessionPhotos('session-1', 'auditor-1', 1, 'retry-after-mark-failure')).rejects.toThrow('Mongo temporarily unavailable');
    expect(mockReleaseSlots).not.toHaveBeenCalled();

    mockFindRecoverableReservations.mockResolvedValue([{ fieldSessionId: 'session-1', auditorUserId: 'auditor-1', photoReservations: [{ reservationId: 'retry-after-mark-failure', photoCount: 1, status: 'HELD' }] }]);
    await expect(reconcilePendingSessionPhotoReleases()).resolves.toBe(1);

    expect(mockReleaseSlots).toHaveBeenCalledWith('session-1', 'auditor-1', 1, 'retry-after-mark-failure');
  });

  it.each(['active', 'verification', 'cerf', 'intent'] as const)('không hoàn quota đã commit ở aggregate %s', async aggregate => {
    newAggregateMocks[aggregate].mockResolvedValue({ _id: 'saved' });
    mockFindRecoverableReservations.mockResolvedValue([{ fieldSessionId: 'session-1', auditorUserId: 'auditor-1', photoReservations: [{ reservationId: 'committed-photo', photoCount: 1, status: 'HELD' }] }]);
    await expect(reconcilePendingSessionPhotoReleases()).resolves.toBe(0);
    expect(newAggregateMocks[aggregate]).toHaveBeenCalledWith({ [`${aggregate === 'cerf' ? 'postAuditPhotos' : aggregate === 'active' ? 'evidencePhotos' : aggregate === 'intent' ? 'payload.evidencePhotos' : 'photos'}.fieldSessionReservationId`]: 'committed-photo' });
    expect(mockMarkReservationForRelease).not.toHaveBeenCalled();
    expect(mockReleaseSlots).not.toHaveBeenCalled();
  });
});
