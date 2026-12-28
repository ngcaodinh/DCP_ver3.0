import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ waiting: vi.fn(), payouts: vi.fn(), notify: vi.fn(), payout: vi.fn(), finalize: vi.fn(), postAudits: vi.fn() }));
vi.mock('../../models/emergencyExecutionModel', () => ({ findEmergencyExecutionsAwaitingSignatures: mocks.waiting, findEmergencyExecutionsForReconciliation: mocks.payouts }));
vi.mock('../../services/emergencyNotification.service', () => ({ notifyEmergencySigners: mocks.notify }));
vi.mock('../../services/emergencyPayout.service', () => ({ reconcileEmergencyPayout: mocks.payout, reconcileEmergencyFinalization: mocks.finalize }));
vi.mock('../../services/emergencyPostAuditEscalation.service', () => ({ reconcileEmergencyPostAudits: mocks.postAudits }));
vi.mock('../../config/logger', () => ({ getLogger: () => ({ warn: vi.fn() }) }));
import { reconcileEmergencyPayouts, startEmergencyPayoutWorker, stopEmergencyPayoutWorker } from '../../workers/emergencyPayoutWorker';

describe('CERF workflow worker', () => {
  beforeEach(() => { vi.resetAllMocks(); mocks.waiting.mockResolvedValue([]); mocks.payouts.mockResolvedValue([{ emergencyRequestId: 'paid-1' }]); vi.stubEnv('ENABLE_EMERGENCY_PAYOUT_WORKER', 'false'); vi.stubEnv('ENABLE_EMERGENCY_FINALIZATION_WORKER', 'false'); });
  afterEach(async () => { await stopEmergencyPayoutWorker(); vi.unstubAllEnvs(); vi.useRealTimers(); });
  it('hậu kiểm chạy khi bật workflow dù chưa bật quyền chi PayOS', async () => {
    await reconcileEmergencyPayouts();
    expect(mocks.postAudits).toHaveBeenCalledOnce(); expect(mocks.payouts).not.toHaveBeenCalled(); expect(mocks.payout).not.toHaveBeenCalled();
  });
  it('chốt khoản đã chi vẫn chạy khi tắt phát lệnh ngân hàng mới; lỗi một khoản không chặn khoản sau', async () => {
    vi.stubEnv('ENABLE_EMERGENCY_FINALIZATION_WORKER', 'true');
    mocks.payouts.mockResolvedValue([{ emergencyRequestId: 'first' }, { emergencyRequestId: 'second' }]);
    mocks.finalize.mockRejectedValueOnce(new Error('RPC offline'));
    await reconcileEmergencyPayouts();
    expect(mocks.finalize).toHaveBeenCalledTimes(2);
    expect(mocks.payout).not.toHaveBeenCalled();
  });
  it('POST timeout không bỏ bước đối soát chốt độc lập hoặc khoản tiếp theo', async () => {
    vi.stubEnv('ENABLE_EMERGENCY_PAYOUT_WORKER', 'true');
    vi.stubEnv('ENABLE_EMERGENCY_FINALIZATION_WORKER', 'true');
    mocks.payouts.mockResolvedValue([{ emergencyRequestId: 'first' }, { emergencyRequestId: 'second' }]);
    mocks.payout.mockRejectedValueOnce(new Error('POST timeout after bank accepted'));
    mocks.finalize.mockRejectedValueOnce(new Error('Receipt chưa đủ xác nhận'));
    await reconcileEmergencyPayouts();
    expect(mocks.payout).toHaveBeenCalledTimes(2);
    expect(mocks.finalize).toHaveBeenNthCalledWith(1, { emergencyRequestId: 'first' });
    expect(mocks.finalize).toHaveBeenNthCalledWith(2, { emergencyRequestId: 'second' });
    expect(mocks.payout.mock.invocationCallOrder[0]).toBeLessThan(mocks.finalize.mock.invocationCallOrder[0]);
  });
  it('lỗi hậu kiểm không chặn đối soát khoản chi đã bật', async () => {
    vi.stubEnv('ENABLE_EMERGENCY_PAYOUT_WORKER', 'true'); mocks.postAudits.mockRejectedValue(new Error('database unavailable'));
    await reconcileEmergencyPayouts();
    expect(mocks.payout).toHaveBeenCalledWith({ emergencyRequestId: 'paid-1' });
  });
  it('lỗi đọc danh sách chờ ký không chặn hậu kiểm hoặc đối soát khoản đã chi', async () => {
    vi.stubEnv('ENABLE_EMERGENCY_PAYOUT_WORKER', 'true');
    mocks.waiting.mockRejectedValue(new Error('waiting query unavailable'));
    await expect(reconcileEmergencyPayouts()).resolves.toBeUndefined();
    expect(mocks.postAudits).toHaveBeenCalledOnce();
    expect(mocks.payout).toHaveBeenCalledWith({ emergencyRequestId: 'paid-1' });
  });
  it('một hồ sơ thông báo lỗi vẫn xử lý hồ sơ còn lại và hậu kiểm', async () => {
    mocks.waiting.mockResolvedValue([{ emergencyRequestId: 'first' }, { emergencyRequestId: 'second' }]);
    mocks.notify.mockRejectedValueOnce(new Error('notification failed')).mockResolvedValueOnce(undefined);
    await reconcileEmergencyPayouts();
    expect(mocks.notify).toHaveBeenNthCalledWith(2, { emergencyRequestId: 'second' });
    expect(mocks.postAudits).toHaveBeenCalledOnce();
    expect(mocks.payout).not.toHaveBeenCalled();
  });
  it('không chạy chồng chu kỳ và dừng chờ lượt đang xử lý', async () => {
    vi.useFakeTimers(); vi.stubEnv('ENABLE_EMERGENCY_WORKFLOW_WORKER', 'true');
    let finish: (() => void) | undefined;
    mocks.postAudits.mockReturnValue(new Promise<void>(resolve => { finish = resolve; }));
    startEmergencyPayoutWorker();
    await vi.advanceTimersByTimeAsync(90000);
    expect(mocks.postAudits).toHaveBeenCalledOnce();
    finish?.(); await stopEmergencyPayoutWorker();
    await vi.advanceTimersByTimeAsync(60000);
    expect(mocks.postAudits).toHaveBeenCalledOnce();
  });
});
