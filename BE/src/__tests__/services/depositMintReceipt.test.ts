import { Interface, id } from 'ethers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ getNetwork: vi.fn(), getBlockNumber: vi.fn(), getBlock: vi.fn(), getCode: vi.fn(),
  getLogs: vi.fn(), getTransactionReceipt: vi.fn(), destroy: vi.fn(), decimals: vi.fn(), processed: vi.fn(), provider: vi.fn() }));
vi.mock('ethers', async importOriginal => ({ ...await importOriginal<typeof import('ethers')>(),
  JsonRpcProvider: function () { mocks.provider(); return mocks; },
  Contract: function () { return { decimals: mocks.decimals, isProcessedOrderCode: mocks.processed }; } }));
import { findConfirmedDepositMint } from '../../services/depositMintReceipt.service';
const tokenAddress = '0x1111111111111111111111111111111111111111';
const walletAddress = '0x2222222222222222222222222222222222222222';
const source = { chainId: 80002, tokenAddress, walletAddress, amountVnd: 100000, orderCode: '12345' };
const abi = new Interface(['event MintedByBackend(address indexed receiver,uint256 amount,string orderCode)']);

/** Tạo log ABI thật, không giả lập kết quả parser hoặc khâu kiểm tuple. */
function mintLog(amount = 100000n, receiver = walletAddress, order = '12345') {
  return { address: tokenAddress, ...abi.encodeEventLog(abi.getEvent('MintedByBackend')!, [receiver, amount, order]),
    transactionHash: id('mint'), blockNumber: 80, blockHash: id('block80'), removed: false };
}

describe('Khôi phục receipt mint chỉ đọc, kiểm deployment/tuple/finality', () => {
  beforeEach(() => {
    vi.resetAllMocks(); vi.stubEnv('BLOCKCHAIN_RPC_URL', 'http://localhost:8545');
    vi.stubEnv('BLOCKCHAIN_CHAIN_ID', '80002'); vi.stubEnv('CHARITY_TOKEN_CONTRACT_ADDRESS', tokenAddress);
    mocks.getNetwork.mockResolvedValue({ chainId: 80002n }); mocks.getBlockNumber.mockResolvedValue(101);
    mocks.getBlock.mockImplementation(async (block: number) => ({ hash: id(`block${block}`), timestamp: 1790571000 }));
    mocks.getCode.mockImplementation(async (_address: string, block: number) => block < 40 ? '0x' : '0x60016000');
    mocks.decimals.mockResolvedValue(0n);
    mocks.processed.mockImplementation(async (_order: string, { blockTag }: { blockTag: number }) => blockTag >= 80);
    mocks.getLogs.mockResolvedValue([mintLog()]);
    mocks.getTransactionReceipt.mockResolvedValue({ hash: id('mint'), status: 1, blockNumber: 80, blockHash: id('block80'), logs: [mintLog()] });
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('tìm block mint nhị phân, đọc log đúng một block và trả receipt đã xác minh', async () => {
    expect(await findConfirmedDepositMint(source)).toEqual({ transactionHash: id('mint'), confirmedAt: new Date(1790571000000) });
    expect(mocks.getLogs).toHaveBeenCalledWith(expect.objectContaining({ address: tokenAddress, fromBlock: 80, toBlock: 80 }));
    expect(mocks.processed.mock.calls.length).toBeLessThanOrEqual(8); expect(mocks.destroy).toHaveBeenCalledOnce();
    expect(mocks.processed).toHaveBeenCalledWith(id('12345'), { blockTag: 100 });
  });

  it('chưa mint tại block xác nhận thì trả null, không tìm receipt hay gửi giao dịch', async () => {
    mocks.processed.mockResolvedValue(false);
    expect(await findConfirmedDepositMint(source)).toBeNull(); expect(mocks.getLogs).not.toHaveBeenCalled();
    expect(mocks.destroy).toHaveBeenCalledOnce();
  });

  it.each(['amount', 'receiver', 'order', 'emitter', 'duplicate', 'removed', 'wrong-block', 'empty'])('log %s không cho khôi phục', async failure => {
    let log = mintLog();
    if (failure === 'amount') log = mintLog(99999n);
    if (failure === 'receiver') log = mintLog(100000n, tokenAddress);
    if (failure === 'order') log = mintLog(100000n, walletAddress, 'other');
    if (failure === 'emitter') log.address = walletAddress;
    if (failure === 'removed') log.removed = true;
    if (failure === 'wrong-block') log.blockNumber = 79;
    mocks.getLogs.mockResolvedValue(failure === 'duplicate' ? [log, log] : failure === 'empty' ? [] : [log]);
    await expect(findConfirmedDepositMint(source)).rejects.toThrow(); expect(mocks.destroy).toHaveBeenCalledOnce();
  });

  it.each(['missing', 'revert', 'block', 'hash', 'reorg', 'amount', 'duplicate'])('receipt %s không cho khôi phục', async failure => {
    const receipt = { hash: id('mint'), status: 1, blockNumber: 80, blockHash: id('block80'), logs: [mintLog()] };
    if (failure === 'revert') receipt.status = 0;
    if (failure === 'block') receipt.blockNumber = 81;
    if (failure === 'hash') receipt.hash = id('other');
    if (failure === 'reorg') receipt.blockHash = id('oldfork');
    if (failure === 'amount') receipt.logs = [mintLog(99999n)];
    if (failure === 'duplicate') receipt.logs.push(mintLog());
    mocks.getTransactionReceipt.mockResolvedValue(failure === 'missing' ? null : receipt);
    await expect(findConfirmedDepositMint(source)).rejects.toThrow(); expect(mocks.destroy).toHaveBeenCalledOnce();
  });

  it.each(['network', 'decimals', 'archive', 'code-change', 'anchor-reorg', 'config-change', 'deadline'])('nguồn chain lỗi %s không thành kết luận đã mint', async failure => {
    if (failure === 'network') mocks.getNetwork.mockResolvedValue({ chainId: 1n });
    if (failure === 'decimals') mocks.decimals.mockResolvedValue(18n);
    if (failure === 'archive') mocks.getCode.mockResolvedValueOnce('0x60016000').mockRejectedValue(new Error('historical state unavailable'));
    if (failure === 'code-change') mocks.getCode.mockResolvedValueOnce('0x60016000').mockResolvedValue('0x60026000');
    if (failure === 'anchor-reorg') mocks.getBlock.mockImplementation(async (block: number) => ({ hash: id(block === 100 && mocks.getBlock.mock.calls.length > 1 ? 'fork' : `block${block}`), timestamp: 1790571000 }));
    if (failure === 'config-change') mocks.getLogs.mockImplementation(async () => { vi.stubEnv('CHARITY_TOKEN_CONTRACT_ADDRESS', walletAddress); return [mintLog()]; });
    const now = Date.now();
    if (failure === 'deadline') vi.spyOn(Date, 'now').mockReturnValueOnce(now).mockReturnValue(now + 46000);
    try { await expect(findConfirmedDepositMint(source)).rejects.toThrow(); expect(mocks.destroy).toHaveBeenCalledOnce(); }
    finally { vi.restoreAllMocks(); }
  });

  it.each([{ chainId: 1 }, { tokenAddress: walletAddress }, { amountVnd: 0 }, { amountVnd: 1.5 }, { walletAddress: 'invalid' }, { orderCode: 'unsafe' }])(
    'nguồn sai %j bị chặn trước mở RPC', async changes => {
      await expect(findConfirmedDepositMint({ ...source, ...changes })).rejects.toThrow(); expect(mocks.provider).not.toHaveBeenCalled();
    }
  );
});
