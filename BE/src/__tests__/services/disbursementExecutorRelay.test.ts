import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ find: vi.fn(), update: vi.fn(), read: vi.fn(), transfer: vi.fn(), reconcile: vi.fn() }));
vi.mock('../../models/disbursementModel', () => ({ findDisbursementByRequestId: mocks.find, updateDisbursementByRequestIdWithCondition: mocks.update }));
vi.mock('../../services/disbursementExecutorChain.service', () => ({ getDisbursementExecutorContext: vi.fn(async () => ({})), readVerifiedExecutorRequest: mocks.read }));
vi.mock('../../workers/payosTransferWorker', () => ({ triggerPayosTransferForApprovedDisbursement: mocks.transfer }));
vi.mock('../../services/disbursementService', () => ({ synchronizeDisbursementTransferStatusByReferenceId: mocks.reconcile }));

import { relayExecutorDisbursementDecision } from '../../services/disbursementExecutorRelay.service';

/** Dựng retry có chữ ký đã hết hạn nhưng quyết định có thể đã tồn tại trên chuỗi. */
function retryInput() {
  return { requestId: 'DS-1', approved: true, reasonHash: '0xreason', selection: { status: 'NEEDS_RESIGN' as const }, assertLeaseIsValid: vi.fn(), markRecorded: vi.fn() };
}

describe('Executor decision projection retry', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.find.mockResolvedValue({ requestId: 'DS-1', status: 'PENDING' });
    mocks.update.mockResolvedValue({ requestId: 'DS-1', status: 'APPROVED' });
  });

  it('phục hồi quyết định đã duyệt dù chữ ký cũ hết hạn', async () => {
    mocks.read.mockResolvedValue({ status: 2 });
    const input = retryInput();
    await expect(relayExecutorDisbursementDecision(input)).resolves.toBe('ALREADY_RECORDED');
    expect(mocks.transfer).toHaveBeenCalledWith('DS-1');
    expect(input.markRecorded).toHaveBeenCalledWith(null);
  });

  it('khoản đã burn chỉ được GET đối soát, không tạo lại job thanh toán', async () => {
    mocks.read.mockResolvedValue({ status: 4 });
    mocks.find.mockResolvedValueOnce({ requestId: 'DS-1', status: 'PENDING' }).mockResolvedValueOnce({ requestId: 'DS-1', status: 'COMPLETED' });
    const input = retryInput();
    await expect(relayExecutorDisbursementDecision(input)).resolves.toBe('ALREADY_RECORDED');
    expect(mocks.reconcile).toHaveBeenCalledWith('DS-1', true);
    expect(mocks.transfer).not.toHaveBeenCalled();
    expect(input.markRecorded).toHaveBeenCalledOnce();
  });

  it('giữ candidate để retry khi đã burn nhưng chưa xác minh được ngân hàng', async () => {
    mocks.read.mockResolvedValue({ status: 4 });
    const input = retryInput();
    await expect(relayExecutorDisbursementDecision(input)).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
    expect(mocks.transfer).not.toHaveBeenCalled();
    expect(input.markRecorded).not.toHaveBeenCalled();
  });

  it('request còn chờ và chữ ký hết hạn thì yêu cầu ký lại', async () => {
    mocks.read.mockResolvedValue({ status: 1 });
    const input = retryInput();
    await expect(relayExecutorDisbursementDecision(input)).resolves.toBe('NEEDS_RESIGN');
    expect(mocks.update).not.toHaveBeenCalled();
    expect(input.markRecorded).not.toHaveBeenCalled();
  });
});
