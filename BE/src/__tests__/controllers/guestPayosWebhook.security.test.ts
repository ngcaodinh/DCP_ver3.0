import { createHmac, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
const mocks = vi.hoisted(() => ({ mint: vi.fn(), relay: vi.fn(), receipt: vi.fn(), donation: vi.fn() }));
vi.mock('../../services/guestRelayDonationService', () => ({ executeGuestRelayedDonation: mocks.relay }));
vi.mock('../../models/donationModel', () => ({ upsertDonationByTransactionHash: mocks.donation }));
vi.mock('../../config/logger', () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
vi.mock('ethers', async original => {
  const real = await original<typeof import('ethers')>();
  return { ...real, ethers: { ...real.ethers,
    JsonRpcProvider: class { getTransactionReceipt = mocks.receipt; }, Wallet: class {}, Contract: class { mintFromBackend = mocks.mint; } } };
});
import { GuestPayosDonationModel, type GuestPayosDonation } from '../../models/guestPayosDonationModel';
import { TreasuryPaymentEvidenceModel } from '../../models/treasuryPaymentEvidenceModel';
import { handleGuestPayosWebhook } from '../../controllers/guestPayosWebhookController';
let mongo: MongoMemoryServer;
const key = 'guest-webhook-hmac-local-test';
const orderCode = '8123456789';

/** Ký dữ liệu fixture bằng HMAC thật, giữ envelope bên ngoài độc lập để kiểm chống ghi đè. */
function proof(changes: Record<string, unknown> = {}) {
  const data = { orderCode: Number(orderCode), amount: 100000, code: '00', currency: 'VND', reference: 'BANK-1', accountNumber: '00112233', ...changes };
  const canonical = Object.entries(data).sort(([left], [right]) => left.localeCompare(right)).map(([name, value]) => `${name}=${String(value)}`).join('&');
  return { data, signature: createHmac('sha256', key).update(canonical).digest('hex') };
}

/** Gọi handler thật với response Express tối thiểu để không mở cổng mạng. */
async function invoke(body: unknown) {
  const response = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() };
  await handleGuestPayosWebhook({ body, headers: {} } as Request, response as unknown as Response);
  return response;
}

describe('G4 đầu vào guest PayOS phải có chứng từ xác thực', () => {
  beforeAll(async () => {
    mongo = await MongoMemoryServer.create(); await mongoose.connect(mongo.getUri()); await Promise.all([GuestPayosDonationModel.init(), TreasuryPaymentEvidenceModel.init()]);
    vi.stubEnv('PAYOS_CHECKSUM_KEY', key); vi.stubEnv('PAYOS_TREASURY_ACCOUNT_NUMBER', '00112233');
    vi.stubEnv('BLOCKCHAIN_RPC_URL', 'https://rpc.test'); vi.stubEnv('CHARITY_TOKEN_CONTRACT_ADDRESS', '0x1111111111111111111111111111111111111111');
    vi.stubEnv('BACKEND_MINTER_PRIVATE_KEY', 'local-test-wallet-is-mocked');
  });
  afterAll(async () => { vi.unstubAllEnvs(); await mongoose.disconnect(); await mongo.stop(); });
  beforeEach(async () => {
    vi.clearAllMocks(); await Promise.all([GuestPayosDonationModel.deleteMany({}), TreasuryPaymentEvidenceModel.deleteMany({})]);
    mocks.mint.mockResolvedValue({ wait: async () => ({ hash: '0xmint', blockNumber: 100 }) });
    mocks.relay.mockResolvedValue({ transactionHash: '0xrelay' }); mocks.receipt.mockResolvedValue({ blockNumber: 101 });
    await GuestPayosDonationModel.create({ id: randomUUID(), orderCode, guestSessionId: 'guest', walletAddress: '0x2222222222222222222222222222222222222222',
      projectId: '1', amount: 100000, status: 'PENDING_PAYMENT', paymentUrl: 'https://pay.payos.vn/web/test', returnUrl: 'https://local.test', createdAt: new Date(), updatedAt: new Date() });
  });

  it('checksum sai không được mint dù payload tự khai thành công', async () => {
    const payload = proof(); payload.signature = '0'.repeat(64);
    expect((await invoke(payload)).status).toHaveBeenCalledWith(403);
    expect(mocks.mint).not.toHaveBeenCalled(); expect(mocks.relay).not.toHaveBeenCalled();
    expect((await GuestPayosDonationModel.findOne({ orderCode }).lean<GuestPayosDonation>())?.status).toBe('PENDING_PAYMENT');
  });

  it.each([{ amount: 99999 }, { amount: 100000.5 }, { amount: '100000' }, { currency: 'USD' }, { reference: '' }, { accountNumber: 'other-account' }])('chứng từ ký đúng nhưng tuple sai %j không mint', async changes => {
    expect((await invoke(proof(changes))).status).toHaveBeenCalledWith(409);
    expect(mocks.mint).not.toHaveBeenCalled(); expect(mocks.relay).not.toHaveBeenCalled();
  });

  it('envelope chưa ký không ghi đè orderCode, số tiền hoặc biến thất bại thành thành công', async () => {
    const response = await invoke({ ...proof({ code: '01', status: 'PAID' }), orderCode: '999', code: '00', amount: 999999, status: 'SUCCESS' });
    expect(response.status).toHaveBeenCalledWith(200);
    expect(mocks.mint).not.toHaveBeenCalled();
    expect((await GuestPayosDonationModel.findOne({ orderCode }).lean<GuestPayosDonation>())?.status).toBe('FAILED');
  });

  it('chỉ một callback đồng thời được mint/relay, giữ chứng từ gốc riêng để G4 đọc lại', async () => {
    const payload = proof();
    await Promise.all([invoke(payload), invoke(payload)]);
    await vi.waitFor(async () => expect((await GuestPayosDonationModel.findOne({ orderCode }).lean<GuestPayosDonation>())?.status).toBe('COMPLETED'));
    expect(mocks.mint).toHaveBeenCalledOnce(); expect(mocks.relay).toHaveBeenCalledOnce();
    expect(mocks.mint).toHaveBeenCalledWith('0x2222222222222222222222222222222222222222', 100000n, `PAYTING_DONATE_${orderCode}`);
    expect(await GuestPayosDonationModel.findOne({ orderCode }).lean()).not.toHaveProperty('bankEvidence');
    expect(await GuestPayosDonationModel.findOne({ orderCode }).select('+bankEvidence').lean()).toMatchObject({ bankEvidence: payload, bankConfirmedAt: expect.any(Date) });
    await invoke(payload); expect(mocks.mint).toHaveBeenCalledOnce();
    expect(await TreasuryPaymentEvidenceModel.countDocuments({ flow: 'GUEST_DONATION' })).toBe(1);
  });

  it('payload phẳng có chữ ký hợp lệ vẫn hoạt động, thiếu chữ ký không thay trạng thái', async () => {
    expect((await invoke({ code: '00', orderCode, amount: 100000 })).status).toHaveBeenCalledWith(200);
    expect(mocks.mint).not.toHaveBeenCalled();
    const payload = proof(); await invoke({ ...payload.data, signature: payload.signature });
    await vi.waitFor(async () => expect((await GuestPayosDonationModel.findOne({ orderCode }).lean<GuestPayosDonation>())?.status).toBe('COMPLETED'));
    expect(mocks.mint).toHaveBeenCalledOnce();
  });
});
