import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ head: vi.fn(), logs: vi.fn(), balance: vi.fn(), liquidity: vi.fn() }));
vi.mock('../../config/blockchainRpc', () => ({ getBlockchainRpcUrl: () => 'https://rpc.test' }));
vi.mock('ethers', async original => ({
  ...await original<typeof import('ethers')>(),
  JsonRpcProvider: class {
    getBlockNumber = mocks.head;
    /** Mạng giả cố định để kiểm giới hạn đọc lịch sử, không dùng RPC thật. */
    async getNetwork() { return { chainId: 80002n }; }
  },
  Contract: class {
    vaultBalance = mocks.balance;
    availableVaultLiquidity = mocks.liquidity;
    queryFilter = mocks.logs;
    filters = { VaultFunded: () => 'FUNDED', EmergencyRequestCreated: () => 'CREATED', MemberDrawn: () => 'DRAWN', EmergencyFinalized: () => 'FINALIZED' };
  }
}));
import { getEmergencyVaultTransparencySnapshot } from '../../services/emergencyVaultTransparency.service';

/** Dựng log nạp kho ở block cố định để xác minh giới hạn response và cảnh báo lịch sử. */
function fundingLogs(count: number): unknown[] {
  return Array.from({ length: count }, (_, index) => ({ args: { amount: BigInt(index) }, blockNumber: 200, transactionHash: `0x${index.toString(16).padStart(64, '0')}` }));
}

describe('CERF public snapshot: phạm vi lịch sử', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('EMERGENCY_RESERVE_VAULT_ADDRESS', '0x1111111111111111111111111111111111111111');
    vi.stubEnv('EMERGENCY_RESERVE_VAULT_DEPLOYMENT_BLOCK', '100');
    mocks.head.mockResolvedValue(200);
    mocks.balance.mockResolvedValue(9007199254740993n); mocks.liquidity.mockResolvedValue(0n);
    mocks.logs.mockResolvedValue([]);
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each([0, 30, 31])('đã quét đến deployment với %s sự kiện: báo cắt chỉ khi vượt giới hạn response', async count => {
    mocks.logs.mockImplementation(async (kind: string) => kind === 'FUNDED' ? fundingLogs(count) : []);
    const snapshot = await getEmergencyVaultTransparencySnapshot();
    expect(snapshot.events).toHaveLength(Math.min(count, 30));
    expect(snapshot.eventsTruncated).toBe(count > 30);
    expect(snapshot.vaultBalance).toBe('9007199254740993'); expect(snapshot.availableLiquidity).toBe('0');
    expect(mocks.logs).toHaveBeenCalledTimes(4);
  });

  it('đủ sự kiện trước khi tới deployment vẫn báo lịch sử chưa tải hết', async () => {
    mocks.head.mockResolvedValue(10100);
    mocks.logs.mockImplementation(async (kind: string) => kind === 'FUNDED' ? fundingLogs(30) : []);
    const snapshot = await getEmergencyVaultTransparencySnapshot();
    expect(snapshot.events).toHaveLength(30);
    expect(snapshot.eventsTruncated).toBe(true);
    expect(mocks.logs).toHaveBeenCalledTimes(4);
    expect(mocks.logs).toHaveBeenCalledWith('FUNDED', 101, 10100);
  });

  it('giới hạn 50.000 block không đủ sự kiện vẫn báo lịch sử chưa tải hết', async () => {
    mocks.head.mockResolvedValue(100100);
    const snapshot = await getEmergencyVaultTransparencySnapshot();
    expect(snapshot.eventsTruncated).toBe(true);
    expect(snapshot.events).toEqual([]);
    expect(mocks.logs).toHaveBeenCalledTimes(20);
    expect(mocks.logs).toHaveBeenCalledWith('FUNDED', 50101, 60100);
  });

  it('RPC lỗi không trả snapshot rỗng giả thành công', async () => {
    mocks.logs.mockRejectedValue(new Error('RPC unavailable'));
    await expect(getEmergencyVaultTransparencySnapshot()).rejects.toThrow('RPC unavailable');
  });

  it('chain tăng block giữa các lần đọc vẫn trả số dư và lịch sử tại cùng mốc', async () => {
    let chainHead = 200;
    mocks.head.mockImplementation(async () => {
      const observedHead = chainHead;
      chainHead = 201;
      return observedHead;
    });
    // RPC giả có số dư mới ở block 201 để bắt lỗi đọc latest thay vì block đã chốt.
    mocks.balance.mockImplementation(async (overrides?: { blockTag: number }) => (overrides?.blockTag ?? chainHead) === 200 ? 1000n : 500n);
    mocks.liquidity.mockImplementation(async (overrides?: { blockTag: number }) => (overrides?.blockTag ?? chainHead) === 200 ? 800n : 300n);
    const snapshot = await getEmergencyVaultTransparencySnapshot();
    expect(snapshot).toMatchObject({ snapshotBlock: 200, vaultBalance: '1000', availableLiquidity: '800' });
    expect(mocks.head).toHaveBeenCalledTimes(1);
    expect(mocks.balance.mock.calls).toEqual([[{ blockTag: 200 }]]);
    expect(mocks.liquidity.mock.calls).toEqual([[{ blockTag: 200 }]]);
    expect(mocks.logs).toHaveBeenCalledTimes(4);
    for (const [, , toBlock] of mocks.logs.mock.calls) expect(toBlock).toBe(200);
  });

  it('không đọc số dư hoặc lịch sử khi chưa lấy được block snapshot', async () => {
    mocks.head.mockRejectedValue(new Error('Head unavailable'));
    await expect(getEmergencyVaultTransparencySnapshot()).rejects.toThrow('Head unavailable');
    expect(mocks.balance).not.toHaveBeenCalled();
    expect(mocks.liquidity).not.toHaveBeenCalled();
    expect(mocks.logs).not.toHaveBeenCalled();
  });

  it.each(['balance', 'liquidity'] as const)('RPC không đọc được %s tại block đã chốt thì báo lỗi, không đọc lại latest', async method => {
    mocks[method].mockRejectedValue(new Error('Historical state unavailable'));
    await expect(getEmergencyVaultTransparencySnapshot()).rejects.toThrow('Historical state unavailable');
    expect(mocks.balance.mock.calls).toEqual([[{ blockTag: 200 }]]);
    expect(mocks.liquidity.mock.calls).toEqual([[{ blockTag: 200 }]]);
  });
});
