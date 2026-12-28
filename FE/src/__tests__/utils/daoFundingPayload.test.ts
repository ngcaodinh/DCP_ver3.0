import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Interface, id } from 'ethers';
const mocks = vi.hoisted(() => ({ connect: vi.fn(), network: vi.fn(), send: vi.fn() }));
vi.mock('ethers', async original => ({ ...await original<typeof import('ethers')>(), BrowserProvider: class {
  send = mocks.connect; getNetwork = mocks.network;
  /** Trả signer giả để đếm giao dịch nhưng giữ phép kiểm calldata thật. */
  async getSigner() { return { sendTransaction: mocks.send }; }
} }));
import { assertDaoFundingTransaction, daoCheckoutUrl, sendDaoFundingTransaction, type DaoFunding } from '@/app/emergency-disbursement/daoFundingApi';
const vault = '0x1111111111111111111111111111111111111111';
const memo = id(JSON.stringify(['DCP:DAO:FUNDING:V1', 80002, vault, 'funding-1']));
const record: DaoFunding = { fundingId: 'funding-1', amountVnd: 100_000, createdAt: '2026-09-27', bankConfirmedAt: '2026-09-27', transactionHash: null,
  paymentUrl: null, fundingMemo: memo, deployment: { chainId: 80002, vaultAddress: vault } };
const abi = new Interface(['function fundVault(uint256,bytes32)']);
const transaction = { chainId: 80002, to: vault, value: '0' as const, data: abi.encodeFunctionData('fundVault', [100_000, memo]) };

describe('C1: kiểm khoản nạp trước mở ví', () => {
  beforeEach(() => { vi.resetAllMocks(); Object.defineProperty(window, 'ethereum', { configurable: true, value: {} }); mocks.network.mockResolvedValue({ chainId: 80002n }); mocks.send.mockResolvedValue({ hash: '0xhash' }); });
  it('gửi đúng hạn mức và giữ hash để xác nhận lại', async () => {
    expect(() => assertDaoFundingTransaction(transaction, record)).not.toThrow();
    expect(await sendDaoFundingTransaction(transaction, record)).toBe('0xhash');
    expect(mocks.send).toHaveBeenCalledWith({ to: vault, data: transaction.data, value: 0n });
  });
  it.each(['unpaid', 'funded', 'amount', 'memo', 'value', 'chain', 'address', 'extra_bytes'])('không mở ví khi sai %s', async failure => {
    const current = { ...record }; const payload = { ...transaction };
    if (failure === 'unpaid') current.bankConfirmedAt = null;
    if (failure === 'funded') current.transactionHash = '0xexisting';
    if (failure === 'amount') current.amountVnd += 1;
    if (failure === 'memo') current.fundingMemo = `0x${'a'.repeat(64)}`;
    if (failure === 'value') Object.assign(payload, { value: '1' });
    if (failure === 'chain') payload.chainId = 137;
    if (failure === 'address') payload.to = '0x2222222222222222222222222222222222222222';
    if (failure === 'extra_bytes') payload.data += '00';
    await expect(sendDaoFundingTransaction(payload, current)).rejects.toThrow();
    expect(mocks.connect).not.toHaveBeenCalled(); expect(mocks.send).not.toHaveBeenCalled();
  });
  it('ví sai mạng không gửi giao dịch', async () => {
    mocks.network.mockResolvedValue({ chainId: 137n });
    await expect(sendDaoFundingTransaction(transaction, record)).rejects.toThrow('chuyển MetaMask');
    expect(mocks.send).not.toHaveBeenCalled();
  });
  it('chỉ mở checkout PayOS HTTPS không có userinfo', () => {
    expect(daoCheckoutUrl('https://pay.payos.vn/web/id')).toBe('https://pay.payos.vn/web/id');
    for (const value of [null, 'javascript:alert(1)', 'https://pay.payos.vn.evil.test', 'http://pay.payos.vn', 'https://user@pay.payos.vn']) expect(daoCheckoutUrl(value)).toBeNull();
  });
});
