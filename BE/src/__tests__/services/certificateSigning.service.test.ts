import crypto from 'crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DonationCertificateRecord } from '../../models/donationCertificateModel';
import type { SigningBatchRecord } from '../../models/signingBatchModel';

const mocks = vi.hoisted(() => ({
  config: vi.fn(), active: vi.fn(), queue: vi.fn(), queueByIds: vi.fn(), claim: vi.fn(), create: vi.fn(), findBatch: vi.fn(), update: vi.fn(), release: vi.fn(), markSigned: vi.fn(), audit: vi.fn(), claimed: vi.fn(), email: vi.fn(), render: vi.fn(), releasable: vi.fn(), provider: vi.fn(), put: vi.fn(), get: vi.fn(), getArtifact: vi.fn()
}));

vi.mock('../../config/pdfSigningConfig', () => ({ getPdfSigningConfig: mocks.config }));
vi.mock('../../repositories/certificateSigningRepository', () => ({
  findActiveSigningBatchBySigner: mocks.active, findSignableDonationCertificates: mocks.queue, findSignableDonationCertificatesByIds: mocks.queueByIds, claimDonationCertificateForSigning: mocks.claim, createSigningBatch: mocks.create, findSigningBatchById: mocks.findBatch, updateSigningBatch: mocks.update, releaseDonationCertificateSigningClaim: mocks.release, markDonationCertificateSignerSigned: mocks.markSigned, findSigningBatches: mocks.audit, findClaimedDonationCertificates: mocks.claimed, findActiveSigningBatches: vi.fn(), findStaleSigningClaims: vi.fn()
}));
vi.mock('../../queues/donationCertificateQueue', () => ({ enqueueDonationCertificateJob: mocks.email }));
vi.mock('../../services/donationCertificatePdf.service', () => ({ renderDonationCertificatePdf: mocks.render }));
vi.mock('../../services/signing/certificateRelease.service', () => ({ isCertificateReleasable: mocks.releasable }));
vi.mock('../../services/signing/pdfSigningProvider.factory', () => ({ createPdfSigningProvider: mocks.provider }));
vi.mock('../../services/signing/signedPdfStore', () => ({ signedPdfStore: { put: mocks.put, get: mocks.get, getArtifact: mocks.getArtifact } }));

import { cancelCertificateSigningBatch, createCertificateSigningBatch, processCertificateSigningBatch } from '../../services/certificateSigning.service';

const NOW = new Date('2026-09-08T00:00:00.000Z');

/** Tạo certificate đang được batch DAO claim để kiểm tra state transition độc lập với Mongo. */
function certificate(certificateId = 'DCP-2026-TEST'): DonationCertificateRecord {
  return { certificateId, issuanceStatus: 'ISSUED', implementingOrganizationId: 'organization-a', issuedAt: NOW, snapshot: { donorName: 'Nguyễn A', projectName: 'Dự án A' }, signatures: { fundIssuer: { status: 'SIGNING', attemptCount: 1, signerKey: 'DAO', batchId: '00000000-0000-4000-8000-000000000001' }, implementingOrg: { status: 'PENDING_SIGNATURE', attemptCount: 0, signerKey: 'organization-a' } } } as DonationCertificateRecord;
}

/** Tạo batch còn hiệu lực với timestamps do Mongo normally tự gắn ở runtime. */
function batch(overrides: Partial<SigningBatchRecord> = {}): SigningBatchRecord {
  return { batchId: '00000000-0000-4000-8000-000000000001', signerRole: 'FUND_ISSUER', signerKey: 'DAO', createdByUserId: 'chair-1', certificateIds: ['DCP-2026-TEST'], requestedCount: 1, signedCount: 0, failedCount: 0, status: 'WAITING_CONFIRM', providerMode: 'DEMO', startedAt: NOW, confirmDeadlineAt: new Date(Date.now() + 60_000), createdAt: NOW, updatedAt: NOW, ...overrides };
}

