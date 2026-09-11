import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ config: vi.fn(), enqueue: vi.fn(), create: vi.fn(), cancel: vi.fn(), queue: vi.fn(), scope: vi.fn() }));

vi.mock('../../config/pdfSigningConfig', () => ({ getPdfSigningConfig: mocks.config }));
vi.mock('../../queues/certificateSigningQueue', () => ({ enqueueCertificateSigningBatch: mocks.enqueue }));
vi.mock('../../services/certificateSigning.service', () => ({
  CertificateSigningError: class CertificateSigningError extends Error { public readonly code = 'EMPTY_QUEUE'; },
  createCertificateSigningBatch: mocks.create, cancelCertificateSigningBatch: mocks.cancel, getCertificateSigningQueue: mocks.queue, getCertificateSigningBatch: vi.fn(), getCertificateSigningAudit: vi.fn(), getActiveCertificateSigningBatch: vi.fn()
}));
vi.mock('../../services/signing/certificateSignerAuthorization.service', () => ({
  CertificateSignerAuthorizationError: class CertificateSignerAuthorizationError extends Error { public readonly code = 'SIGNING_CREDENTIAL_MISSING'; }, resolveCertificateSignerScope: mocks.scope
}));
vi.mock('../../services/signing/pdfSigningProvider.factory', () => ({ createPdfSigningProvider: vi.fn() }));

import { handleCreateCertificateSigningBatch, handleGetCertificateSigningQueue } from '../../controllers/certificateSigningController';

/** Tạo response Express tối thiểu để kiểm tra contract HTTP. */
function responseFixture(): { status: ReturnType<typeof vi.fn>; json: ReturnType<typeof vi.fn> } {
  const response = { status: vi.fn(), json: vi.fn() };
  response.status.mockReturnValue(response);
  return response;
}

describe('certificateSigningController', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.scope.mockResolvedValue({ signerKey: 'DAO' });
  });

  it('chặn organization trước khi gọi resolver hoặc service DAO queue', async () => {
    const response = responseFixture();
    await handleGetCertificateSigningQueue({ query: { role: 'FUND_ISSUER' }, authenticatedUser: { userId: 'organization-a', role: 'organizations' } } as never, response as never);
    expect(response.status).toHaveBeenCalledWith(403);
    expect(mocks.scope).not.toHaveBeenCalled();
    expect(mocks.queue).not.toHaveBeenCalled();
  });

  it('chỉ dùng signer scope do BE resolver trả về cho organization queue', async () => {
    const response = responseFixture();
    mocks.scope.mockResolvedValue({ signerKey: 'organization-a', organizationId: 'organization-a' });
    mocks.queue.mockResolvedValue([]);
    await handleGetCertificateSigningQueue({ query: { role: 'IMPLEMENTING_ORG' }, authenticatedUser: { userId: 'organization-a', role: 'organizations' } } as never, response as never);
    expect(mocks.queue).toHaveBeenCalledWith({ role: 'IMPLEMENTING_ORG', organizationId: 'organization-a', limit: undefined });
  });

  it('rollback batch và trả 503 khi queue reject thay vì để claim mắc kẹt', async () => {
    const response = responseFixture();
    mocks.create.mockResolvedValue({ batchId: 'batch-1', status: 'WAITING_CONFIRM', requestedCount: 1, confirmDeadlineAt: new Date() });
    mocks.enqueue.mockRejectedValue(new Error('REDIS_UNAVAILABLE'));
    await handleCreateCertificateSigningBatch({ body: { role: 'FUND_ISSUER' }, authenticatedUser: { userId: 'chair-1', role: 'executive_chair' } } as never, response as never);
    expect(mocks.cancel).toHaveBeenCalledWith('batch-1');
    expect(response.status).toHaveBeenCalledWith(503);
  });
});
