import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { OperatingFeeEvidenceModel, OperatingFeeLedgerAccountModel, OperatingFeeLedgerEntryModel } from '../../models/operatingFeeEvidenceModel';
import { DisbursementMongoModel } from '../../models/disbursementModel';
import { EmergencyDisbursementMongoModel } from '../../models/emergencyDisbursementModel';
import { getOperatingFeeSummary } from '../../services/operatingFeeSummary.service';
import { recordVerifiedOperatingFeeEvidence, type VerifiedOperatingFeeEvidenceInput } from '../../services/operatingFeeEvidence.service';
import { FEE_TEST_ACCOUNT_HASH, FEE_TEST_TREASURY_ACCOUNT, operatingFeePayoutSnapshot, seedOperatingFeeRequest } from '../fixtures/operatingFeeRequest';

const mocks = vi.hoisted(() => ({ user: vi.fn(), lookup: vi.fn() }));
vi.mock('../../models/authModel', () => ({ findUserById: mocks.user }));
vi.mock('../../services/zeroDevService', () => ({}));
vi.mock('../../services/payosService', async original => ({
  ...await original<typeof import('../../services/payosService')>(), getPayosTransferStatusByReferenceId: mocks.lookup
}));
vi.mock('../../middleware/authenticationMiddleware', () => ({ createAuthenticationMiddleware: () => (req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (!req.headers.authorization) { res.status(401).json({ success: false }); return; }
  Object.assign(req, { authenticatedUser: { userId: 'org-1', role: 'organizations', authVersion: 1 } }); next();
} }));
vi.mock('../../middleware/rateLimitMiddleware', () => ({ createRateLimitMiddleware: () => (_req: express.Request, _res: express.Response, next: express.NextFunction) => next() }));
import { createDisbursementRoutes } from '../../routes/disbursementRoutes';

let mongo: MongoMemoryReplSet;
const base = '/api/disbursement/operating-fees/request-1';
/** Evidence chỉ mô phỏng adapter; GET ngân hàng và Mongo binding vẫn đi qua code nghiệp vụ thật. */
function evidence(overrides: Partial<VerifiedOperatingFeeEvidenceInput> = {}): VerifiedOperatingFeeEvidenceInput {
  return { evidenceId: 'fee-1', disbursementRequestId: 'request-1', providerTransferId: 'provider-transfer-1', sourceReference: 'source-1',
    event: 'FEE_SETTLED', approvedAmountVnd: '1000000', actualFeeVnd: '2001', refundVnd: '0', evidenceHash: 'hash-1',
    occurredAt: new Date('2026-10-10T00:00:00Z'), proof: { data: { provider: 'fixture' }, signature: 'fixture' },
    organizationOwnerId: 'org-1', organizationTreasuryAccountHash: FEE_TEST_ACCOUNT_HASH, systemTreasuryAccountHash: FEE_TEST_ACCOUNT_HASH, ...overrides };
}
/** Router/controller và fresh-role thật; phiên đăng nhập là fixture, không dùng token production. */
function app() { const server = express(); server.use('/api/disbursement', createDisbursementRoutes()); return server; }

