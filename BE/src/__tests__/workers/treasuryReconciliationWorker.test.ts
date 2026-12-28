import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ refresh: vi.fn(), error: vi.fn() }));
vi.mock('../../services/treasuryReconciliationCycle.service', () => ({ advanceTreasuryReconciliationCycle: mocks.refresh }));
vi.mock('../../config/logger', () => ({ getLogger: () => ({ error: mocks.error }) }));
import { startTreasuryReconciliationWorker, stopTreasuryReconciliationWorker } from '../../workers/treasuryReconciliationWorker';

describe('G4 worker chỉ đọc', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.resetAllMocks(); vi.stubEnv('ENABLE_TREASURY_RECONCILIATION_WORKER', 'true'); mocks.refresh.mockResolvedValue(undefined); });
  afterEach(async () => { await stopTreasuryReconciliationWorker(); vi.useRealTimers(); vi.unstubAllEnvs(); });
  it('chỉ bật khi cấu hình và chạy mỗi phút, start lặp không thêm timer', async () => {
    vi.stubEnv('ENABLE_TREASURY_RECONCILIATION_WORKER', 'false'); startTreasuryReconciliationWorker(); expect(mocks.refresh).not.toHaveBeenCalled();
    vi.stubEnv('ENABLE_TREASURY_RECONCILIATION_WORKER', 'true'); startTreasuryReconciliationWorker(); startTreasuryReconciliationWorker();
    await vi.advanceTimersByTimeAsync(60000); expect(mocks.refresh).toHaveBeenCalledTimes(2);
  });
  it('không chồng chu kỳ và shutdown chờ công bố đang chạy', async () => {
    let release!: () => void; mocks.refresh.mockReturnValue(new Promise<void>(resolve => { release = resolve; }));
    startTreasuryReconciliationWorker(); await vi.advanceTimersByTimeAsync(120000); expect(mocks.refresh).toHaveBeenCalledOnce();
    let stopped = false; const stopping = stopTreasuryReconciliationWorker().then(() => { stopped = true; });
    await vi.advanceTimersByTimeAsync(0); expect(stopped).toBe(false); release(); await stopping; expect(stopped).toBe(true);
    await vi.advanceTimersByTimeAsync(60000); expect(mocks.refresh).toHaveBeenCalledOnce();
  });
  it('lỗi không lộ dữ liệu provider và chu kỳ sau vẫn chạy', async () => {
    mocks.refresh.mockRejectedValueOnce(new Error('private-bank-account')); startTreasuryReconciliationWorker(); await vi.advanceTimersByTimeAsync(0);
    expect(mocks.error).toHaveBeenCalledWith('Không thể cập nhật snapshot đối soát nguồn tiền.');
    await vi.advanceTimersByTimeAsync(60000); expect(mocks.refresh).toHaveBeenCalledTimes(2);
  });
});
