import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ refresh: vi.fn(), error: vi.fn() }));
vi.mock('../../services/disbursementPriority.service', () => ({ refreshDisbursementPriorityQueue: mocks.refresh }));
vi.mock('../../config/logger', () => ({ getLogger: () => ({ error: mocks.error }) }));
import { startDisbursementPriorityWorker, stopDisbursementPriorityWorker } from '../../workers/disbursementPriorityWorker';

describe('Hourly priority queue worker', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.resetAllMocks(); mocks.refresh.mockResolvedValue(undefined); });
  afterEach(async () => { await stopDisbursementPriorityWorker(); vi.useRealTimers(); });

  it('tính ngay khi khởi động rồi mỗi giờ, không tạo thêm timer khi start lại', async () => {
    startDisbursementPriorityWorker(); startDisbursementPriorityWorker();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3_599_999);
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.refresh).toHaveBeenCalledTimes(2);
    await stopDisbursementPriorityWorker();
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(mocks.refresh).toHaveBeenCalledTimes(2);
  });

  it('không chạy chồng và chờ transaction đang xử lý trước khi dừng', async () => {
    let resolveRefresh!: () => void;
    mocks.refresh.mockReturnValue(new Promise<void>(resolve => { resolveRefresh = resolve; }));
    startDisbursementPriorityWorker();
    await vi.advanceTimersByTimeAsync(7_200_000);
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    let stopped = false;
    const stopping = stopDisbursementPriorityWorker().then(() => { stopped = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);
    resolveRefresh(); await stopping;
    expect(stopped).toBe(true);
  });

  it('ghi lỗi không lộ payload và tiếp tục chu kỳ sau khi refresh thất bại', async () => {
    mocks.refresh.mockRejectedValueOnce(new Error('sensitive payload'));
    startDisbursementPriorityWorker();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.error).toHaveBeenCalledWith('Không thể cập nhật hàng đợi ưu tiên giải ngân.');
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(mocks.refresh).toHaveBeenCalledTimes(2);
  });
});
