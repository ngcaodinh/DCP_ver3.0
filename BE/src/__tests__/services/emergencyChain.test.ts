import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ executor: vi.fn(), governance: vi.fn(), reverseVault: vi.fn(), reverseGovernance: vi.fn(), network: vi.fn() }));
const vault = '0x1111111111111111111111111111111111111111';
const executor = '0x2222222222222222222222222222222222222222';
const governance = '0x3333333333333333333333333333333333333333';
vi.mock('../../config/blockchainRpc', () => ({ getBlockchainRpcUrl: () => 'https://rpc.invalid.test' }));
vi.mock('ethers', async importOriginal => ({
  ...await importOriginal<typeof import('ethers')>(),
  JsonRpcProvider: class { getNetwork = mocks.network; destroy() {} },
  Contract: class {
    constructor(readonly target: string) {}
    disbursementExecutor = mocks.executor;
    emergencyVault = mocks.reverseVault;
    committeeGovernance() { return this.target.toLowerCase() === '0x1111111111111111111111111111111111111111' ? mocks.governance() : mocks.reverseGovernance(); }
  }
}));
import { getEmergencyChainContext } from '../../services/emergencyChain.service';

describe('CERF deployment binding', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('EMERGENCY_RESERVE_VAULT_ADDRESS', vault);
    vi.stubEnv('DISBURSEMENT_EXECUTOR_ADDRESS', executor);
    vi.stubEnv('COMMITTEE_GOVERNANCE_ADDRESS', governance);
    vi.stubEnv('BLOCKCHAIN_CHAIN_ID', '80002');
    vi.stubEnv('EMERGENCY_CONFIRMATIONS', '12');
    mocks.network.mockResolvedValue({ chainId: 80002n });
    mocks.executor.mockResolvedValue(executor);
    mocks.governance.mockResolvedValue(governance);
    mocks.reverseVault.mockResolvedValue(vault);
    mocks.reverseGovernance.mockResolvedValue(governance);
  });
  afterEach(() => vi.unstubAllEnvs());

  it('chỉ nhận cấu hình nối hai chiều đúng chain và governance', async () => {
    await expect(getEmergencyChainContext()).resolves.toMatchObject({ chainId: 80002, vaultAddress: vault, confirmations: 12 });
  });
  it.each(['executor', 'governance', 'reverseVault', 'reverseGovernance'] as const)('chặn sai liên kết %s', async key => {
    mocks[key].mockResolvedValue('0x9999999999999999999999999999999999999999');
    await expect(getEmergencyChainContext()).rejects.toMatchObject({ errorCode: 'CHAIN_BINDING_MISMATCH' });
  });
  it('chặn RPC sai chain trước khi đọc hợp đồng', async () => {
    mocks.network.mockResolvedValue({ chainId: 1n });
    await expect(getEmergencyChainContext()).rejects.toMatchObject({ errorCode: 'BLOCKCHAIN_UNAVAILABLE' });
    expect(mocks.executor).not.toHaveBeenCalled();
  });
});
