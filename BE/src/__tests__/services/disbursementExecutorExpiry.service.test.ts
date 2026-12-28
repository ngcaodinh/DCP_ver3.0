import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DisbursementRecord } from '../../models/disbursementModel';

const mocks = vi.hoisted(() => ({ claim: vi.fn(), update: vi.fn(), read: vi.fn(), context: vi.fn(), operator: vi.fn(), receipt: vi.fn(), latest: vi.fn(), block: vi.fn(), expire: vi.fn(), warn: vi.fn() }));
vi.mock('../../models/disbursementModel', () => ({ claimExecutorExpiry: mocks.claim, updateDisbursementByRequestIdWithCondition: mocks.update }));
vi.mock('../../services/disbursementExecutorChain.service', () => ({ getDisbursementExecutorContext: mocks.context, getExecutorOperator: mocks.operator, readVerifiedExecutorRequest: mocks.read }));
vi.mock('../../config/logger', () => ({ getLogger: () => ({ warn: mocks.warn }) }));
import { reconcileExecutorExpiries, reconcileExecutorExpiry } from '../../services/disbursementExecutorExpiry.service';

const address = '0x2222222222222222222222222222222222222222';
const record = { requestId: 'DS-expired', onChainRequestId: 7, chainId: 80002, executorAddress: address, status: 'EXPIRED' } as DisbursementRecord;

describe('Executor expiry reconciliation', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.context.mockResolvedValue({ chainId: 80002, address, confirmations: 12, contract: { getRequest: mocks.latest }, provider: { getTransactionReceipt: mocks.receipt, getBlock: mocks.block } });
    mocks.operator.mockResolvedValue({ chainId: 80002, address, writable: { expireRequest: mocks.expire } });
    mocks.read.mockResolvedValue({ status: 1 });
    mocks.latest.mockResolvedValue({ status: 1n, timeoutDeadline: 1000n });
    mocks.block.mockResolvedValue({ timestamp: 1001 });
    mocks.expire.mockResolvedValue({ hash: '0xexpiry' });
  });

  it('hết hạn Pending mới phát expire, lưu hash nhưng chưa báo giải phóng giữ chỗ', async () => {
    await reconcileExecutorExpiry(record);
    expect(mocks.read).toHaveBeenCalledWith(record);
    expect(mocks.expire).toHaveBeenCalledWith(7);
    expect(mocks.update).toHaveBeenCalledWith(record.requestId, expect.objectContaining({ status: 'EXPIRED', chainId: 80002, executorAddress: address }), { expiryTransactionHash: '0xexpiry' });
    expect(mocks.update.mock.calls[0][2]).not.toHaveProperty('expiryConfirmedAt');
  });

  it.each([null, { status: 1, confirmations: async () => 1 }, { status: 0, confirmations: async () => 1 }])('giữ nguyên hash khi receipt chưa kết luận: %j', async receipt => {
    mocks.receipt.mockResolvedValue(receipt);
    await reconcileExecutorExpiry({ ...record, expiryTransactionHash: '0xpending' });
    expect(mocks.expire).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('chỉ bỏ hash đã revert đủ xác nhận để lượt sau thử lại', async () => {
    mocks.receipt.mockResolvedValue({ status: 0, confirmations: async () => 12 });
    await reconcileExecutorExpiry({ ...record, expiryTransactionHash: '0xreverted' });
    expect(mocks.update).toHaveBeenCalledWith(record.requestId, expect.objectContaining({ expiryTransactionHash: '0xreverted' }), { expiryTransactionHash: null });
    expect(mocks.expire).not.toHaveBeenCalled();
  });

  it.each([[7, 'EXPIRED'], [5, 'REJECTED'], [6, 'CANCELLED']])('chiếu terminal đã xác nhận %s thành %s, không gửi thêm tx', async (status, expected) => {
    mocks.read.mockResolvedValue({ status });
    await reconcileExecutorExpiry(record);
    expect(mocks.update).toHaveBeenCalledWith(record.requestId, expect.any(Object), { ...(expected === 'EXPIRED' ? {} : { status: expected }), expiryConfirmedAt: expect.any(Date) });
    expect(mocks.expire).not.toHaveBeenCalled();
  });

  it.each([2, 3, 4])('không hủy trạng thái có thể đã chi tiền %s', async status => {
    mocks.read.mockResolvedValue({ status });
    await expect(reconcileExecutorExpiry(record)).rejects.toMatchObject({ errorCode: 'CHAIN_BINDING_MISMATCH' });
    expect(mocks.expire).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('deadline đúng biên chưa được hết hạn, trạng thái mới mining cũng không gửi trùng', async () => {
    mocks.block.mockResolvedValue({ timestamp: 1000 });
    await reconcileExecutorExpiry(record);
    mocks.block.mockResolvedValue({ timestamp: 1001 });
    mocks.latest.mockResolvedValue({ status: 7n, timeoutDeadline: 1000n });
    await reconcileExecutorExpiry(record);
    expect(mocks.expire).not.toHaveBeenCalled();
  });

  it('sai binding hoặc RPC lỗi chặn mọi lệnh ghi', async () => {
    mocks.read.mockRejectedValue(new Error('binding or RPC'));
    await expect(reconcileExecutorExpiry(record)).rejects.toThrow('binding or RPC');
    expect(mocks.expire).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('đổi deployment trước broadcast không được dùng signer của deployment mới', async () => {
    mocks.operator.mockResolvedValue({ chainId: 80002, address: '0x3333333333333333333333333333333333333333', writable: { expireRequest: mocks.expire } });
    await expect(reconcileExecutorExpiry(record)).rejects.toMatchObject({ errorCode: 'CHAIN_BINDING_MISMATCH' });
    expect(mocks.expire).not.toHaveBeenCalled();
  });

  it('phục hồi lỗi DB sau broadcast từ trạng thái chain, không phát giao dịch lần hai', async () => {
    mocks.update.mockRejectedValueOnce(new Error('Mongo unavailable'));
    await expect(reconcileExecutorExpiry(record)).rejects.toThrow('Mongo unavailable');
    expect(mocks.expire).toHaveBeenCalledTimes(1);
    mocks.latest.mockResolvedValue({ status: 7n, timeoutDeadline: 1000n });
    await reconcileExecutorExpiry(record);
    expect(mocks.expire).toHaveBeenCalledTimes(1);
    mocks.read.mockResolvedValue({ status: 7 });
    await reconcileExecutorExpiry(record);
    expect(mocks.update).toHaveBeenLastCalledWith(record.requestId, expect.any(Object), { expiryConfirmedAt: expect.any(Date) });
    expect(mocks.expire).toHaveBeenCalledTimes(1);
  });

  it('một ca lỗi không chặn ca tiếp theo và mỗi cycle có giới hạn 25 ca', async () => {
    mocks.claim.mockResolvedValue(record);
    mocks.read.mockRejectedValueOnce(new Error('RPC')).mockResolvedValue({ status: 7 });
    await reconcileExecutorExpiries();
    expect(mocks.claim).toHaveBeenCalledTimes(25);
    expect(mocks.warn).toHaveBeenCalledTimes(1);
    expect(mocks.update).toHaveBeenCalledTimes(24);
  });
});
