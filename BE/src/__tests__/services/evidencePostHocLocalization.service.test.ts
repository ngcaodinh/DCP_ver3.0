import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EvidencePostHocLocalizationRecord } from '../../models/evidencePostHocLocalizationModel';
import type { StoredEvidencePhoto } from '../../services/evidencePhotoCapture.service';
const cerfMocks = vi.hoisted(() => ({ find: vi.fn(), update: vi.fn() }));
vi.mock('../../models/emergencyDisbursementModel', () => ({ EmergencyDisbursementMongoModel: { findOne: cerfMocks.find, updateOne: cerfMocks.update } }));

const {
  mockClaimNext,
  mockUpdateJob,
  mockUpsertJob,
  mockFindSession,
  mockFindChallenge,
  mockFindActiveChallenge,
  mockUpdateActiveChallenge,
  mockUpdateChallenge,
  mockFindGeofence,
  mockBuildReachability,
  mockRecordAudit,
  mockRequeueClosedSession,
  mockRecoverStaleJobs,
  mockWaitForSession
} = vi.hoisted(() => ({
  mockClaimNext: vi.fn(),
  mockUpdateJob: vi.fn(),
  mockUpsertJob: vi.fn(),
  mockFindSession: vi.fn(),
  mockFindChallenge: vi.fn(),
  mockFindActiveChallenge: vi.fn(),
  mockUpdateActiveChallenge: vi.fn(),
  mockUpdateChallenge: vi.fn(),
  mockFindGeofence: vi.fn(),
  mockBuildReachability: vi.fn(),
  mockRecordAudit: vi.fn(),
  mockRequeueClosedSession: vi.fn(),
  mockRecoverStaleJobs: vi.fn(),
  mockWaitForSession: vi.fn()
}));

vi.mock('../../models/evidencePostHocLocalizationModel', () => ({
  claimNextEvidencePostHocLocalization: mockClaimNext,
  updateEvidencePostHocLocalization: mockUpdateJob,
  upsertEvidencePostHocLocalization: mockUpsertJob,
  requeuePostHocLocalizationForClosedSession: mockRequeueClosedSession,
  recoverStaleEvidencePostHocLocalizations: mockRecoverStaleJobs,
  waitForEvidencePostHocLocalizationSession: mockWaitForSession
}));
vi.mock('../../models/fieldSessionModel', () => ({ FieldSessionMongoModel: { findOne: mockFindSession } }));
vi.mock('../../models/projectChallengeModel', () => ({ ProjectChallengeMongoModel: { findOne: mockFindChallenge, updateOne: mockUpdateChallenge } }));
vi.mock('../../models/activeProjectChallengeModel', () => ({ ActiveProjectChallengeModel: { findOne: mockFindActiveChallenge, updateOne: mockUpdateActiveChallenge } }));
vi.mock('../../models/auditorFieldReportModel', () => ({ AuditorFieldReportMongoModel: { findOne: vi.fn(), updateOne: vi.fn() } }));
vi.mock('../../models/auditorListingVerificationModel', () => ({ AuditorListingVerificationMongoModel: { findOne: vi.fn(), updateOne: vi.fn() } }));
vi.mock('../../models/disbursementModel', () => ({ DisbursementMongoModel: { findOne: vi.fn(), updateOne: vi.fn() } }));
vi.mock('../../models/projectGeofenceModel', () => ({ findGeofenceByProjectId: mockFindGeofence }));
vi.mock('../../services/reachabilityConstraint.service', () => ({ buildReachabilityEllipse: mockBuildReachability }));
vi.mock('../../services/audit-log.service', () => ({ recordAdminAuditLog: mockRecordAudit }));

import { enqueueEvidencePostHocLocalization, runEvidencePostHocLocalizationBatch } from '../../services/evidencePostHocLocalization.service';

/** Tạo query lean tối giản cho mock Mongoose để test chỉ kiểm tra quy tắc worker. */
function leanQuery<T>(value: T): { lean: () => { exec: () => Promise<T> } } {
  return { lean: () => ({ exec: () => Promise.resolve(value) }) };
}

const job: EvidencePostHocLocalizationRecord = {
  photoContentSha256: 'photo-sha-1',
  module: 'PROJECT_CHALLENGE',
  refId: 'challenge-1',
  projectId: 'project-1',
  fieldSessionId: 'session-1',
  initialAssuranceLevel: 'L0',
  attemptCount: 1,
  lastAttemptAt: new Date('2026-09-03T10:00:00.000Z'),
  nextAttemptAt: null,
  resolvedAssuranceLevel: null,
  status: 'PROCESSING',
  lastError: null,
  createdAt: new Date('2026-09-03T10:00:00.000Z'),
  updatedAt: new Date('2026-09-03T10:00:00.000Z')
};