describe('certificateSigning.service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(crypto, 'randomUUID').mockReturnValue('00000000-0000-4000-8000-000000000001');
    mocks.config.mockReturnValue({ enabled: true, mode: 'DEMO', batchMax: 2, confirmTimeoutMs: 60_000 });
    mocks.active.mockResolvedValue(null);
    mocks.create.mockImplementation(async (input: SigningBatchRecord) => input);
    mocks.update.mockImplementation(async (_id: string, patch: Partial<SigningBatchRecord>) => batch(patch));
    mocks.release.mockResolvedValue(null);
    mocks.put.mockResolvedValue(undefined);
    mocks.get.mockResolvedValue(null);
    mocks.getArtifact.mockResolvedValue(null);
    mocks.render.mockResolvedValue(Buffer.from('unsigned-pdf'));
    mocks.releasable.mockReturnValue(false);
  });

  it('tạo batch tự chọn khi queue có chứng từ và không so sánh với danh sách ID rỗng', async () => {
    const record = certificate();
    record.signatures.fundIssuer.status = 'PENDING_SIGNATURE';
    mocks.queue.mockResolvedValue([record]);
    mocks.claim.mockResolvedValue(record);

    await expect(createCertificateSigningBatch({ role: 'FUND_ISSUER', createdByUserId: 'chair-1' })).resolves.toMatchObject({ signerKey: 'DAO', requestedCount: 1 });
    expect(mocks.claim).toHaveBeenCalledOnce();
  });

  it('đọc explicit ID bằng query riêng thay vì giới hạn ở trang queue đầu tiên', async () => {
    const record = certificate('DCP-2026-OUTSIDE-FIRST-PAGE');
    record.signatures.fundIssuer.status = 'PENDING_SIGNATURE';
    mocks.queueByIds.mockResolvedValue([record]);
    mocks.claim.mockResolvedValue(record);

    await createCertificateSigningBatch({ role: 'FUND_ISSUER', certificateIds: [record.certificateId], createdByUserId: 'chair-1' });
    expect(mocks.queueByIds).toHaveBeenCalledWith('FUND_ISSUER', 'DAO', [record.certificateId]);
  });

  it('khôi phục artifact có cùng input revision sau crash mà không gọi provider ký lại', async () => {
    const record = certificate();
    mocks.findBatch.mockResolvedValue(batch());
    mocks.claimed.mockResolvedValue([record]);
    mocks.getArtifact.mockResolvedValue({ pdf: Buffer.from('signed-before-crash'), metadata: { certificateId: record.certificateId, signerRole: 'FUND_ISSUER', inputSha256: crypto.createHash('sha256').update('unsigned-pdf').digest('hex'), certSubject: 'CN=DAO', signedAt: NOW, tsaUsed: false, padesLevel: 'B-B' } });
    const signBatch = vi.fn();
    mocks.provider.mockReturnValue({ signBatch });
    mocks.markSigned.mockResolvedValue(record);

    await processCertificateSigningBatch(batch().batchId);

    expect(signBatch).not.toHaveBeenCalled();
    expect(mocks.markSigned).toHaveBeenCalledWith(expect.objectContaining({ certSubject: 'CN=DAO' }));
  });

  it('không đánh SIGNED hoặc enqueue email khi immutable storage reject', async () => {
    const record = certificate();
    mocks.findBatch.mockResolvedValue(batch());
    mocks.claimed.mockResolvedValue([record]);
    mocks.provider.mockReturnValue({ signBatch: vi.fn().mockResolvedValue({ results: [{ docId: record.certificateId, signedPdf: Buffer.from('signed'), certSubject: 'CN=DAO', signedAt: NOW, tsaUsed: false, padesLevel: 'B-B' }], failures: [] }) });
    mocks.put.mockRejectedValue(new Error('SIGNED_PDF_STORAGE_UNAVAILABLE'));

    await expect(processCertificateSigningBatch(batch().batchId)).resolves.toMatchObject({ status: 'FAILED', signedCount: 0, failedCount: 1 });
    expect(mocks.markSigned).not.toHaveBeenCalled();
    expect(mocks.email).not.toHaveBeenCalled();
  });

  it('hoàn nguyên tất cả claim khi queue không nhận batch', async () => {
    const activeBatch = batch({ certificateIds: ['DCP-1', 'DCP-2'], requestedCount: 2 });
    mocks.findBatch.mockResolvedValue(activeBatch);

    await cancelCertificateSigningBatch(activeBatch.batchId);

    expect(mocks.release).toHaveBeenCalledTimes(2);
  });
});
