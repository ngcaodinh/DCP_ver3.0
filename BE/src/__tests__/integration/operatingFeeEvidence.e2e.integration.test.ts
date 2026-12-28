import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createOperatingFeeEvidenceRoutes } from '../../routes/webhooks/operatingFeeEvidence.webhook';
import { signOperatingFeeEvidenceWebhook } from '../../utils/operatingFeeEvidenceWebhook';
import { OperatingFeeEvidenceModel, OperatingFeeLedgerAccountModel, OperatingFeeLedgerEntryModel } from '../../models/operatingFeeEvidenceModel';
import { OperatingFeeReservationLockModel, OperatingFeeReservationModel, type OperatingFeeReservationRecord } from '../../models/operatingFeeReservationModel';
import { releaseOperatingFeeReservations } from '../../services/operatingFeeReservation.service';
import { DisbursementMongoModel } from '../../models/disbursementModel';
import { FEE_TEST_ACCOUNT_HASH, FEE_TEST_TREASURY_ACCOUNT, seedOperatingFeeRequest, operatingFeePayoutSnapshot } from '../fixtures/operatingFeeRequest';

const mocks = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock('../../services/payosService', async original => ({
  ...await original<typeof import('../../services/payosService')>(), getPayosTransferStatusByReferenceId: mocks.lookup
}));

let mongo: MongoMemoryReplSet;

/** Envelope adapter giả lập cho HTTP, không phải proof phí do ngân hàng phát hành. */
function payload(overrides: Record<string, unknown> = {}) {
  return {
    evidenceId: 'e2e-settled', disbursementRequestId: 'e2e-request', providerTransferId: 'e2e-transfer', sourceReference: 'e2e-source',
    event: 'FEE_SETTLED', approvedAmountVnd: '1000000', actualFeeVnd: '2001', refundVnd: '0', evidenceHash: 'e2e-hash',
    occurredAt: '2026-10-05T00:00:00.000Z', proof: { data: { adapter: 'e2e' }, signature: 'verified' },
    organizationOwnerId: 'org-e2e', organizationTreasuryAccountHash: FEE_TEST_ACCOUNT_HASH, systemTreasuryAccountHash: FEE_TEST_ACCOUNT_HASH, ...overrides
  };
}

/** Dựng HTTP boundary thật, chỉ thay transport PayOS bằng fixture. */
function app() {
  const server = express();
  server.use(express.json());
  server.use('/api/webhooks/operating-fee-evidence', createOperatingFeeEvidenceRoutes());
  return server;
}

/** Seed lại fixture bất biến để ca lỗi thực sự mang owner/tài khoản/trần khác. */
async function replaceReservation(ownerKind: 'ORGANIZATION' | 'SYSTEM', changes: Partial<OperatingFeeReservationRecord>): Promise<void> {
  const record = await OperatingFeeReservationModel.findOne({ disbursementRequestId: 'e2e-request', ownerKind })
    .select('-_id -__v').lean<OperatingFeeReservationRecord>();
  expect(record).toBeTruthy();
  await OperatingFeeReservationModel.deleteOne({ reservationId: record!.reservationId });
  await OperatingFeeReservationModel.create({ ...record, ...changes });
}

/** Đối chiếu đủ ba sổ sau lỗi: không evidence, không account mới, không entry mới. */
async function expectEmptyFeeLedger(): Promise<void> {
  expect(await OperatingFeeEvidenceModel.countDocuments()).toBe(0);
  expect(await OperatingFeeLedgerAccountModel.countDocuments()).toBe(0);
  expect(await OperatingFeeLedgerEntryModel.countDocuments()).toBe(0);
}

