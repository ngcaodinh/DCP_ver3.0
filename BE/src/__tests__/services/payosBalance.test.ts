import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { id } from 'ethers';
import { getPayosPayoutAccountBalance } from '../../services/payosService';

describe('PayOS balance read adapter', () => {
  beforeEach(() => {
    vi.stubEnv('PAYOS_TRANSFER_CLIENT_ID', 'test-client');
    vi.stubEnv('PAYOS_TRANSFER_API_KEY', 'test-api');
    vi.stubEnv('PAYOS_TRANSFER_API_URL', 'https://payos.test/v1/payouts');
    vi.stubEnv('PAYOS_TREASURY_ACCOUNT_NUMBER', 'private-account');
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  it('giữ số nguyên lớn chính xác và loại PII khỏi kết quả', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ code: '00', data: { balance: '9007199254740993000', currency: 'VND', accountNumber: 'private-account', accountName: 'private-name' } })));
    vi.stubGlobal('fetch', fetchMock);
    expect(await getPayosPayoutAccountBalance()).toEqual({ balanceVnd: '9007199254740993000', currency: 'VND', observedAt: expect.any(Date), treasuryAccountHash: id('private-account') });
    expect(fetchMock).toHaveBeenCalledWith('https://payos.test/v1/payouts-account/balance', expect.objectContaining({ method: 'GET' }));
  });

  it.each([
    { code: '99', data: { balance: '100', currency: 'VND' } },
    { code: '00', data: { balance: '100', currency: 'USD' } },
    { code: '00', data: { balance: 9007199254740992, currency: 'VND' } },
    { code: '00', data: { balance: 'NaN', currency: 'VND' } }
  ])('từ chối dữ liệu không thể đối soát %j', async body => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(body))));
    await expect(getPayosPayoutAccountBalance()).rejects.toThrow('không hợp lệ');
  });

  it('không rò rỉ response ngân hàng khi HTTP lỗi', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('private-account private-name', { status: 503 })));
    await expect(getPayosPayoutAccountBalance()).rejects.toThrow('Không đọc được số dư PayOS (HTTP 503).');
  });

  it.each(['other-account', undefined])('từ chối số dư thiếu hoặc sai tài khoản chung: %s', async accountNumber => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ code: '00', data: { balance: '100', currency: 'VND', accountNumber } }))));
    await expect(getPayosPayoutAccountBalance()).rejects.toThrow('không hợp lệ');
  });

  it('đổi tài khoản cấu hình trong lúc RPC không dùng snapshot của tài khoản cũ', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => {
      vi.stubEnv('PAYOS_TREASURY_ACCOUNT_NUMBER', 'new-account');
      return new Response(JSON.stringify({ code: '00', data: { balance: '100', currency: 'VND', accountNumber: 'private-account' } }));
    }));
    await expect(getPayosPayoutAccountBalance()).rejects.toThrow('không hợp lệ');
  });

  it.each(['missing-account', 'http', 'userinfo'])('cấu hình sai %s không gửi credentials ra mạng', async failure => {
    if (failure === 'missing-account') vi.stubEnv('PAYOS_TREASURY_ACCOUNT_NUMBER', '');
    if (failure === 'http') vi.stubEnv('PAYOS_TRANSFER_API_URL', 'http://payos.test/v1/payouts');
    if (failure === 'userinfo') vi.stubEnv('PAYOS_TRANSFER_API_URL', 'https://user@payos.test/v1/payouts');
    const fetchMock = vi.fn(); vi.stubGlobal('fetch', fetchMock);
    await expect(getPayosPayoutAccountBalance()).rejects.toThrow(); expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([(2n ** 256n).toString(), '1'.repeat(79)])('số dư vượt miền uint256 không vào công thức', async balance => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ code: '00', data: { balance, currency: 'VND', accountNumber: 'private-account' } }))));
    await expect(getPayosPayoutAccountBalance()).rejects.toThrow('không hợp lệ');
  });
});