describe('evidence post-hoc localization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUpdateJob.mockResolvedValue(undefined);
    mockUpdateChallenge.mockReturnValue({ exec: () => Promise.resolve({ acknowledged: true, matchedCount: 1 }) });
    mockRecordAudit.mockResolvedValue(undefined);
  });

  it('queues only L0/L1 photos and never creates a retryable job without a field session', async () => {
    const photos = [
      { contentSha256: 'l0-session', assuranceLevel: 'L0', fieldSessionId: 'session-1' },
      { contentSha256: 'l1-no-session', assuranceLevel: 'L1', fieldSessionId: null },
      { contentSha256: 'l2', assuranceLevel: 'L2', fieldSessionId: 'session-1' }
    ] as unknown as StoredEvidencePhoto[];

    await enqueueEvidencePostHocLocalization({ photos, module: 'PROJECT_CHALLENGE', refId: 'challenge-1', projectId: 'project-1' });

    expect(mockUpsertJob).toHaveBeenCalledTimes(2);
    expect(mockUpsertJob).toHaveBeenCalledWith(expect.objectContaining({ photoContentSha256: 'l0-session', status: 'PENDING' }));
    expect(mockUpsertJob).toHaveBeenCalledWith(expect.objectContaining({ photoContentSha256: 'l1-no-session', status: 'NO_IMPROVEMENT' }));
  });

  it.each(['listing', 'active', 'cerf'])('upgrades an L0 %s photo to L2 and audits as SYSTEM', async scope => {
    mockClaimNext.mockResolvedValueOnce({ ...job, ...(scope === 'cerf' ? { module: 'CERF_POST_AUDIT' } : {}) }).mockResolvedValueOnce(null);
    mockFindSession.mockReturnValue(leanQuery({ fieldSessionId: 'session-1', status: 'CLOSED' }));
    mockFindChallenge.mockReturnValue(leanQuery({
      evidencePhotos: [{ contentSha256: 'photo-sha-1', capturedAt: new Date('2026-09-03T09:58:00.000Z'), accuracyMeters: null, positioningSource: 'NONE', fieldSessionId: 'session-1', constraintBundle: [] }]
    }));
    if (scope === 'active') {
      mockFindActiveChallenge.mockReturnValue(mockFindChallenge());
      mockFindChallenge.mockReturnValue(leanQuery(null));
      mockUpdateChallenge.mockReturnValue({ exec: async () => ({ matchedCount: 0 }) });
      mockUpdateActiveChallenge.mockReturnValue({ exec: async () => ({ matchedCount: 1 }) });
    }
    if (scope === 'cerf') {
      const record = await mockFindChallenge().lean().exec();
      cerfMocks.find.mockReturnValue(leanQuery({ postAuditPhotos: record.evidencePhotos }));
      cerfMocks.update.mockReturnValue({ exec: async () => ({ matchedCount: 1 }) });
    }
    mockFindGeofence.mockResolvedValue({
      projectId: 'project-1',
      polygon: [{ lat: 20.99, lng: 104.99 }, { lat: 20.99, lng: 105.01 }, { lat: 21.01, lng: 105.01 }, { lat: 21.01, lng: 104.99 }],
      centroid: { lat: 21, lng: 105 },
      radiusMeters: 500
    });
    mockBuildReachability.mockResolvedValue({
      kind: 'REACHABILITY_ELLIPSE',
      capturedAtMs: new Date('2026-09-03T09:58:00.000Z').getTime(),
      params: { focus1: { lat: 21, lng: 105 }, majorAxisMeters: 100, isDegenerateCircle: true },
      uncertaintyRadiusMeters: 100
    });

    await expect(runEvidencePostHocLocalizationBatch()).resolves.toEqual({ processed: 1, resolved: 1 });

    expect(scope === 'cerf' ? cerfMocks.update : scope === 'active' ? mockUpdateActiveChallenge : mockUpdateChallenge).toHaveBeenCalledWith(
      scope === 'cerf' ? { emergencyRequestId: 'challenge-1' } : { challengeId: 'challenge-1' },
      expect.objectContaining({ $set: expect.objectContaining({ [`${scope === 'cerf' ? 'postAuditPhotos' : 'evidencePhotos'}.$[photo].assuranceLevel`]: 'L2' }) }),
      { arrayFilters: [{ 'photo.contentSha256': 'photo-sha-1' }] }
    );
    expect(mockUpdateJob).toHaveBeenCalledWith('photo-sha-1', expect.objectContaining({ status: 'RESOLVED', resolvedAssuranceLevel: 'L2' }));
    expect(mockRecordAudit).toHaveBeenCalledWith(expect.objectContaining({
      actorType: 'SYSTEM',
      actionType: 'EVIDENCE_POSTHOC_LOCALIZATION_RESOLVED',
      targetId: 'photo-sha-1',
      context: expect.objectContaining({ initialAssuranceLevel: 'L0', resolvedAssuranceLevel: 'L2' })
    }));
  });

  it('waits for a field session to close without consuming retry attempts repeatedly', async () => {
    mockClaimNext.mockResolvedValueOnce(job).mockResolvedValueOnce(null);
    mockFindSession.mockReturnValue(leanQuery({ fieldSessionId: 'session-1', status: 'ACTIVE' }));

    await expect(runEvidencePostHocLocalizationBatch()).resolves.toEqual({ processed: 1, resolved: 0 });

    expect(mockWaitForSession).toHaveBeenCalledWith('photo-sha-1');
    expect(mockFindChallenge).not.toHaveBeenCalled();
  });

  it('requeues a waiting job when the session closes during the worker transition', async () => {
    mockClaimNext.mockResolvedValueOnce(job).mockResolvedValueOnce(null);
    mockFindSession
      .mockReturnValueOnce(leanQuery({ fieldSessionId: 'session-1', status: 'ACTIVE' }))
      .mockReturnValueOnce(leanQuery({ fieldSessionId: 'session-1', status: 'CLOSED' }));

    await expect(runEvidencePostHocLocalizationBatch()).resolves.toEqual({ processed: 1, resolved: 0 });

    expect(mockWaitForSession).toHaveBeenCalledWith('photo-sha-1');
    expect(mockRequeueClosedSession).toHaveBeenCalledWith('session-1');
  });

  it('returns the claimed attempt when the final available claim only waits for the session', async () => {
    mockClaimNext.mockResolvedValueOnce({ ...job, attemptCount: 3 }).mockResolvedValueOnce(null);
    mockFindSession.mockReturnValue(leanQuery({ fieldSessionId: 'session-1', status: 'ACTIVE' }));

    await expect(runEvidencePostHocLocalizationBatch()).resolves.toEqual({ processed: 1, resolved: 0 });

    expect(mockWaitForSession).toHaveBeenCalledWith('photo-sha-1');
    expect(mockRecoverStaleJobs).toHaveBeenCalledTimes(1);
  });

  it('preserves capture-time clock and geolocation degradation so post-hoc work cannot promote the photo', async () => {
    mockClaimNext.mockResolvedValueOnce(job).mockResolvedValueOnce(null);
    mockFindSession.mockReturnValue(leanQuery({ fieldSessionId: 'session-1', status: 'CLOSED' }));
    mockFindChallenge.mockReturnValue(leanQuery({
      evidencePhotos: [{ contentSha256: 'photo-sha-1', capturedAt: new Date('2026-09-03T09:58:00.000Z'), accuracyMeters: null, positioningSource: 'NONE', fieldSessionId: 'session-1', constraintBundle: [], isClockSkewDegraded: true, isGeolocationTimestampDegraded: true }]
    }));
    mockFindGeofence.mockResolvedValue({ projectId: 'project-1', polygon: [{ lat: 20.99, lng: 104.99 }, { lat: 20.99, lng: 105.01 }, { lat: 21.01, lng: 105.01 }, { lat: 21.01, lng: 104.99 }], centroid: { lat: 21, lng: 105 }, radiusMeters: 500 });
    mockBuildReachability.mockResolvedValue({ kind: 'REACHABILITY_ELLIPSE', capturedAtMs: new Date('2026-09-03T09:58:00.000Z').getTime(), params: { focus1: { lat: 21, lng: 105 }, majorAxisMeters: 100, isDegenerateCircle: true }, uncertaintyRadiusMeters: 100 });

    await expect(runEvidencePostHocLocalizationBatch()).resolves.toEqual({ processed: 1, resolved: 0 });

    expect(mockUpdateChallenge).not.toHaveBeenCalled();
    expect(mockUpdateJob).toHaveBeenCalledWith('photo-sha-1', expect.objectContaining({ status: 'NO_IMPROVEMENT', resolvedAssuranceLevel: null }));
  });

  it('marks a job exhausted after the configured final failed attempt', async () => {
    mockClaimNext.mockResolvedValueOnce({ ...job, attemptCount: 3 }).mockResolvedValueOnce(null);
    mockFindSession.mockImplementationOnce(() => { throw new Error('Mongo temporarily unavailable'); });

    await expect(runEvidencePostHocLocalizationBatch()).resolves.toEqual({ processed: 1, resolved: 0 });

    expect(mockUpdateJob).toHaveBeenCalledWith('photo-sha-1', expect.objectContaining({
      status: 'EXHAUSTED',
      resolvedAssuranceLevel: null,
      lastError: 'Mongo temporarily unavailable'
    }));
  });
});