describe('E2E boundary normalized evidence → sổ phí', () => {
  beforeAll(async () => {
    mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(mongo.getUri());
    await Promise.all([OperatingFeeEvidenceModel.init(), OperatingFeeLedgerAccountModel.init(), OperatingFeeLedgerEntryModel.init(),
      OperatingFeeReservationModel.init(), OperatingFeeReservationLockModel.init(), DisbursementMongoModel.init()]);
    vi.stubEnv('ENABLE_OPERATING_FEE_LEDGER', 'true');
    vi.stubEnv('OPERATING_FEE_EVIDENCE_WEBHOOK_SECRET', 'operating-fee-evidence-secret-for-e2e-tests-32');
    vi.stubEnv('PAYOS_TREASURY_ACCOUNT_NUMBER', FEE_TEST_TREASURY_ACCOUNT);
  });
  beforeEach(async () => {
    mocks.lookup.mockReset();
    mocks.lookup.mockResolvedValue(operatingFeePayoutSnapshot('e2e-request', 'e2e-transfer'));
    await Promise.all([OperatingFeeEvidenceModel.deleteMany({}), OperatingFeeLedgerAccountModel.deleteMany({}), OperatingFeeLedgerEntryModel.deleteMany({}),
      OperatingFeeReservationModel.deleteMany({}), OperatingFeeReservationLockModel.deleteMany({}), DisbursementMongoModel.deleteMany({})]);
    await seedOperatingFeeRequest({ requestId: 'e2e-request', organizationId: 'org-e2e' });
    await OperatingFeeReservationModel.insertMany([
      { reservationId: 'e2e-org-reservation', disbursementRequestId: 'e2e-request', ownerKind: 'ORGANIZATION', ownerId: 'org-e2e',
        treasuryAccountHash: FEE_TEST_ACCOUNT_HASH, reservedVnd: '5000', settledVnd: '0', status: 'HELD', capEvidenceReference: 'e2e-cap-org', capEvidenceHash: 'e2e-cap-hash-org',
        settlementEvidenceId: null, releaseEvidenceReference: null, releaseEvidenceHash: null, createdAt: new Date(), updatedAt: new Date() },
      { reservationId: 'e2e-system-reservation', disbursementRequestId: 'e2e-request', ownerKind: 'SYSTEM', ownerId: 'SYSTEM',
        treasuryAccountHash: FEE_TEST_ACCOUNT_HASH, reservedVnd: '5000', settledVnd: '0', status: 'HELD', capEvidenceReference: 'e2e-cap-system', capEvidenceHash: 'e2e-cap-hash-system',
        settlementEvidenceId: null, releaseEvidenceReference: null, releaseEvidenceHash: null, createdAt: new Date(), updatedAt: new Date() }
    ]);
    await OperatingFeeReservationLockModel.create({
      scopeKey: FEE_TEST_ACCOUNT_HASH,
      treasuryAccountHash: FEE_TEST_ACCOUNT_HASH,
      revision: 0,
      updatedAt: new Date()
    });
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await mongoose.disconnect();
    await mongo.stop();
  });

  it('đi từ HTTP HMAC qua transaction tới hai owner ledger', async () => {
    const settled = payload();
    await request(app()).post('/api/webhooks/operating-fee-evidence')
      .send({ data: settled, signature: signOperatingFeeEvidenceWebhook(settled) }).expect(200);
    expect(await OperatingFeeReservationModel.countDocuments({ status: 'SETTLED' })).toBe(2);
    const refund = payload({ event: 'FEE_REFUNDED', evidenceId: 'e2e-refund', sourceReference: 'e2e-refund-source', refundVnd: '2001' });
    await request(app()).post('/api/webhooks/operating-fee-evidence')
      .send({ data: refund, signature: signOperatingFeeEvidenceWebhook(refund) }).expect(200);
    expect(await OperatingFeeEvidenceModel.countDocuments()).toBe(2);
    expect(await OperatingFeeLedgerEntryModel.countDocuments()).toBe(4);
    expect(await OperatingFeeLedgerAccountModel.find({ refundedVnd: { $gt: '0' } }).countDocuments()).toBe(2);
    expect(await OperatingFeeReservationModel.countDocuments({ status: 'SETTLED', settledVnd: '0' })).toBe(2);
    const refundReplay = await request(app()).post('/api/webhooks/operating-fee-evidence')
      .send({ data: refund, signature: signOperatingFeeEvidenceWebhook(refund) }).expect(200);
    expect(refundReplay.body.data?.idempotent ?? refundReplay.body.idempotent).toBe(true);
    expect(await OperatingFeeLedgerEntryModel.countDocuments()).toBe(4);
    expect(await OperatingFeeReservationModel.countDocuments({ status: 'SETTLED', settledVnd: '0' })).toBe(2);
    const settlementReplay = await request(app()).post('/api/webhooks/operating-fee-evidence')
      .send({ data: settled, signature: signOperatingFeeEvidenceWebhook(settled) }).expect(200);
    expect(settlementReplay.body.data?.idempotent ?? settlementReplay.body.idempotent).toBe(true);
    expect(await OperatingFeeReservationModel.countDocuments({ status: 'SETTLED', settledVnd: '0' })).toBe(2);
  });

  it('webhook replay settlement trả idempotent và không nhân đôi entry', async () => {
    const settled = payload();
    const envelope = { data: settled, signature: signOperatingFeeEvidenceWebhook(settled) };
    await request(app()).post('/api/webhooks/operating-fee-evidence').send(envelope).expect(200);
    const replay = await request(app()).post('/api/webhooks/operating-fee-evidence').send(envelope).expect(200);
    expect(replay.body.data?.idempotent ?? replay.body.idempotent).toBe(true);
    expect(await OperatingFeeLedgerEntryModel.countDocuments()).toBe(2);
    const reservations = await OperatingFeeReservationModel.find().sort({ ownerKind: 1 }).lean();
    expect(reservations.map(item => ({ ownerKind: item.ownerKind, settledVnd: item.settledVnd, status: item.status, evidenceId: item.settlementEvidenceId }))).toEqual([
      { ownerKind: 'ORGANIZATION', settledVnd: '1000', status: 'SETTLED', evidenceId: 'e2e-settled' },
      { ownerKind: 'SYSTEM', settledVnd: '1001', status: 'SETTLED', evidenceId: 'e2e-settled' }
    ]);
  });

  it('rollback cả evidence và bút toán khi reservation không đủ phí thực', async () => {
    await replaceReservation('SYSTEM', { reservedVnd: '1000' });
    const before = await OperatingFeeReservationModel.find().sort({ ownerKind: 1 }).lean();
    const lockBefore = await OperatingFeeReservationLockModel.findOne().lean();
    const settled = payload();
    await request(app()).post('/api/webhooks/operating-fee-evidence')
      .send({ data: settled, signature: signOperatingFeeEvidenceWebhook(settled) }).expect(409);
    await expectEmptyFeeLedger();
    expect(await OperatingFeeReservationModel.find().sort({ ownerKind: 1 }).lean()).toEqual(before);
    expect(await OperatingFeeReservationLockModel.findOne().lean()).toEqual(lockBefore);
  });

  it.each([
    { ownerKind: 'ORGANIZATION' as const, changes: { ownerId: 'other-org' } },
    { ownerKind: 'SYSTEM' as const, changes: { ownerId: 'other-system' } },
    { ownerKind: 'ORGANIZATION' as const, changes: { treasuryAccountHash: 'other-account' } },
    { ownerKind: 'SYSTEM' as const, changes: { treasuryAccountHash: 'other-account' } }
  ])('không chốt nguồn khác sổ phí: %j', async ({ ownerKind, changes }) => {
    await replaceReservation(ownerKind, changes);
    // Tạo khóa để test thất bại vì binding, không phải vì thiếu khóa tài khoản.
    await OperatingFeeReservationLockModel.create({ scopeKey: 'other-account', treasuryAccountHash: 'other-account', revision: 0, updatedAt: new Date() });
    const before = await OperatingFeeReservationModel.find().sort({ ownerKind: 1 }).lean();
    const data = payload();
    const response = await request(app()).post('/api/webhooks/operating-fee-evidence')
      .send({ data, signature: signOperatingFeeEvidenceWebhook(data) }).expect(409);
    expect(JSON.stringify(response.body)).toContain('Reservation không khớp chủ tiền hoặc tài khoản');
    await expectEmptyFeeLedger();
    expect(await OperatingFeeReservationModel.find().sort({ ownerKind: 1 }).lean()).toEqual(before);
  });

  it('không giải phóng phí của khoản đã bắt đầu chi trong lúc GET PayOS', async () => {
    mocks.lookup.mockImplementationOnce(async () => {
      await expect(releaseOperatingFeeReservations({ disbursementRequestId: 'e2e-request', releaseEvidenceReference: 'bank-confirmed-no-payment', releaseEvidenceHash: 'release-hash' })).rejects.toMatchObject({ errorCode: 'CONFLICT' });
      return operatingFeePayoutSnapshot('e2e-request', 'e2e-transfer');
    });
    const data = payload();
    await request(app()).post('/api/webhooks/operating-fee-evidence')
      .send({ data, signature: signOperatingFeeEvidenceWebhook(data) }).expect(200);
    expect(await OperatingFeeEvidenceModel.countDocuments()).toBe(1);
    expect(await OperatingFeeLedgerEntryModel.countDocuments()).toBe(2);
    expect(await OperatingFeeReservationModel.countDocuments({ status: 'SETTLED', settlementEvidenceId: 'e2e-settled' })).toBe(2);
  });

  it('webhook settlement đồng thời chỉ chốt một lần cho cả hai chủ tiền', async () => {
    const data = payload();
    const envelope = { data, signature: signOperatingFeeEvidenceWebhook(data) };
    const server = app();
    const responses = await Promise.all([
      request(server).post('/api/webhooks/operating-fee-evidence').send(envelope),
      request(server).post('/api/webhooks/operating-fee-evidence').send(envelope)
    ]);
    expect(responses.map(response => response.status)).toEqual([200, 200]);
    expect(responses.map(response => response.body.data.idempotent).sort()).toEqual([false, true]);
    expect(await OperatingFeeEvidenceModel.countDocuments()).toBe(1);
    expect(await OperatingFeeLedgerEntryModel.countDocuments()).toBe(2);
    expect(await OperatingFeeLedgerAccountModel.countDocuments()).toBe(2);
    expect(await OperatingFeeReservationModel.countDocuments({ status: 'SETTLED', settlementEvidenceId: 'e2e-settled' })).toBe(2);
  });

  it('HMAC sai không chạm Mongo', async () => {
    const settled = payload();
    await request(app()).post('/api/webhooks/operating-fee-evidence')
      .send({ data: settled, signature: '0'.repeat(64) }).expect(403);
    expect(await OperatingFeeEvidenceModel.countDocuments()).toBe(0);
    expect(mocks.lookup).not.toHaveBeenCalled();
  });

  it.each([{ disbursementRequestId: 'missing-request' }, { organizationOwnerId: 'other-org' }, { approvedAmountVnd: '1000001' }])('HMAC đúng vẫn từ chối hồ sơ sai %j', async changes => {
    const data = payload(changes);
    await request(app()).post('/api/webhooks/operating-fee-evidence').send({ data, signature: signOperatingFeeEvidenceWebhook(data) }).expect(409);
    expect(await OperatingFeeEvidenceModel.countDocuments()).toBe(0);
    expect(await OperatingFeeLedgerEntryModel.countDocuments()).toBe(0);
    expect(mocks.lookup).not.toHaveBeenCalled();
  });
});
