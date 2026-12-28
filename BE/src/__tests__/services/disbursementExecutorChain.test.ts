import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Interface } from 'ethers';
import type { DisbursementRecord } from '../../models/disbursementModel';

const mocks = vi.hoisted(() => ({ request: vi.fn(), logs: vi.fn(), block: vi.fn(), network: vi.fn() }));
vi.mock('ethers', async importOriginal => ({
  ...await importOriginal<typeof import('ethers')>(),
  JsonRpcProvider: class {
    getNetwork = mocks.network;
    getBlock = mocks.block;
    async getBlockNumber() { return 100; }
    destroy() {}
  },
  Contract: class {
    getRequest = mocks.request;
    queryFilter = mocks.logs;
    filters = { DisbursementExecuted: (id: number) => id };
    async committeeGovernance() { return '0x1111111111111111111111111111111111111111'; }
  }
}));

import { DISBURSEMENT_EXECUTOR_ABI, findConfirmedExecutorFinalization } from '../../services/disbursementExecutorChain.service';
const executor = '0x2222222222222222222222222222222222222222';
const beneficiary = '0x3333333333333333333333333333333333333333';
const record = { requestId: 'DS-test', onChainRequestId: 7, onChainProjectId: 12, chainId: 80002, executorAddress: executor, amount: 100,
  beneficiaryWalletAddress: beneficiary, evidenceCid: 'bafy-evidence' } as DisbursementRecord;

/** Mã hóa log bằng ABI thật để kiểm thử đối chiếu event đúng kiểu Solidity. */
function executedLog(transactionId = 999n, amount = 100n) {
  const abi = new Interface(DISBURSEMENT_EXECUTOR_ABI);
  return { ...abi.encodeEventLog(abi.getEvent('DisbursementExecuted')!, [7n, 12n, amount, beneficiary, transactionId]), transactionHash: '0xconfirmed-finalize' };
}

describe('Executor finalization recovery', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('DISBURSEMENT_EXECUTOR_ADDRESS', executor);
    vi.stubEnv('COMMITTEE_GOVERNANCE_ADDRESS', '0x1111111111111111111111111111111111111111');
    vi.stubEnv('BLOCKCHAIN_RPC_URL', 'https://rpc.invalid.test');
    vi.stubEnv('BLOCKCHAIN_CHAIN_ID', '80002');
    vi.stubEnv('DISBURSEMENT_EXECUTOR_CONFIRMATIONS', '12');
    mocks.network.mockResolvedValue({ chainId: 80002n });
    mocks.block.mockImplementation(async (number: number) => ({ timestamp: 1000 + number * 2, hash: `block-${number}` }));
    mocks.request.mockResolvedValue({ exists: true, projectId: 12n, amount: 100n, beneficiaryAddress: beneficiary, evidenceCid: 'bafy-evidence', status: 4n, executedAt: 1100n });
    mocks.logs.mockResolvedValue([executedLog()]);
  });
  afterEach(() => vi.unstubAllEnvs());

  it('phục hồi hash đã burn đúng mã ngân hàng trong khoảng block đã xác nhận', async () => {
    await expect(findConfirmedExecutorFinalization(record, 999n)).resolves.toBe('0xconfirmed-finalize');
    expect(mocks.request).toHaveBeenCalledWith(7, { blockTag: 89 });
    expect(mocks.logs).toHaveBeenCalledWith(7, 50, 89);
    expect(mocks.block.mock.calls.length).toBeLessThan(12);
  });

  it.each([executedLog(888n), executedLog(999n, 99n)])('không nhận event sai mã ngân hàng hoặc số tiền', async log => {
    mocks.logs.mockResolvedValue([log]);
    await expect(findConfirmedExecutorFinalization(record, 999n)).rejects.toMatchObject({ errorCode: 'CHAIN_BINDING_MISMATCH' });
  });

  it('chưa burn thì trả null, không quét lịch sử log', async () => {
    mocks.request.mockResolvedValue({ exists: true, projectId: 12n, amount: 100n, beneficiaryAddress: beneficiary, evidenceCid: 'bafy-evidence', status: 2n, executedAt: 0n });
    await expect(findConfirmedExecutorFinalization(record, 999n)).resolves.toBeNull();
    expect(mocks.logs).not.toHaveBeenCalled();
  });

  it('không đánh dấu hoàn tất khi RPC không có bằng chứng log', async () => {
    mocks.logs.mockResolvedValue([]);
    await expect(findConfirmedExecutorFinalization(record, 999n)).rejects.toMatchObject({ errorCode: 'CHAIN_UNCONFIRMED' });
  });
  it.each(['reorg', 'removed'])('không phục hồi từ bằng chứng %s', async scenario => {
    if (scenario === 'removed') mocks.logs.mockResolvedValue([{ ...executedLog(), removed: true }]);
    else {
      let anchorReads = 0;
      mocks.block.mockImplementation(async (number: number) => ({ timestamp: 1000 + number * 2,
        hash: number === 89 && ++anchorReads > 1 ? 'reorg' : `block-${number}` }));
    }
    await expect(findConfirmedExecutorFinalization(record, 999n)).rejects.toMatchObject({ errorCode: 'CHAIN_UNCONFIRMED' });
  });
});
