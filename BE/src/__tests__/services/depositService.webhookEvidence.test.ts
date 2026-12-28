import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ find: vi.fn(), update: vi.fn(), mint: vi.fn(), retain: vi.fn() }));
vi.mock('../../services/treasuryPaymentEvidence.service', () => ({ retainTreasuryPaymentEvidence: mocks.retain }));
vi.mock('../../models/depositModel', () => ({ DEPOSIT_MINT_RECOVERY_INTERVAL_MS: 60000, findDepositTransactionByOrderCode: mocks.find, updateDepositTransaction: mocks.update, createDepositTransaction: vi.fn() }));
vi.mock('../../services/blockchainMintService', () => ({ mintTokenForDeposit: mocks.mint }));
vi.mock('../../config/logger', () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
import { processDepositWebhook } from '../../services/depositService';
const key = 'deposit-proof-local-test';
const orderCode = '8123456789';

/** Ký dữ liệu gốc để kiểm parser không dựa vào envelope ngoài HMAC. */
function proof(changes: Record<string, unknown> = {}) {
  const data = { orderCode: Number(orderCode), amount: 100000, currency: 'VND', code: '00', reference: 'BANK-1', accountNumber: '00112233', ...changes };
  const canonical = Object.entries(data).sort(([left], [right]) => left.localeCompare(right)).map(([name, value]) => `${name}=${String(value)}`).join('&');
  return { data, signature: createHmac('sha256', key).update(canonical).digest('hex') };
}

describe('G4 chứng từ nạp DCT của tài khoản', () => {
  beforeEach(() => {
    vi.stubEnv('BLOCKCHAIN_CHAIN_ID', '80002'); vi.stubEnv('CHARITY_TOKEN_CONTRACT_ADDRESS', '0x1111111111111111111111111111111111111111');
    vi.clearAllMocks(); vi.stubEnv('PAYOS_CHECKSUM_KEY', key); vi.stubEnv('PAYOS_TREASURY_ACCOUNT_NUMBER', '00112233');
    mocks.find.mockResolvedValue({ id: 'deposit', orderCode, userId: 'user', walletAddress: 'wallet', amountVnd: 100000, tokenAmount: 100000,
      status: 'PENDING_PAYMENT', createdAt: new Date(), correlationId: 'test' });
    mocks.update.mockImplementation(async (record, _previous) => record); mocks.mint.mockResolvedValue({ transactionHash: '0xmint' });
  });
  afterEach(() => vi.unstubAllEnvs());

  it('HMAC sai hoặc thành công chỉ nằm ngoài chữ ký không được mint', async () => {
    const invalid = proof(); invalid.signature = '0'.repeat(64);
    await expect(processDepositWebhook({ ...invalid, success: true })).rejects.toThrow('checksum');
    expect(mocks.find).not.toHaveBeenCalled();
    await processDepositWebhook({ ...proof({ code: '01', status: 'PAID', desc: 'Lý do đã ký' }), success: true, code: '00', desc: 'Lý do ngoài chữ ký' });
    expect(mocks.mint).not.toHaveBeenCalled(); expect(mocks.update).toHaveBeenCalledWith(expect.objectContaining({ status: 'FAILED', failureReason: 'Lý do đã ký' }), expect.objectContaining({ status: 'PENDING_PAYMENT' }));
  });

  it.each([{ amount: 99999 }, { amount: '100000' }, { amount: 100000.5 }, { currency: 'USD' }, { reference: '' }, { accountNumber: 'other' }])('tuple sai %j không chuyển sang xác nhận hoặc mint', async changes => {
    await expect(processDepositWebhook(proof(changes))).rejects.toThrow('không khớp');
    expect(mocks.mint).not.toHaveBeenCalled(); expect(mocks.update).not.toHaveBeenCalled();
  });

  it('nạp đúng tuple mới mint, orderCode ngoài chữ ký không thay nguồn', async () => {
    const result = await processDepositWebhook({ ...proof(), orderCode: '999', success: false });
    expect(result.status).toBe('MINT_COMPLETED'); expect(mocks.find).toHaveBeenCalledWith(orderCode);
    expect(mocks.retain).toHaveBeenCalledWith(expect.objectContaining({ flow: 'ACCOUNT_DEPOSIT', sourceId: 'deposit', orderCode, amountVnd: 100000 }));
    expect(mocks.mint).toHaveBeenCalledWith('wallet', 100000, orderCode, expect.objectContaining({ chainId: 80002 }));
  });

  it('payload phẳng bỏ đúng trường transport trước kiểm chữ ký', async () => {
    const payload = proof(); const result = await processDepositWebhook({ ...payload.data, signature: payload.signature, checksumSource: 'body' });
    expect(result.status).toBe('MINT_COMPLETED'); expect(mocks.mint).toHaveBeenCalledOnce();
  });
  it('replay khoản đã mint chỉ bổ sung chứng từ gốc, không mint lần nữa', async () => {
    mocks.find.mockResolvedValue({ id: 'deposit', orderCode, amountVnd: 100000, tokenAmount: 100000, status: 'MINT_COMPLETED' });
    expect(await processDepositWebhook(proof())).toMatchObject({ status: 'MINT_COMPLETED' });
    expect(mocks.retain).toHaveBeenCalledOnce(); expect(mocks.update).not.toHaveBeenCalled(); expect(mocks.mint).not.toHaveBeenCalled();
  });
});
