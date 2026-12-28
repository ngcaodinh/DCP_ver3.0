import { describe, expect, it } from 'vitest';
import { vi } from 'vitest';

const mocks = vi.hoisted(() => ({ getBlockchainRpcUrl: vi.fn() }));

vi.mock('../../config/blockchainRpc', () => ({ getBlockchainRpcUrl: mocks.getBlockchainRpcUrl }));

import { getEmergencyVaultTransparencySnapshot, mapEmergencyVaultTransparencyEvents } from '../../services/emergencyVaultTransparency.service';

/** Tạo log decoded tối thiểu để kiểm tra boundary public DTO mà không gọi RPC. */
function createEventLog(args: Record<string, unknown>, blockNumber: number, transactionHash: string): unknown {
  return { args, blockNumber, transactionHash };
}

describe('emergencyVaultTransparency.service', () => {
  it('fail-closed khi RPC hoặc deployment config chưa sẵn sàng', async () => {
    mocks.getBlockchainRpcUrl.mockReturnValue(null);

    await expect(getEmergencyVaultTransparencySnapshot()).resolves.toEqual({
      configured: false,
      chainId: null,
      snapshotBlock: null,
      vaultAddress: null,
      vaultBalance: null,
      availableLiquidity: null,
      eventsTruncated: false,
      events: []
    });
  });

  it('chỉ công bố dữ liệu sự kiện được phép và giữ số bigint ở dạng chuỗi', () => {
    const events = mapEmergencyVaultTransparencyEvents([
      {
        eventType: 'FINALIZED',
        logs: [createEventLog({ requestId: 8n, projectId: 21n, amount: 9007199254740993n, transactionId: 991n, vendorRef: '0xsecret' }, 120, '0xtx-finalized')]
      },
      {
        eventType: 'MEMBER_DRAWN',
        logs: [createEventLog({ requestId: 8n, drawBlock: 100n, drawnMember: '0x0000000000000000000000000000000000000001', seed: '0xsecret' }, 110, '0xtx-draw')]
      }
    ], 30);

    expect(events).toEqual([
      expect.objectContaining({ eventType: 'FINALIZED', requestId: '8', projectId: '21', amount: '9007199254740993', transactionId: '991', blockNumber: 120 }),
      expect.objectContaining({ eventType: 'MEMBER_DRAWN', requestId: '8', drawBlock: '100', drawnMember: '0x0000000000000000000000000000000000000001', blockNumber: 110 })
    ]);
    expect(JSON.stringify(events)).not.toContain('secret');
  });

  it('bỏ log không decode được, sắp xếp mới nhất trước và giới hạn kết quả', () => {
    const events = mapEmergencyVaultTransparencyEvents([
      {
        eventType: 'FUNDED',
        logs: [
          createEventLog({ amount: 1n }, 2, '0xolder'),
          { topics: [] },
          createEventLog({ amount: 2n }, 9, '0xnewer')
        ]
      }
    ], 1);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ eventType: 'FUNDED', amount: '2', blockNumber: 9, transactionHash: '0xnewer' });
  });
});
