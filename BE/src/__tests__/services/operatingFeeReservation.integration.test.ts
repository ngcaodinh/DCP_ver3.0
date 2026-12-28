import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { id } from 'ethers';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { OperatingFundingModel, type OperatingFundingRecord } from '../../models/operatingFundingModel';
import { OperatingFeeReservationLockModel, OperatingFeeReservationModel, type OperatingFeeReservationRecord } from '../../models/operatingFeeReservationModel';
import { bindEmergencyExecution, updateEmergencyExecution, findEmergencyExecution, claimEmergencyCancellation, EMERGENCY_EXECUTION_COLLECTION } from '../../models/emergencyExecutionModel';
import { withOperatingFeeReservationClaim, claimEmergencyPayoutWithOperatingFees, reserveVerifiedOperatingFeeSources, releaseOperatingFeeReservations, settleOperatingFeeReservations, settleOperatingFeeReservationsInSession, syncOperatingFeeReservationNetInSession, type VerifiedOperatingFeeReservationInput } from '../../services/operatingFeeReservation.service';

import { DisbursementMongoModel, findDisbursementByRequestId, updateDisbursementByRequestIdWithCondition } from '../../models/disbursementModel';
import { seedOperatingFeeRequest, FEE_TEST_ACCOUNT_HASH, FEE_TEST_TREASURY_ACCOUNT } from '../fixtures/operatingFeeRequest';

let mongo: MongoMemoryReplSet;

/** Tạo yêu cầu xác định để retry và cạnh tranh dùng đúng cùng nội dung. */
function reservation(overrides: Partial<VerifiedOperatingFeeReservationInput> = {}): VerifiedOperatingFeeReservationInput {
  return {
    disbursementRequestId: 'request-1', organizationOwnerId: 'org-1', organizationTreasuryAccountHash: 'account-shared', organizationAmountVnd: '1000',
    organizationCapEvidenceReference: 'cap-org-1', organizationCapEvidenceHash: 'hash-org-1', systemTreasuryAccountHash: 'account-shared', systemAmountVnd: '2000',
    systemCapEvidenceReference: 'cap-system-1', systemCapEvidenceHash: 'hash-system-1', ...overrides
  };
}

/** Tạo nguồn tiền có định danh ổn định; không sửa trực tiếp số tiền bất biến sau khi tạo. */
async function funding(overrides: Partial<OperatingFundingRecord> = {}): Promise<void> {
  await OperatingFundingModel.create({
    fundingId: 'funding-1', orderCode: 'order-1', amountVnd: 100_000,
    ownerKind: 'ORGANIZATION', ownerId: 'org-1', createdBy: 'org-1', treasuryAccountHash: 'account-shared',
    createdAt: new Date('2026-10-08T00:00:00Z'), paymentUrl: null, bankTransactionKey: 'bank-1', bankEvidenceHash: 'hash', bankConfirmedAt: new Date('2026-10-08T00:00:00Z'), ...overrides
  });
}

/** Nạp riêng kinh phí hai chủ tiền, dùng số tiền nhỏ khi thử tranh chấp số dư. */
async function seedFunding(organizationAmount = 100_000, systemAmount = 50_000): Promise<void> {
  await OperatingFundingModel.deleteMany({});
  await funding({ amountVnd: organizationAmount });
  await funding({ fundingId: 'funding-system', orderCode: 'order-system', ownerKind: 'SYSTEM', ownerId: 'SYSTEM', createdBy: 'admin', amountVnd: systemAmount, bankTransactionKey: 'bank-system' });
}

