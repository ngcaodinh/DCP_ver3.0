import { createHmac } from 'node:crypto';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as deposits from '../../models/depositModel';
import { TreasuryPaymentEvidenceModel } from '../../models/treasuryPaymentEvidenceModel';

const mocks = vi.hoisted(() => ({ mint: vi.fn(), paymentStatus: vi.fn() }));
vi.mock('../../services/blockchainMintService', () => ({ mintTokenForDeposit: mocks.mint }));
vi.mock('../../services/payosService', async importOriginal => ({
  ...await importOriginal<typeof import('../../services/payosService')>(), getPayosPaymentLinkStatus: mocks.paymentStatus
}));
vi.mock('../../config/logger', () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
import { getDepositTransactionStatus, processDepositWebhook, reconcilePendingDepositPayment } from '../../services/depositService';

let mongo: MongoMemoryServer;
const checksumKey = 'deposit-concurrency-local-only';
const orderCode = '8123456790';

/** Điều khiển thứ tự hai request bằng tín hiệu, không dựa vào sleep hoặc tốc độ Mongo. */
function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

/** Tạo giao dịch thật trong Mongo để kiểm cập nhật từ bản đọc cũ. */
async function seed(expired = false): Promise<deposits.DepositTransaction> {
  const createdAt = new Date(Date.now() - (expired ? 16 * 60 * 1000 : 1000));
  return deposits.createDepositTransaction({ id: 'deposit-concurrency', orderCode, userId: 'user',
    walletAddress: '0x2222222222222222222222222222222222222222', amountVnd: 100000, tokenAmount: 100000,
    paymentUrl: 'https://pay.example/checkout', status: 'PENDING_PAYMENT', onChainTransactionHash: null,
    payosTransactionId: null, failureReason: null, correlationId: 'local-test', createdAt, updatedAt: createdAt,
    paymentConfirmedAt: null, mintCompletedAt: null, webhookProcessedAt: null });
}

/** Ký payload bằng HMAC thật để test đi qua kiểm chứng ngân hàng và lưu nguồn G4. */
function webhook(code = '00') {
  const data = { orderCode: Number(orderCode), amount: 100000, currency: 'VND', code, reference: 'BANK-CONCURRENT', accountNumber: '00112233' };
  const canonical = Object.entries(data).sort(([a], [b]) => a.localeCompare(b)).map(([name, value]) => `${name}=${value}`).join('&');
  return { data, signature: createHmac('sha256', checksumKey).update(canonical).digest('hex') };
}

describe('Deposit: Mongo bảo vệ trạng thái khi callback và đối soát dùng bản đọc cũ', () => {
  beforeAll(async () => {
    mongo = await MongoMemoryServer.create(); await mongoose.connect(mongo.getUri());
    await Promise.all([deposits.DepositTransactionModel.init(), TreasuryPaymentEvidenceModel.init()]);
    vi.stubEnv('PAYOS_CHECKSUM_KEY', checksumKey); vi.stubEnv('PAYOS_TREASURY_ACCOUNT_NUMBER', '00112233');
    vi.stubEnv('BLOCKCHAIN_CHAIN_ID', '80002'); vi.stubEnv('CHARITY_TOKEN_CONTRACT_ADDRESS', '0x1111111111111111111111111111111111111111');
  });
  afterAll(async () => { vi.unstubAllEnvs(); await mongoose.disconnect(); await mongo.stop(); });
  beforeEach(async () => {
    vi.restoreAllMocks(); vi.clearAllMocks();
    await Promise.all([deposits.DepositTransactionModel.deleteMany({}), TreasuryPaymentEvidenceModel.deleteMany({})]);
    mocks.mint.mockResolvedValue({ transactionHash: '0xmint-original' });
    mocks.paymentStatus.mockResolvedValue({ orderCode, amountVnd: 100000, status: 'PAID', paymentLinkId: 'payos-link' });
  });

  it('đối soát PAID từ bản đọc cũ sau khi mint xong không gọi mint lại hoặc thay receipt', async () => {
    const stale = await seed();
    await processDepositWebhook(webhook());
    mocks.mint.mockResolvedValue({ transactionHash: '0xwrong-second-receipt' });
    expect(await reconcilePendingDepositPayment(stale)).toMatchObject({ status: 'MINT_COMPLETED', onChainTransactionHash: '0xmint-original' });
    expect(mocks.mint).toHaveBeenCalledTimes(1);
    expect(await TreasuryPaymentEvidenceModel.countDocuments()).toBe(1);
  });

  it.each(['failure-webhook', 'late-success-webhook', 'timeout-poll'] as const)('%s bị trễ không ghi hạ kết quả mint của request thắng', async lane => {
    const stale = await seed(lane !== 'failure-webhook');
    const read = signal(); const resume = signal();
    const originalFind = deposits.findDepositTransactionByOrderCode;
    vi.spyOn(deposits, 'findDepositTransactionByOrderCode').mockImplementationOnce(async code => {
      const record = await originalFind(code); read.resolve(); await resume.promise; return record;
    });
    const delayed = lane === 'timeout-poll' ? getDepositTransactionStatus(orderCode) : processDepositWebhook(webhook(lane === 'failure-webhook' ? '01' : '00'));
    await read.promise;
    try { await reconcilePendingDepositPayment(stale); } finally { resume.resolve(); }
    expect(await delayed).toMatchObject({ status: 'MINT_COMPLETED', onChainTransactionHash: '0xmint-original', failureReason: null });
    expect(await originalFind(orderCode)).toMatchObject({ status: 'MINT_COMPLETED', onChainTransactionHash: '0xmint-original' });
    expect(mocks.mint).toHaveBeenCalledTimes(1);
  });

  it('lỗi lưu receipt sau mint không bị diễn giải thành mint thất bại', async () => {
    const pending = await seed();
    const originalUpdate = deposits.updateDepositTransaction;
    vi.spyOn(deposits, 'updateDepositTransaction').mockImplementation((...args) => {
      if (args[0].status === 'MINT_COMPLETED') return Promise.reject(new Error('Mongo write unavailable'));
      return originalUpdate(...args);
    });
    await expect(reconcilePendingDepositPayment(pending)).rejects.toThrow('Mongo write unavailable');
    expect(await deposits.findDepositTransactionByOrderCode(orderCode)).toMatchObject({ status: 'PAYMENT_CONFIRMED', failureReason: null });
    expect(mocks.mint).toHaveBeenCalledTimes(1);
  });

  it('hai backend claim cùng bản gốc tại Mongo chỉ có một bên thắng', async () => {
    const previous = await seed();
    const next: deposits.DepositTransaction = { ...previous, status: 'PAYMENT_CONFIRMED', updatedAt: new Date() };
    const results = await Promise.all([deposits.updateDepositTransaction(next, previous), deposits.updateDepositTransaction(next, previous)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(results.filter(result => result === null)).toHaveLength(1);
    expect(await deposits.findDepositTransactionByOrderCode(orderCode)).toMatchObject({ status: 'PAYMENT_CONFIRMED' });
  });

  it.each([{ walletAddress: '0x3333333333333333333333333333333333333333' }, { amountVnd: 200000 }, { tokenAmount: 200000 }])(
    'tuple thay đổi %j sau khi đọc không được mint từ dữ liệu cũ', async changes => {
      const previous = await seed();
      await deposits.DepositTransactionModel.updateOne({ orderCode }, { $set: changes });
      expect(await reconcilePendingDepositPayment(previous)).toMatchObject({ ...changes, status: 'PENDING_PAYMENT' });
      expect(mocks.mint).not.toHaveBeenCalled();
    }
  );

  it('nguồn đối soát GET sai tỷ lệ DCT/VNĐ bị chặn trước gọi PayOS', async () => {
    const pending = await seed();
    await expect(reconcilePendingDepositPayment({ ...pending, tokenAmount: 200000 })).rejects.toThrow('Số token không khớp');
    expect(mocks.paymentStatus).not.toHaveBeenCalled(); expect(mocks.mint).not.toHaveBeenCalled();
    expect(await deposits.findDepositTransactionByOrderCode(orderCode)).toMatchObject({ status: 'PENDING_PAYMENT', tokenAmount: 100000 });
  });
});