describe('C1-F.4 đọc phí từ sổ cùng snapshot', () => {
  beforeAll(async () => {
    mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(mongo.getUri());
    await Promise.all([OperatingFeeEvidenceModel.init(), OperatingFeeLedgerAccountModel.init(), OperatingFeeLedgerEntryModel.init(),
      DisbursementMongoModel.init(), EmergencyDisbursementMongoModel.init()]);
  });
  beforeEach(async () => {
    vi.restoreAllMocks(); vi.resetAllMocks();
    vi.stubEnv('PAYOS_TREASURY_ACCOUNT_NUMBER', FEE_TEST_TREASURY_ACCOUNT);
    vi.stubEnv('ENABLE_OPERATING_FEE_LEDGER', 'false');
    mocks.user.mockResolvedValue({ id: 'org-1', role: 'organizations', accountStatus: 'ACTIVE', authVersion: 1 });
    mocks.lookup.mockResolvedValue(operatingFeePayoutSnapshot());
    await Promise.all([OperatingFeeEvidenceModel.deleteMany({}), OperatingFeeLedgerAccountModel.deleteMany({}),
      OperatingFeeLedgerEntryModel.deleteMany({}), DisbursementMongoModel.deleteMany({}), EmergencyDisbursementMongoModel.deleteMany({})]);
    await seedOperatingFeeRequest();
  });
  afterAll(async () => { vi.unstubAllEnvs(); await mongoose.disconnect(); await mongo.stop(); });

  it('thiếu chứng từ trả null, không suy thành phí 0; response không cache', async () => {
    const response = await request(app()).get(base).set('Authorization', 'fixture').expect(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body.data).toEqual({ requestId: 'request-1', status: 'UNVERIFIED', actualFeeVnd: null,
      refundedFeeVnd: null, organization: null, system: null });
    expect(mocks.lookup).not.toHaveBeenCalled();
  });
  it.each(['0', '2001', '9007199254740993'])('phí %s được trả chính xác, không lộ proof/tài khoản', async actualFeeVnd => {
    await recordVerifiedOperatingFeeEvidence(evidence({ actualFeeVnd }));
    const response = await request(app()).get(base).set('Authorization', 'fixture').expect(200);
    expect(response.body.data).toEqual({ requestId: 'request-1', status: 'RECORDED', actualFeeVnd, refundedFeeVnd: '0',
      organization: { chargedVnd: (BigInt(actualFeeVnd) / 2n).toString(), refundedVnd: '0', netVnd: (BigInt(actualFeeVnd) / 2n).toString() },
      system: { chargedVnd: (BigInt(actualFeeVnd) - BigInt(actualFeeVnd) / 2n).toString(), refundedVnd: '0', netVnd: (BigInt(actualFeeVnd) - BigInt(actualFeeVnd) / 2n).toString() } });
    expect(JSON.stringify(response.body)).not.toMatch(/proof|signature|treasuryAccountHash|provider-transfer|source-1/);
  });
  it('hoàn nhiều lần và replay giữ phí ròng đúng 50:50', async () => {
    await recordVerifiedOperatingFeeEvidence(evidence());
    for (const index of [1, 2, 2]) await recordVerifiedOperatingFeeEvidence(evidence({ event: 'FEE_REFUNDED', evidenceId: `refund-${index}`, sourceReference: `refund-source-${index}`, refundVnd: '1' }));
    expect(await getOperatingFeeSummary('org-1', 'request-1')).toMatchObject({ actualFeeVnd: '2001', refundedFeeVnd: '2',
      organization: { chargedVnd: '1000', refundedVnd: '1', netVnd: '999' }, system: { chargedVnd: '1001', refundedVnd: '1', netVnd: '1000' } });
  });
  it('admin được xem tổng; tổ chức khác không xem được dù khai owner trên query', async () => {
    mocks.user.mockResolvedValue({ id: 'other', role: 'organizations', accountStatus: 'ACTIVE', authVersion: 1 });
    await request(app()).get(`${base}?ownerId=org-1`).set('Authorization', 'fixture').expect(404);
    mocks.user.mockResolvedValue({ id: 'admin', role: 'admin', accountStatus: 'ACTIVE', authVersion: 1 });
    await request(app()).get(base).set('Authorization', 'fixture').expect(200);
  });
  it('hồ sơ CERF dùng createdBy và không nhận ID trùng hai luồng', async () => {
    await recordVerifiedOperatingFeeEvidence(evidence());
    await EmergencyDisbursementMongoModel.collection.insertOne({ emergencyRequestId: 'request-1', createdBy: 'org-1', amount: 1000000 } as never);
    await expect(getOperatingFeeSummary('org-1', 'request-1')).rejects.toMatchObject({ errorCode: 'NOT_FOUND' });
    await DisbursementMongoModel.deleteMany({});
    expect(await getOperatingFeeSummary('org-1', 'request-1')).toMatchObject({ status: 'RECORDED', actualFeeVnd: '2001' });
    mocks.user.mockResolvedValue({ id: 'other', role: 'organizations', accountStatus: 'ACTIVE' });
    await expect(getOperatingFeeSummary('other', 'request-1')).rejects.toMatchObject({ errorCode: 'NOT_FOUND' });
  });
  it('chặn người chưa đăng nhập', async () => { await request(app()).get(base).expect(401); });
  it.each([
    { role: 'donor', accountStatus: 'ACTIVE', authVersion: 1, expected: 403 },
    { role: 'organizations', accountStatus: 'SUSPENDED', authVersion: 1, expected: 401 },
    { role: 'organizations', accountStatus: 'ACTIVE', authVersion: 2, expected: 401 },
    { role: 'organizations', accountStatus: 'ACTIVE', authVersion: 1, isSybil: true, expected: 403 }
  ])('fresh role chặn $role/$accountStatus', async ({ expected, ...user }) => {
    mocks.user.mockResolvedValue({ id: 'org-1', ...user });
    await request(app()).get(base).set('Authorization', 'fixture').expect(expected);
  });
  it.each(['missing-account', 'missing-evidence', 'owner', 'account', 'charged', 'refund', 'principal', 'malformed'])('không công bố sổ lỗi: %s', async kind => {
    await recordVerifiedOperatingFeeEvidence(evidence());
    if (kind === 'missing-account') await OperatingFeeLedgerAccountModel.deleteOne({ ownerKind: 'SYSTEM' });
    else if (kind === 'missing-evidence') await OperatingFeeEvidenceModel.deleteMany({});
    else if (kind === 'principal') await DisbursementMongoModel.updateOne({ requestId: 'request-1' }, { $set: { amount: 900000 } });
    else await OperatingFeeLedgerAccountModel.collection.updateOne({ ownerKind: 'ORGANIZATION' }, { $set: {
      ...(kind === 'owner' ? { ownerId: 'other' } : kind === 'account' ? { treasuryAccountHash: 'other' }
        : kind === 'charged' ? { chargedVnd: '999' } : kind === 'refund' ? { refundedVnd: '1001' } : { refundedVnd: '01' })
    } });
    await expect(getOperatingFeeSummary('org-1', 'request-1')).rejects.toMatchObject({ errorCode: 'FEE_LEDGER_INCONSISTENT' });
  });
  it('giữ cùng snapshot nếu hoàn phí commit giữa hai lần đọc', async () => {
    await recordVerifiedOperatingFeeEvidence(evidence());
    const original = OperatingFeeEvidenceModel.findOne.bind(OperatingFeeEvidenceModel);
    vi.spyOn(OperatingFeeEvidenceModel, 'findOne').mockImplementationOnce((...args) => {
      const query = original(...args);
      const exec = query.exec.bind(query);
      query.exec = async () => {
        const result = await exec();
        await recordVerifiedOperatingFeeEvidence(evidence({ event: 'FEE_REFUNDED', evidenceId: 'refund-1', sourceReference: 'refund-source-1', refundVnd: '2001' }));
        return result;
      };
      return query;
    });
    expect(await getOperatingFeeSummary('org-1', 'request-1')).toMatchObject({ refundedFeeVnd: '0' });
    expect(await getOperatingFeeSummary('org-1', 'request-1')).toMatchObject({ refundedFeeVnd: '2001', organization: { netVnd: '0' }, system: { netVnd: '0' } });
  });
});
