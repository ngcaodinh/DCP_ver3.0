import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ user: vi.fn(), project: vi.fn(), summary: vi.fn(), existing: vi.fn(), create: vi.fn(), capture: vi.fn(), registry: vi.fn(), release: vi.fn(), cleanup: vi.fn(), enqueue: vi.fn() }));
vi.mock('../../models/authModel', () => ({ findUserById: mocks.user }));
vi.mock('../../repositories/projectRepository', () => ({ findProjectById: mocks.project }));
vi.mock('../../models/disbursementModel', () => ({ getCompletedDisbursementSummaryByProjectId: mocks.summary, DisbursementMongoModel: {} }));
vi.mock('../../models/disbursementFieldVerificationModel', () => ({ createDisbursementFieldVerification: mocks.create, findDisbursementFieldVerification: mocks.existing, DisbursementFieldVerificationMongoModel: {} }));
vi.mock('../../repositories/evidencePhotoRegistryRepository', () => ({ createEvidencePhotoRegistryRecordsFromRepository: mocks.registry }));
vi.mock('../../services/evidencePhotoCapture.service', () => ({ processCapturedEvidencePhotos: mocks.capture, releaseCapturedEvidencePhotoReservations: mocks.release, cleanupCapturedEvidencePhotos: mocks.cleanup }));
vi.mock('../../services/evidencePostHocLocalization.service', () => ({ enqueueEvidencePostHocLocalization: mocks.enqueue }));
vi.mock('../../utils/mongoTransaction', () => ({ runMongoTransaction: async (work: () => Promise<unknown>) => work() }));
import { submitDisbursementFieldVerification, type SubmitDisbursementFieldVerification } from '../../services/disbursementFieldVerification.service';

const payload: SubmitDisbursementFieldVerification = { projectId: '123', batchIndex: 2, note: 'Đã kiểm tra thực địa và đối chiếu hồ sơ.', photos: [], clientSubmittedAt: '2026-09-23T00:00:00.000Z' };
describe('submit batch field verification', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.user.mockResolvedValue({ id: 'auditor', role: 'auditor', accountStatus: 'ACTIVE', isSybil: false });
    mocks.project.mockResolvedValue({ projectId: '123', status: 'ACTIVE', organizationId: 'org' });
    mocks.summary.mockResolvedValue({ completedCount: 1 });
    mocks.existing.mockResolvedValue(null);
    mocks.capture.mockResolvedValue([{ cid: 'bafy-photo', contentSha256: 'a'.repeat(64), lowAccuracyOverride: false }]);
    mocks.create.mockResolvedValue({ verificationId: 'verification-2' });
    mocks.enqueue.mockResolvedValue(undefined);
  });

  it('stores camera evidence under the separate batch reference with the registry', async () => {
    await expect(submitDisbursementFieldVerification('auditor', payload)).resolves.toEqual({ verificationId: 'verification-2' });
    expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({ batchIndex: 2, photos: [expect.objectContaining({ isLowAccuracyOverride: false })] }), undefined);
    expect(mocks.registry).toHaveBeenCalledWith([expect.objectContaining({ module: 'DISBURSEMENT_FIELD_VERIFICATION', refId: 'verification-2' })], undefined);
    expect(mocks.cleanup).not.toHaveBeenCalled();
  });

  it.each([
    { role: 'organizations', accountStatus: 'ACTIVE', isSybil: false },
    { role: 'auditor', accountStatus: 'SUSPENDED', isSybil: false },
    { role: 'auditor', accountStatus: 'ACTIVE', isSybil: true }
  ])('rejects an ineligible actor before processing evidence: %j', async user => {
    mocks.user.mockResolvedValue(user);
    await expect(submitDisbursementFieldVerification('auditor', payload)).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
    expect(mocks.capture).not.toHaveBeenCalled();
  });

  it('rejects future, first, repeated and inactive-project reports before upload', async () => {
    await expect(submitDisbursementFieldVerification('auditor', { ...payload, batchIndex: 3 })).rejects.toMatchObject({ errorCode: 'INVALID_STATUS_TRANSITION' });
    await expect(submitDisbursementFieldVerification('auditor', { ...payload, batchIndex: 1 })).rejects.toMatchObject({ errorCode: 'INVALID_STATUS_TRANSITION' });
    mocks.existing.mockResolvedValue({ verificationId: 'existing' });
    await expect(submitDisbursementFieldVerification('auditor', payload)).rejects.toMatchObject({ errorCode: 'FIELD_VERIFICATION_ALREADY_EXISTS' });
    mocks.project.mockResolvedValue({ status: 'CLOSED' });
    await expect(submitDisbursementFieldVerification('auditor', payload)).rejects.toMatchObject({ errorCode: 'INVALID_STATUS_TRANSITION' });
    expect(mocks.capture).not.toHaveBeenCalled();
  });

  it('cleans reservations on transaction failure but keeps committed photos if enqueue fails', async () => {
    mocks.registry.mockRejectedValueOnce(new Error('transaction aborted'));
    await expect(submitDisbursementFieldVerification('auditor', payload)).rejects.toThrow('transaction aborted');
    expect(mocks.release).toHaveBeenCalledTimes(1);
    expect(mocks.cleanup).toHaveBeenCalledTimes(1);
    mocks.enqueue.mockRejectedValueOnce(new Error('queue unavailable'));
    await expect(submitDisbursementFieldVerification('auditor', payload)).resolves.toEqual({ verificationId: 'verification-2' });
    expect(mocks.cleanup).toHaveBeenCalledTimes(1);
  });
});
