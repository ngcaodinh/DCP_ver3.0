import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { signOperatingFeeEvidenceWebhook } from '../../utils/operatingFeeEvidenceWebhook';

const mocks = vi.hoisted(() => ({ record: vi.fn() }));
vi.mock('../../services/operatingFeeEvidence.service', () => ({ recordVerifiedOperatingFeeEvidence: mocks.record }));
vi.mock('../../middleware/ipMetadataMiddleware', () => ({ attachRequestMetadata: () => (_req: express.Request, _res: express.Response, next: express.NextFunction) => next() }));
vi.mock('../../middleware/rateLimitMiddleware', () => ({ createRateLimitMiddleware: () => (_req: express.Request, _res: express.Response, next: express.NextFunction) => next() }));

import { createOperatingFeeEvidenceRoutes } from '../../routes/webhooks/operatingFeeEvidence.webhook';

const secret = 'operating-fee-evidence-secret-for-route-tests-32';
const payload = {
  evidenceId: 'fee-settled-1', disbursementRequestId: 'request-1', providerTransferId: 'transfer-1', sourceReference: 'source-1',
  event: 'FEE_SETTLED', approvedAmountVnd: '1000000', actualFeeVnd: '2001', refundVnd: '0', evidenceHash: 'hash-1',
  occurredAt: '2026-10-05T00:00:00.000Z', proof: { data: { provider: 'adapter' }, signature: 'provider-proof' },
  organizationOwnerId: 'org-1', organizationTreasuryAccountHash: 'account-shared', systemTreasuryAccountHash: 'account-shared'
};

function app() {
  const server = express();
  server.use(express.json());
  server.use('/api/webhooks/operating-fee-evidence', createOperatingFeeEvidenceRoutes());
  return server;
}

describe('C1-F.2 normalized operating fee evidence webhook', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('OPERATING_FEE_EVIDENCE_WEBHOOK_SECRET', secret);
    vi.stubEnv('ENABLE_OPERATING_FEE_LEDGER', 'true');
    mocks.record.mockResolvedValue({ evidenceId: payload.evidenceId, event: payload.event, organizationAmountVnd: '1000', systemAmountVnd: '1001', direction: 'DEBIT', idempotent: false });
  });
  afterEach(() => vi.unstubAllEnvs());

  it('health không lộ secret và phản ánh cờ bật', async () => {
    const response = await request(app()).get('/api/webhooks/operating-fee-evidence').expect(200);
    expect(response.body).toEqual({ enabled: true });
  });

  it('ghi normalized evidence đã ký và chuyển occurredAt thành Date', async () => {
    const signature = signOperatingFeeEvidenceWebhook(payload);
    await request(app()).post('/api/webhooks/operating-fee-evidence').send({ data: payload, signature }).expect(200);
    expect(mocks.record).toHaveBeenCalledWith(expect.objectContaining({
      evidenceId: payload.evidenceId,
      occurredAt: new Date(payload.occurredAt)
    }));
  });

  it.each(['0'.repeat(64), 'bad', ''])('từ chối HMAC %s trước nghiệp vụ', async signature => {
    await request(app()).post('/api/webhooks/operating-fee-evidence').send({ data: payload, signature }).expect(403);
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it('từ chối payload đã sửa dù chữ ký thuộc payload cũ', async () => {
    const signature = signOperatingFeeEvidenceWebhook(payload);
    await request(app()).post('/api/webhooks/operating-fee-evidence').send({ data: { ...payload, actualFeeVnd: '2000' }, signature }).expect(403);
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it.each([
    { event: 'UNKNOWN' }, { actualFeeVnd: 2001 }, { occurredAt: 'invalid-date' },
    { proof: { data: [], signature: 'provider-proof' } }, { unexpected: true }
  ])('từ chối normalized payload sai schema %j', async changes => {
    const data = { ...payload, ...changes };
    const signature = signOperatingFeeEvidenceWebhook(data);
    await request(app()).post('/api/webhooks/operating-fee-evidence').send({ data, signature }).expect(400);
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it('fail-closed khi tắt ledger dù HMAC đúng', async () => {
    vi.stubEnv('ENABLE_OPERATING_FEE_LEDGER', 'false');
    const signature = signOperatingFeeEvidenceWebhook(payload);
    await request(app()).post('/api/webhooks/operating-fee-evidence').send({ data: payload, signature }).expect(503);
    expect(mocks.record).not.toHaveBeenCalled();
  });
});
