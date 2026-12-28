import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';
const mocks = vi.hoisted(() => ({ find: vi.fn(), update: vi.fn(), claim: vi.fn(), mint: vi.fn(), retain: vi.fn() }));
vi.mock('../../services/treasuryPaymentEvidence.service', () => ({ retainTreasuryPaymentEvidence: mocks.retain }));
vi.mock('../../repositories/guestDepositRepository', () => ({ findGuestDepositByOrderCodeRepo: mocks.find, updateGuestDepositStatus: mocks.update, claimGuestDepositPayment: mocks.claim }));
vi.mock('../../services/guestDepositService', () => ({ mintAndAutoDonate: mocks.mint }));
vi.mock('../../services/zeroDevService', () => ({}));
vi.mock('../../config/logger', () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
import { handleGuestDepositWebhook } from '../../controllers/guestDepositController';
const key = 'guest-deposit-proof-local-test';
const orderCode = '8123456789';

/** HMAC thật cho fixture ngân hàng, envelope ngoài chữ ký có thể được thay độc lập. */
function proof(changes: Record<string, unknown> = {}) {
  const data = { orderCode: Number(orderCode), amount: 100000, code: '00', currency: 'VND', reference: 'BANK-1', accountNumber: '00112233', ...changes };
  const canonical = Object.entries(data).sort(([left], [right]) => left.localeCompare(right)).map(([name, value]) => `${name}=${String(value)}`).join('&');
  return { data, signature: createHmac('sha256', key).update(canonical).digest('hex') };
}

/** Chạy handler thật và theo dõi biên ghi trạng thái/khởi tạo mint. */
async function invoke(body: unknown) {
  const response = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() };
  await handleGuestDepositWebhook({ body, headers: {} } as Request, response as unknown as Response);
  return response;
}

describe('G4 chứng từ guest deposit', () => {
  beforeEach(() => {
    vi.clearAllMocks(); vi.stubEnv('PAYOS_CHECKSUM_KEY', key); vi.stubEnv('PAYOS_TREASURY_ACCOUNT_NUMBER', '00112233');
    mocks.find.mockResolvedValue({ id: 'guest-deposit', orderCode, amountVnd: 100000, amount: 100000, status: 'PENDING_PAYMENT', userOpHash: '0xuserop' });
    mocks.claim.mockImplementation(async source => source);
  });
  afterEach(() => vi.unstubAllEnvs());
  it('sai HMAC không cập nhật tiền hoặc mint', async () => {
    const payload = proof(); payload.signature = '0'.repeat(64); await invoke(payload);
    expect(mocks.update).not.toHaveBeenCalled(); expect(mocks.mint).not.toHaveBeenCalled();
  });
  it('thành công ngoài chữ ký không ghi đè mã thất bại đã ký', async () => {
    await invoke({ ...proof({ code: '01', status: 'PAID' }), code: '00', status: 'SUCCESS' });
    expect(mocks.claim).toHaveBeenCalledWith(expect.objectContaining({ orderCode }), 'FAILED', null);
    expect(mocks.mint).not.toHaveBeenCalled();
  });
  it.each([{ amount: 99999 }, { amount: '100000' }, { currency: 'USD' }, { reference: '' }, { accountNumber: 'other' }])('tuple sai %j không ghi tiền', async changes => {
    expect((await invoke(proof(changes))).status).toHaveBeenCalledWith(409);
    expect(mocks.update).not.toHaveBeenCalled(); expect(mocks.mint).not.toHaveBeenCalled();
  });
  it('không dùng chữ ký order khác để xác nhận đơn ở envelope', async () => {
    expect((await invoke({ ...proof(), orderCode: '999' })).status).toHaveBeenCalledWith(409);
    expect(mocks.update).not.toHaveBeenCalled();
  });
  it('chứng từ đúng mở bước chờ UserOp hiện tại', async () => {
    expect((await invoke(proof())).status).toHaveBeenCalledWith(200);
    expect(mocks.claim).toHaveBeenCalledWith(expect.objectContaining({ orderCode }), 'PAYMENT_CONFIRMED', 'BANK-1');
    expect(mocks.retain).toHaveBeenCalledWith(expect.objectContaining({ flow: 'GUEST_DEPOSIT', sourceId: 'guest-deposit', orderCode, amountVnd: 100000 }));
  });
  it('replay đã hoàn tất bổ sung chứng từ, không claim hoặc mint lại', async () => {
    mocks.find.mockResolvedValue({ id: 'guest-deposit', orderCode, amountVnd: 100000, amount: 100000, status: 'DONATION_COMPLETED' });
    expect((await invoke(proof())).status).toHaveBeenCalledWith(200);
    expect(mocks.retain).toHaveBeenCalledOnce(); expect(mocks.claim).not.toHaveBeenCalled(); expect(mocks.mint).not.toHaveBeenCalled();
  });
  it('callback thua CAS không chạy mint dù đã đọc trạng thái pending', async () => {
    mocks.find.mockResolvedValue({ id: 'guest-deposit', orderCode, amountVnd: 100000, amount: 100000, status: 'PENDING_PAYMENT', userOpHash: null });
    mocks.claim.mockResolvedValue(null); await invoke(proof());
    expect(mocks.mint).not.toHaveBeenCalled();
  });
});
