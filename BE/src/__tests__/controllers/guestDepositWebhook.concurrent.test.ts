import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
const mocks = vi.hoisted(() => ({ mint: vi.fn() }));
vi.mock('../../services/guestDepositService', () => ({ mintAndAutoDonate: mocks.mint }));
vi.mock('../../services/zeroDevService', () => ({}));
vi.mock('../../config/logger', () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
import { GuestDepositTransactionModel } from '../../models/guestDepositModel';
import { TreasuryPaymentEvidenceModel } from '../../models/treasuryPaymentEvidenceModel';
import { claimGuestDepositPayment } from '../../repositories/guestDepositRepository';
import { handleGuestDepositWebhook } from '../../controllers/guestDepositController';

let mongo: MongoMemoryServer;
const key = 'guest-deposit-cas-local-test';
const orderCode = '8123456789';
/** HMAC thật để race đi qua đủ biên chứng từ và CAS Mongo, chỉ mock tác vụ on-chain. */
function proof() {
  const data = { orderCode: Number(orderCode), amount: 100000, code: '00', currency: 'VND', reference: 'BANK-1', accountNumber: '00112233' };
  const canonical = Object.entries(data).sort(([left], [right]) => left.localeCompare(right)).map(([name, value]) => `${name}=${String(value)}`).join('&');
  return { data, signature: createHmac('sha256', key).update(canonical).digest('hex') };
}
/** Gọi handler thật; response không chứa chứng từ gốc hoặc chữ ký ngân hàng. */
async function invoke() {
  const response = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() };
  await handleGuestDepositWebhook({ body: proof(), headers: {} } as Request, response as unknown as Response);
  return response;
}

describe('G4 guest deposit claim nguyên tử', () => {
  beforeAll(async () => {
    mongo = await MongoMemoryServer.create(); await mongoose.connect(mongo.getUri());
    await Promise.all([GuestDepositTransactionModel.init(), TreasuryPaymentEvidenceModel.init()]);
    vi.stubEnv('PAYOS_CHECKSUM_KEY', key); vi.stubEnv('PAYOS_TREASURY_ACCOUNT_NUMBER', '00112233');
  });
  afterAll(async () => { vi.unstubAllEnvs(); await mongoose.disconnect(); await mongo.stop(); });
  beforeEach(async () => {
    vi.clearAllMocks(); mocks.mint.mockResolvedValue(undefined);
    await Promise.all([GuestDepositTransactionModel.deleteMany({}), TreasuryPaymentEvidenceModel.deleteMany({})]);
    await GuestDepositTransactionModel.create({ id: 'guest-deposit', orderCode, guestSessionId: 'session', walletAddress: '0x1111111111111111111111111111111111111111',
      projectId: 'project', amount: 100000, amountVnd: 100000, paymentUrl: 'https://pay.payos.vn/test', returnUrl: 'https://example.test/return',
      status: 'PENDING_PAYMENT', userOpHash: null, createdAt: new Date(), updatedAt: new Date() });
  });

  it('hai callback thật chỉ giữ một nguồn và khởi chạy mint một lần', async () => {
    const results = await Promise.all([invoke(), invoke()]);
    for (const result of results) expect(result.status).toHaveBeenCalledWith(200);
    expect(mocks.mint).toHaveBeenCalledOnce(); expect(await TreasuryPaymentEvidenceModel.countDocuments()).toBe(1);
    expect(await GuestDepositTransactionModel.findOne({}).lean()).toMatchObject({ status: 'PAYMENT_CONFIRMED', payosTransactionId: 'BANK-1' });
    await invoke(); expect(mocks.mint).toHaveBeenCalledOnce();
  });

  it('callback thất bại cũ không ghi đè xác nhận thanh toán vừa commit', async () => {
    const stale = (await GuestDepositTransactionModel.findOne({}).lean())!;
    await invoke();
    expect(await claimGuestDepositPayment(stale, 'FAILED', null)).toBeNull();
    expect(await GuestDepositTransactionModel.findOne({}).lean()).toMatchObject({ status: 'PAYMENT_CONFIRMED', payosTransactionId: 'BANK-1', errorMessage: null });
  });

  it('tuple của đơn đổi sau khi đọc thì không claim bằng chứng từ cũ', async () => {
    const stale = (await GuestDepositTransactionModel.findOne({}).lean())!;
    await GuestDepositTransactionModel.updateOne({}, { $set: { amountVnd: 100001 } });
    expect(await claimGuestDepositPayment(stale, 'PAYMENT_CONFIRMED', 'BANK-1')).toBeNull();
    expect(await GuestDepositTransactionModel.findOne({}).lean()).toMatchObject({ status: 'PENDING_PAYMENT' });
  });
});