describe('C1-F.3 reservation phí theo account vật lý', () => {
  beforeAll(async () => {
    mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(mongo.getUri());
    await Promise.all([DisbursementMongoModel.init(), OperatingFundingModel.init(), OperatingFeeReservationModel.init(), OperatingFeeReservationLockModel.init()]);
  });
  beforeEach(async () => {
    await Promise.all([DisbursementMongoModel.deleteMany({}), OperatingFundingModel.deleteMany({}), OperatingFeeReservationModel.deleteMany({}), OperatingFeeReservationLockModel.deleteMany({}), mongoose.connection.collection(EMERGENCY_EXECUTION_COLLECTION).deleteMany({})]);
    await seedFunding();
  });
  afterAll(async () => { await mongoose.disconnect(); await mongo.stop(); });

  it('giữ chỗ theo owner, cùng account và retry idempotent', async () => {
    const result = await reserveVerifiedOperatingFeeSources(reservation());
    expect(result).toMatchObject({ organizationAmountVnd: '1000', systemAmountVnd: '2000', idempotent: false });
    const retry = await reserveVerifiedOperatingFeeSources(reservation());
    expect(retry).toMatchObject({ organizationReservationId: result.organizationReservationId, systemReservationId: result.systemReservationId, idempotent: true });
    expect(await OperatingFeeReservationModel.countDocuments({ status: 'HELD' })).toBe(2);
  });

  it('không dùng funding chưa bankConfirmed và không vượt số dư owner', async () => {
    await funding({ fundingId: 'funding-unknown', orderCode: 'order-unknown', bankTransactionKey: 'bank-unknown', bankConfirmedAt: null });
    await expect(reserveVerifiedOperatingFeeSources(reservation({ organizationAmountVnd: '100001' }))).rejects.toMatchObject({ errorCode: 'INSUFFICIENT_OPERATING_FUNDS' });
    expect(await OperatingFeeReservationModel.countDocuments()).toBe(0);
  });

  it('trừ phần đang giữ khi xét yêu cầu tiếp theo của cùng chủ tiền', async () => {
    await seedFunding(10_000, 10_000);
    await reserveVerifiedOperatingFeeSources(reservation({ disbursementRequestId: 'request-a', organizationAmountVnd: '7500', systemAmountVnd: '7500', organizationCapEvidenceReference: 'a-org', systemCapEvidenceReference: 'a-system' }));
    await expect(reserveVerifiedOperatingFeeSources(reservation({ disbursementRequestId: 'request-b', organizationAmountVnd: '5000', systemAmountVnd: '5000', organizationCapEvidenceReference: 'b-org', systemCapEvidenceReference: 'b-system' }))).rejects.toMatchObject({ errorCode: 'INSUFFICIENT_OPERATING_FUNDS' });
  });

  it('chốt phí thực không vượt cap và retry cùng evidence không đổi trạng thái', async () => {
    await reserveVerifiedOperatingFeeSources(reservation());
    await settleOperatingFeeReservations({ ...reservation(), disbursementRequestId: 'request-1', settlementEvidenceId: 'fee-evidence-1', organizationSettledVnd: '900', systemSettledVnd: '1800' });
    await settleOperatingFeeReservations({ ...reservation(), disbursementRequestId: 'request-1', settlementEvidenceId: 'fee-evidence-1', organizationSettledVnd: '900', systemSettledVnd: '1800' });
    expect(await OperatingFeeReservationModel.countDocuments({ status: 'SETTLED', settlementEvidenceId: 'fee-evidence-1' })).toBe(2);
    await expect(settleOperatingFeeReservations({ ...reservation(), disbursementRequestId: 'request-1', settlementEvidenceId: 'fee-evidence-2', organizationSettledVnd: '900', systemSettledVnd: '1800' })).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    await expect(releaseOperatingFeeReservations({ disbursementRequestId: 'request-1', releaseEvidenceReference: 'late-release', releaseEvidenceHash: 'hash' })).rejects.toMatchObject({ errorCode: 'CONFLICT' });
  });

  it('đồng bộ phí ròng sau hoàn mà không hạ reservation quá số đã chốt', async () => {
    await reserveVerifiedOperatingFeeSources(reservation());
    await settleOperatingFeeReservations({ ...reservation(), disbursementRequestId: 'request-1', settlementEvidenceId: 'fee-evidence-1', organizationSettledVnd: '900', systemSettledVnd: '1800' });
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => syncOperatingFeeReservationNetInSession(session, {
        ...reservation(), disbursementRequestId: 'request-1', organizationNetVnd: '800', systemNetVnd: '1600'
      }));
    } finally { await session.endSession(); }
    expect(await OperatingFeeReservationModel.find({ status: 'SETTLED' }).sort({ ownerKind: 1 }).select('ownerKind settledVnd').lean()).toEqual([
      expect.objectContaining({ ownerKind: 'ORGANIZATION', settledVnd: '800' }),
      expect.objectContaining({ ownerKind: 'SYSTEM', settledVnd: '1600' })
    ]);
  });

  it('không ghi từng phần khi caller truyền session chưa mở transaction', async () => {
    await reserveVerifiedOperatingFeeSources(reservation());
    const before = await OperatingFeeReservationModel.find().sort({ ownerKind: 1 }).lean();
    const lockBefore = await OperatingFeeReservationLockModel.findOne().lean();
    const session = await mongoose.startSession();
    try {
      await expect(settleOperatingFeeReservationsInSession(session, {
        ...reservation(), settlementEvidenceId: 'fee', organizationSettledVnd: '900', systemSettledVnd: '2001'
      })).rejects.toMatchObject({ errorCode: 'ATOMIC_EVIDENCE_REQUIRED' });
    } finally { await session.endSession(); }
    expect(await OperatingFeeReservationModel.find().sort({ ownerKind: 1 }).lean()).toEqual(before);
    expect(await OperatingFeeReservationLockModel.findOne().lean()).toEqual(lockBefore);
  });

  it('retry giải phóng giữ nguyên chứng từ, từ chối hash khác và chốt sau giải phóng', async () => {
    await reserveVerifiedOperatingFeeSources(reservation());
    await releaseOperatingFeeReservations({ disbursementRequestId: 'request-1', releaseEvidenceReference: 'bank-not-transferred-1', releaseEvidenceHash: 'release-hash-1' });
    await releaseOperatingFeeReservations({ disbursementRequestId: 'request-1', releaseEvidenceReference: 'bank-not-transferred-1', releaseEvidenceHash: 'release-hash-1' });
    expect(await OperatingFeeReservationModel.countDocuments({ status: 'RELEASED', releaseEvidenceHash: 'release-hash-1' })).toBe(2);
    await expect(releaseOperatingFeeReservations({ disbursementRequestId: 'request-1', releaseEvidenceReference: 'bank-not-transferred-1', releaseEvidenceHash: 'changed' })).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    await expect(settleOperatingFeeReservations({ ...reservation(), disbursementRequestId: 'request-1', settlementEvidenceId: 'fee-evidence-late', organizationSettledVnd: '0', systemSettledVnd: '0' })).rejects.toMatchObject({ errorCode: 'CONFLICT' });
  });

  it('rollback khi settle vượt cap và vẫn giữ HELD', async () => {
    await reserveVerifiedOperatingFeeSources(reservation());
    await expect(settleOperatingFeeReservations({ ...reservation(), disbursementRequestId: 'request-1', settlementEvidenceId: 'fee-evidence-over', organizationSettledVnd: '900', systemSettledVnd: '2001' })).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(await OperatingFeeReservationModel.countDocuments({ status: 'HELD', settledVnd: '0', settlementEvidenceId: null })).toBe(2);
  });

  it('cạnh tranh hai request cùng account chỉ một bên chiếm phần tổng còn lại', async () => {
    await seedFunding(10_000, 10_000);
    const results = await Promise.allSettled([
      reserveVerifiedOperatingFeeSources(reservation({ disbursementRequestId: 'race-a', organizationAmountVnd: '7500', systemAmountVnd: '7500', organizationCapEvidenceReference: 'race-a-org', systemCapEvidenceReference: 'race-a-system' })),
      reserveVerifiedOperatingFeeSources(reservation({ disbursementRequestId: 'race-b', organizationAmountVnd: '7500', systemAmountVnd: '7500', organizationCapEvidenceReference: 'race-b-org', systemCapEvidenceReference: 'race-b-system' }))
    ]);
    expect(results.filter(item => item.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(item => item.status === 'rejected')).toHaveLength(1);
    expect(results.find(item => item.status === 'rejected')).toMatchObject({ reason: { errorCode: 'INSUFFICIENT_OPERATING_FUNDS' } });
    expect(await OperatingFeeReservationModel.countDocuments({ status: 'HELD' })).toBe(2);
  });

  it('tiền đã chi vẫn bị trừ, chỉ phần trần chưa dùng được giữ cho lệnh mới', async () => {
    await seedFunding(10_000, 10_000);
    await reserveVerifiedOperatingFeeSources(reservation({ organizationAmountVnd: '10000', systemAmountVnd: '10000' }));
    await settleOperatingFeeReservations({ ...reservation(), disbursementRequestId: 'request-1', settlementEvidenceId: 'actual-fee', organizationSettledVnd: '9000', systemSettledVnd: '9000' });
    const next = reservation({ disbursementRequestId: 'next', organizationCapEvidenceReference: 'next-org', systemCapEvidenceReference: 'next-system', organizationAmountVnd: '1000', systemAmountVnd: '1000' });
    await expect(reserveVerifiedOperatingFeeSources({ ...next, organizationAmountVnd: '1001' })).rejects.toMatchObject({ errorCode: 'INSUFFICIENT_OPERATING_FUNDS' });
    await expect(reserveVerifiedOperatingFeeSources(next)).resolves.toMatchObject({ idempotent: false });
    expect(await OperatingFeeReservationModel.countDocuments({ status: 'SETTLED' })).toBe(2);
    expect(await OperatingFeeReservationModel.countDocuments({ status: 'HELD' })).toBe(2);
  });

  it('hai yêu cầu đủ tiền cùng tạo khóa mới đều thành công', async () => {
    const results = await Promise.all([
      reserveVerifiedOperatingFeeSources(reservation()),
      reserveVerifiedOperatingFeeSources(reservation({ disbursementRequestId: 'next', organizationCapEvidenceReference: 'next-org', systemCapEvidenceReference: 'next-system' }))
    ]);
    expect(results.map(item => item.idempotent)).toEqual([false, false]);
    expect(await OperatingFeeReservationModel.countDocuments({ status: 'HELD' })).toBe(4);
    expect(await OperatingFeeReservationLockModel.countDocuments()).toBe(1);
  });

  it('chốt và giải phóng tranh chấp chỉ có một trạng thái cuối cho cả hai chủ tiền', async () => {
    await reserveVerifiedOperatingFeeSources(reservation());
    const results = await Promise.allSettled([
      settleOperatingFeeReservations({ ...reservation(), disbursementRequestId: 'request-1', settlementEvidenceId: 'actual-fee', organizationSettledVnd: '900', systemSettledVnd: '1800' }),
      releaseOperatingFeeReservations({ disbursementRequestId: 'request-1', releaseEvidenceReference: 'not-transferred', releaseEvidenceHash: 'hash' })
    ]);
    expect(results.filter(item => item.status === 'fulfilled')).toHaveLength(1);
    expect(results.find(item => item.status === 'rejected')).toMatchObject({ reason: { errorCode: 'CONFLICT' } });
    const records = await OperatingFeeReservationModel.find().lean();
    expect(new Set(records.map(item => item.status)).size).toBe(1);
    expect(['SETTLED', 'RELEASED']).toContain(records[0].status);
  });

  it('giải phóng trả lại số dư, replay yêu cầu cũ không tạo giữ chỗ mới', async () => {
    await seedFunding(10_000, 10_000);
    const input = reservation({ organizationAmountVnd: '10000', systemAmountVnd: '10000' });
    await reserveVerifiedOperatingFeeSources(input);
    await releaseOperatingFeeReservations({ disbursementRequestId: 'request-1', releaseEvidenceReference: 'not-transferred', releaseEvidenceHash: 'hash' });
    await expect(reserveVerifiedOperatingFeeSources(input)).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    await expect(reserveVerifiedOperatingFeeSources({ ...input, disbursementRequestId: 'next', organizationCapEvidenceReference: 'next-org', systemCapEvidenceReference: 'next-system' })).resolves.toMatchObject({ idempotent: false });
  });

  it('retry đồng thời cùng yêu cầu chỉ tạo một cặp giữ chỗ', async () => {
    const results = await Promise.all([reserveVerifiedOperatingFeeSources(reservation()), reserveVerifiedOperatingFeeSources(reservation())]);
    expect(results.map(item => item.idempotent).sort()).toEqual([false, true]);
    expect(results[0].organizationReservationId).toBe(results[1].organizationReservationId);
    expect(results[0].systemReservationId).toBe(results[1].systemReservationId);
    expect(await OperatingFeeReservationModel.countDocuments()).toBe(2);
  });

  it('không dùng tiền của tổ chức khác hoặc tài khoản khác để bù nguồn thiếu', async () => {
    await seedFunding(10_000, 10_000);
    await funding({ fundingId: 'other-owner', orderCode: 'other-owner', bankTransactionKey: 'other-owner', ownerId: 'org-2' });
    await funding({ fundingId: 'other-account', orderCode: 'other-account', bankTransactionKey: 'other-account', treasuryAccountHash: 'other-account' });
    await expect(reserveVerifiedOperatingFeeSources(reservation({ organizationAmountVnd: '10001', systemAmountVnd: '0' }))).rejects.toMatchObject({ errorCode: 'INSUFFICIENT_OPERATING_FUNDS' });
    expect(await OperatingFeeReservationModel.countDocuments()).toBe(0);
  });

  it('đọc đủ hơn một trang nguồn nạp, không làm mất tiền ở biên trang', async () => {
    for (let index = 0; index < 50; index += 1) {
      await funding({ fundingId: `page-${index}`, orderCode: `page-${index}`, bankTransactionKey: `page-${index}`, amountVnd: 10_000 });
    }
    await expect(reserveVerifiedOperatingFeeSources(reservation({ organizationAmountVnd: '600001', systemAmountVnd: '0' }))).rejects.toMatchObject({ errorCode: 'INSUFFICIENT_OPERATING_FUNDS' });
    await expect(reserveVerifiedOperatingFeeSources(reservation({ organizationAmountVnd: '600000', systemAmountVnd: '0' }))).resolves.toMatchObject({ idempotent: false });
  });

  it('trừ cả khoản đang giữ và đã chi ở trang lịch sử thứ hai', async () => {
    await seedFunding(100_000, 100_000);
    await reserveVerifiedOperatingFeeSources(reservation({ organizationAmountVnd: '1000', systemAmountVnd: '1000' }));
    const templates = await OperatingFeeReservationModel.find({ disbursementRequestId: 'request-1' }).select('-_id -__v').lean<OperatingFeeReservationRecord[]>().exec();
    const records = Array.from({ length: 50 }, (_, index) => templates.map(template => ({
      ...template, reservationId: `history-${index}-${template.ownerKind}`, disbursementRequestId: `history-${index}`,
      capEvidenceReference: `history-${index}-${template.ownerKind}`,
      status: index % 2 === 0 ? 'HELD' as const : 'SETTLED' as const,
      settledVnd: index % 2 === 0 ? '0' : '900', settlementEvidenceId: index % 2 === 0 ? null : `fee-${index}`
    }))).flat();
    await OperatingFeeReservationModel.insertMany(records);
    // 26 khoản giữ 1.000 + 25 khoản đã chi 900 = 48.500 của mỗi chủ tiền.
    const next = reservation({ disbursementRequestId: 'next', organizationCapEvidenceReference: 'next-org', systemCapEvidenceReference: 'next-system', organizationAmountVnd: '51500', systemAmountVnd: '51500' });
    await expect(reserveVerifiedOperatingFeeSources({ ...next, systemAmountVnd: '51501' })).rejects.toMatchObject({ errorCode: 'INSUFFICIENT_OPERATING_FUNDS' });
    await expect(reserveVerifiedOperatingFeeSources(next)).resolves.toMatchObject({ idempotent: false });
  });

  it.each(['-1', '01', '1.5', '1e3', ' 1', (1n << 256n).toString()])('từ chối số tiền không chính tắc %s trước khi giữ chỗ', async amount => {
    await expect(reserveVerifiedOperatingFeeSources(reservation({ organizationAmountVnd: amount }))).rejects.toMatchObject({ errorCode: 'VALIDATION_ERROR' });
    expect(await OperatingFeeReservationModel.countDocuments()).toBe(0);
    expect(await OperatingFeeReservationLockModel.countDocuments()).toBe(0);
  });

  it('chốt phí bằng không trả lại toàn bộ phần giữ, vẫn lưu chứng từ chốt', async () => {
    await seedFunding(10_000, 10_000);
    const input = reservation({ organizationAmountVnd: '10000', systemAmountVnd: '10000' });
    await reserveVerifiedOperatingFeeSources(input);
    await settleOperatingFeeReservations({ ...reservation(), disbursementRequestId: 'request-1', settlementEvidenceId: 'zero-fee', organizationSettledVnd: '0', systemSettledVnd: '0' });
    expect(await OperatingFeeReservationModel.countDocuments({ status: 'SETTLED', settledVnd: '0', settlementEvidenceId: 'zero-fee' })).toBe(2);
    await expect(reserveVerifiedOperatingFeeSources({ ...input, disbursementRequestId: 'next', organizationCapEvidenceReference: 'next-org', systemCapEvidenceReference: 'next-system' })).resolves.toMatchObject({ idempotent: false });
  });

  it('giữ và chốt hai tài khoản riêng, không bù chéo khi một bên thiếu tiền', async () => {
    await OperatingFundingModel.deleteMany({});
    await funding({ treasuryAccountHash: 'z-organization', amountVnd: 10_000 });
    await funding({ fundingId: 'system', orderCode: 'system', bankTransactionKey: 'system', ownerKind: 'SYSTEM', ownerId: 'SYSTEM', treasuryAccountHash: 'a-system', amountVnd: 10_000 });
    const input = reservation({ organizationTreasuryAccountHash: 'z-organization', systemTreasuryAccountHash: 'a-system', organizationAmountVnd: '10000', systemAmountVnd: '10000' });
    await reserveVerifiedOperatingFeeSources(input);
    expect(await OperatingFeeReservationLockModel.countDocuments()).toBe(2);
    await settleOperatingFeeReservations({ ...input, disbursementRequestId: 'request-1', settlementEvidenceId: 'fee', organizationSettledVnd: '10000', systemSettledVnd: '0' });
    const next = { ...input, disbursementRequestId: 'next', organizationCapEvidenceReference: 'next-org', systemCapEvidenceReference: 'next-system' };
    await expect(reserveVerifiedOperatingFeeSources({ ...next, organizationAmountVnd: '1' })).rejects.toMatchObject({ errorCode: 'INSUFFICIENT_OPERATING_FUNDS' });
    await expect(reserveVerifiedOperatingFeeSources({ ...next, organizationAmountVnd: '0' })).resolves.toMatchObject({ idempotent: false });
  });

  it('cộng nguồn vượt miền số nguyên an toàn của Number bằng BigInt chính xác', async () => {
    await seedFunding(Number.MAX_SAFE_INTEGER, 10_000);
    await funding({ fundingId: 'large', orderCode: 'large', bankTransactionKey: 'large', amountVnd: Number.MAX_SAFE_INTEGER });
    const exact = 2n * BigInt(Number.MAX_SAFE_INTEGER);
    await expect(reserveVerifiedOperatingFeeSources(reservation({ organizationAmountVnd: (exact + 1n).toString(), systemAmountVnd: '0' }))).rejects.toMatchObject({ errorCode: 'INSUFFICIENT_OPERATING_FUNDS' });
    await expect(reserveVerifiedOperatingFeeSources(reservation({ organizationAmountVnd: exact.toString(), systemAmountVnd: '0' }))).resolves.toMatchObject({ organizationAmountVnd: exact.toString() });
  });

  it.each(['claim-first', 'release-first', 'release-race', 'two-workers', 'failed-provider', 'callback-rollback', 'missing-fees'])('claim thường bảo toàn giữ phí: %s', async scenario => {
    const previousLedger = process.env.ENABLE_OPERATING_FEE_LEDGER;
    const previousTreasury = process.env.PAYOS_TREASURY_ACCOUNT_NUMBER;
    process.env.ENABLE_OPERATING_FEE_LEDGER = 'true';
    process.env.PAYOS_TREASURY_ACCOUNT_NUMBER = FEE_TEST_TREASURY_ACCOUNT;
    try {
      await OperatingFundingModel.deleteMany({});
      await funding({ treasuryAccountHash: FEE_TEST_ACCOUNT_HASH });
      await funding({ fundingId: 'normal-system', orderCode: 'normal-system', bankTransactionKey: 'normal-system', ownerKind: 'SYSTEM', ownerId: 'SYSTEM', treasuryAccountHash: FEE_TEST_ACCOUNT_HASH });
      await reserveVerifiedOperatingFeeSources(reservation({ organizationTreasuryAccountHash: FEE_TEST_ACCOUNT_HASH, systemTreasuryAccountHash: FEE_TEST_ACCOUNT_HASH }));
      await seedOperatingFeeRequest({ status: 'APPROVED', payosTransferAttemptCount: 0, transferIdempotencyKey: null, payosTransferStatus: null });
      const releaseInput = { disbursementRequestId: 'request-1', releaseEvidenceReference: 'pre-dispatch-cancel', releaseEvidenceHash: 'release-hash' };
      /** Claim ghi bản ghi nghiệp vụ thật; lỗi sau write kiểm rollback cả attempt lẫn khóa phí. */
      const claim = () => withOperatingFeeReservationClaim('request-1', 'org-1', async session => {
        const updated = await updateDisbursementByRequestIdWithCondition('request-1', { status: 'APPROVED', payosTransferAttemptCount: { $lt: 1 } },
          { payosTransferAttemptCount: 1, payosTransferStatus: 'PROCESSING', transferIdempotencyKey: 'normal-key' }, session);
        if (scenario === 'callback-rollback') throw new Error('rollback-after-claim');
        return updated;
      });
      if (scenario === 'callback-rollback' || scenario === 'missing-fees') {
        if (scenario === 'missing-fees') await OperatingFeeReservationModel.deleteOne({ ownerKind: 'SYSTEM' });
        const lockBefore = await OperatingFeeReservationLockModel.findOne().lean();
        await expect(claim()).rejects.toMatchObject(scenario === 'callback-rollback' ? { message: 'rollback-after-claim' } : { errorCode: 'OPERATING_FEE_RESERVATION_REQUIRED' });
        expect(await findDisbursementByRequestId('request-1')).toMatchObject({ payosTransferAttemptCount: 0, payosTransferStatus: null, transferIdempotencyKey: null });
        expect(await OperatingFeeReservationLockModel.findOne().lean()).toEqual(lockBefore);
        return;
      }
      if (scenario === 'release-first') {
        await releaseOperatingFeeReservations(releaseInput);
        await expect(claim()).rejects.toMatchObject({ errorCode: 'OPERATING_FEE_RESERVATION_REQUIRED' });
        expect(await findDisbursementByRequestId('request-1')).toMatchObject({ payosTransferAttemptCount: 0 });
        return;
      }
      if (scenario === 'release-race') {
        const results = await Promise.allSettled([claim(), releaseOperatingFeeReservations(releaseInput)]);
        expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
        const claimed = results[0].status === 'fulfilled';
        expect(await findDisbursementByRequestId('request-1')).toMatchObject({ payosTransferAttemptCount: claimed ? 1 : 0 });
        expect(await OperatingFeeReservationModel.countDocuments({ status: claimed ? 'HELD' : 'RELEASED' })).toBe(2);
        return;
      }
      if (scenario === 'two-workers') {
        const results = await Promise.all([claim(), claim()]);
        expect(results.filter(Boolean)).toHaveLength(1);
      } else {
        expect(await claim()).toMatchObject({ payosTransferAttemptCount: 1, transferIdempotencyKey: 'normal-key' });
      }
      if (scenario === 'failed-provider') await updateDisbursementByRequestIdWithCondition('request-1', {}, { payosTransferStatus: 'FAILED' });
      await expect(releaseOperatingFeeReservations(releaseInput)).rejects.toMatchObject({ errorCode: 'CONFLICT' });
      expect(await OperatingFeeReservationModel.countDocuments({ status: 'HELD' })).toBe(2);
    } finally {
      if (previousLedger === undefined) delete process.env.ENABLE_OPERATING_FEE_LEDGER; else process.env.ENABLE_OPERATING_FEE_LEDGER = previousLedger;
      if (previousTreasury === undefined) delete process.env.PAYOS_TREASURY_ACCOUNT_NUMBER; else process.env.PAYOS_TREASURY_ACCOUNT_NUMBER = previousTreasury;
    }
  });

  it.each(['claimed', 'two-workers', 'release-first', 'release-race', 'cancel-first', 'cancel-race', 'wrong-owner', 'wrong-account', 'missing-reservation', 'missing-lock', 'ledger-disabled', 'missing-approval', 'missing-execution'])('claim CERF bảo toàn giữ phí: %s', async scenario => {
    const previousLedger = process.env.ENABLE_OPERATING_FEE_LEDGER;
    const previousTreasury = process.env.PAYOS_TREASURY_ACCOUNT_NUMBER;
    const treasuryAccount = 'treasury-atomic';
    const accountHash = id(treasuryAccount);
    process.env.ENABLE_OPERATING_FEE_LEDGER = 'true';
    process.env.PAYOS_TREASURY_ACCOUNT_NUMBER = treasuryAccount;
    try {
      await OperatingFundingModel.deleteMany({});
      await funding({ treasuryAccountHash: accountHash });
      await funding({ fundingId: 'funding-system', orderCode: 'order-system', ownerKind: 'SYSTEM', ownerId: 'SYSTEM', createdBy: 'admin', bankTransactionKey: 'bank-system', treasuryAccountHash: accountHash });
      const input = reservation({ organizationTreasuryAccountHash: accountHash, systemTreasuryAccountHash: accountHash });
      await reserveVerifiedOperatingFeeSources(input);
      await bindEmergencyExecution({ emergencyRequestId: 'request-1', chainId: 80002, vaultAddress: '0x1111111111111111111111111111111111111111', onChainRequestId: '1', vendorRef: 'vendor-ref', creationTransactionHash: '0xcreate' });
      await updateEmergencyExecution('request-1', { approvalTransactionHash: '0xapprove' });

      const releaseInput = { disbursementRequestId: 'request-1', releaseEvidenceReference: 'not-transferred', releaseEvidenceHash: 'hash' };
      const cancellation = { reason: 'Hủy trước khi gửi lệnh ngân hàng', reasonHash: `0x${'a'.repeat(64)}`, requestedBy: 'owner', requestedAt: new Date('2026-10-10T00:00:00Z') };
      if (scenario === 'ledger-disabled') {
        process.env.ENABLE_OPERATING_FEE_LEDGER = 'false';
        await OperatingFeeReservationModel.deleteMany({});
        await OperatingFeeReservationLockModel.deleteMany({});
        expect(await claimEmergencyPayoutWithOperatingFees('request-1', 'org-1')).toBe(true);
        expect(await claimEmergencyPayoutWithOperatingFees('request-1', 'org-1')).toBe(false);
        expect(await findEmergencyExecution('request-1')).toMatchObject({ payoutStatus: 'PROCESSING' });
        expect(await OperatingFeeReservationModel.countDocuments()).toBe(0);
        return;
      }
      if (scenario === 'missing-approval' || scenario === 'missing-execution') {
        if (scenario === 'missing-approval') await updateEmergencyExecution('request-1', { approvalTransactionHash: null });
        else await mongoose.connection.collection(EMERGENCY_EXECUTION_COLLECTION).deleteMany({});
        expect(await claimEmergencyPayoutWithOperatingFees('request-1', 'org-1')).toBe(false);
        expect(await findEmergencyExecution('request-1')).toEqual(scenario === 'missing-execution' ? null : expect.objectContaining({ payoutStartedAt: null, payoutStatus: 'NOT_STARTED' }));
        expect(await OperatingFeeReservationModel.countDocuments({ status: 'HELD' })).toBe(2);
        return;
      }
      if (['wrong-owner', 'wrong-account', 'missing-reservation', 'missing-lock'].includes(scenario)) {
        if (scenario === 'wrong-account') {
          process.env.PAYOS_TREASURY_ACCOUNT_NUMBER = 'other-treasury';
          await OperatingFeeReservationLockModel.create({ scopeKey: id('other-treasury'), treasuryAccountHash: id('other-treasury'), revision: 0, updatedAt: new Date() });
        }
        if (scenario === 'missing-reservation') await OperatingFeeReservationModel.deleteOne({ ownerKind: 'SYSTEM' });
        if (scenario === 'missing-lock') await OperatingFeeReservationLockModel.deleteMany({});
        const before = await OperatingFeeReservationLockModel.find().lean();
        await expect(claimEmergencyPayoutWithOperatingFees('request-1', scenario === 'wrong-owner' ? 'other-owner' : 'org-1'))
          .rejects.toMatchObject({ errorCode: scenario === 'missing-lock' ? 'CONFLICT' : 'OPERATING_FEE_RESERVATION_REQUIRED' });
        expect(await findEmergencyExecution('request-1')).toMatchObject({ payoutStartedAt: null, payoutStatus: 'NOT_STARTED' });
        expect(await OperatingFeeReservationLockModel.find().lean()).toEqual(before);
        return;
      }
      if (scenario === 'release-first') {
        await releaseOperatingFeeReservations(releaseInput);
        await expect(claimEmergencyPayoutWithOperatingFees('request-1', 'org-1')).rejects.toMatchObject({ errorCode: 'OPERATING_FEE_RESERVATION_REQUIRED' });
        expect(await findEmergencyExecution('request-1')).toMatchObject({ payoutStartedAt: null, payoutStatus: 'NOT_STARTED' });
        expect(await OperatingFeeReservationModel.countDocuments({ status: 'RELEASED' })).toBe(2);
        return;
      }
      if (scenario === 'cancel-first') {
        expect(await claimEmergencyCancellation('request-1', cancellation)).toBe(true);
        expect(await claimEmergencyPayoutWithOperatingFees('request-1', 'org-1')).toBe(false);
        expect(await findEmergencyExecution('request-1')).toMatchObject({ payoutStartedAt: null, payoutStatus: 'NOT_STARTED' });
        expect(await OperatingFeeReservationModel.countDocuments({ status: 'HELD' })).toBe(2);
        return;
      }
      if (scenario === 'release-race') {
        const results = await Promise.allSettled([claimEmergencyPayoutWithOperatingFees('request-1', 'org-1'), releaseOperatingFeeReservations(releaseInput)]);
        expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
        const claimed = results[0].status === 'fulfilled';
        if (claimed) expect(results[0]).toMatchObject({ value: true });
        expect(await findEmergencyExecution('request-1')).toMatchObject({ payoutStatus: claimed ? 'PROCESSING' : 'NOT_STARTED' });
        expect(await OperatingFeeReservationModel.countDocuments({ status: claimed ? 'HELD' : 'RELEASED' })).toBe(2);
        return;
      }
      if (scenario === 'cancel-race') {
        const results = await Promise.all([claimEmergencyPayoutWithOperatingFees('request-1', 'org-1'), claimEmergencyCancellation('request-1', cancellation)]);
        expect(results.filter(Boolean)).toHaveLength(1);
        expect(await findEmergencyExecution('request-1')).toMatchObject({ payoutStatus: results[0] ? 'PROCESSING' : 'NOT_STARTED', cancellation: results[0] ? null : expect.objectContaining({ reasonHash: cancellation.reasonHash }) });
        expect(await OperatingFeeReservationModel.countDocuments({ status: 'HELD' })).toBe(2);
        return;
      }
      if (scenario === 'two-workers') {
        const results = await Promise.all([claimEmergencyPayoutWithOperatingFees('request-1', 'org-1'), claimEmergencyPayoutWithOperatingFees('request-1', 'org-1')]);
        expect(results.sort()).toEqual([false, true]);
        expect(await OperatingFeeReservationModel.countDocuments({ status: 'HELD' })).toBe(2);
        return;
      }
      await expect(claimEmergencyPayoutWithOperatingFees('request-1', 'org-1')).resolves.toBe(true);
      const execution = await findEmergencyExecution('request-1');
      expect(execution?.payoutStatus).toBe('PROCESSING');
      expect(execution?.payoutStartedAt).toBeInstanceOf(Date);
      await expect(releaseOperatingFeeReservations({ disbursementRequestId: 'request-1', releaseEvidenceReference: 'not-transferred', releaseEvidenceHash: 'hash' })).rejects.toMatchObject({ errorCode: 'CONFLICT' });
      expect(await OperatingFeeReservationModel.countDocuments({ status: 'HELD' })).toBe(2);
    } finally {
      if (previousLedger === undefined) delete process.env.ENABLE_OPERATING_FEE_LEDGER; else process.env.ENABLE_OPERATING_FEE_LEDGER = previousLedger;
      if (previousTreasury === undefined) delete process.env.PAYOS_TREASURY_ACCOUNT_NUMBER; else process.env.PAYOS_TREASURY_ACCOUNT_NUMBER = previousTreasury;
    }
  });
});
