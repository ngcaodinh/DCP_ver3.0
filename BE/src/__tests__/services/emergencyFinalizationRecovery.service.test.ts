import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EmergencyExecutionRecord } from '../../models/emergencyExecutionModel';
import type { EmergencyChainContext } from '../../services/emergencyChain.service';
const creationReceipt = vi.hoisted(() => vi.fn());
vi.mock('../../services/emergencyChain.service', async original => ({ ...await original<typeof import('../../services/emergencyChain.service')>(), getEmergencyReceipt: creationReceipt }));
import { findEmergencyFinalizationHash } from '../../services/emergencyFinalizationRecovery.service';

describe('khôi phục hash CERF sau mất receipt', () => {
  const execution = { onChainRequestId: '4', creationTransactionHash: `0x${'a'.repeat(64)}` } as EmergencyExecutionRecord;
  const getRequest = vi.fn(); const getBlock = vi.fn(); const getLogs = vi.fn();
  const context = { vaultAddress: '0x1111111111111111111111111111111111111111', confirmations: 2,
    provider: { getBlockNumber: async () => 1001, getBlock, getLogs }, vault: { getRequest } } as unknown as EmergencyChainContext;
  beforeEach(() => {
    vi.resetAllMocks(); creationReceipt.mockResolvedValue({ blockNumber: 10 });
    getRequest.mockImplementation(async (_requestId, { blockTag }) => ({ executed: blockTag >= 713 }));
    getBlock.mockResolvedValue({ hash: 'stable' });
    getLogs.mockResolvedValue([{ transactionHash: '0xconfirmed', removed: false }]);
  });
  it('tìm đúng block executed bằng đọc lịch sử, chỉ query logs của một block', async () => {
    expect(await findEmergencyFinalizationHash(context, execution)).toBe('0xconfirmed');
    expect(getLogs).toHaveBeenCalledWith(expect.objectContaining({ fromBlock: 713, toBlock: 713, address: context.vaultAddress }));
    expect(getRequest.mock.calls.length).toBeLessThanOrEqual(12);
  });
  it('chưa executed thì không bịa hash và không quét lịch sử', async () => {
    getRequest.mockResolvedValue({ executed: false });
    expect(await findEmergencyFinalizationHash(context, execution)).toBeNull();
    expect(getLogs).not.toHaveBeenCalled();
  });
  it.each(['missing', 'duplicate', 'removed', 'reorg', 'history-error'])('giữ nghĩa vụ khi bằng chứng %s', async scenario => {
    if (scenario === 'missing') getLogs.mockResolvedValue([]);
    if (scenario === 'duplicate') getLogs.mockResolvedValue([{ transactionHash: 'a' }, { transactionHash: 'b' }]);
    if (scenario === 'removed') getLogs.mockResolvedValue([{ transactionHash: 'a', removed: true }]);
    if (scenario === 'reorg') getBlock.mockResolvedValueOnce({ hash: 'old' }).mockResolvedValue({ hash: 'new' });
    if (scenario === 'history-error') getRequest.mockRejectedValueOnce(new Error('archive unavailable'));
    await expect(findEmergencyFinalizationHash(context, execution)).rejects.toThrow();
  });
});
