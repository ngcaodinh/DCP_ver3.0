import { getLogger } from '../config/logger';
import { findEmergencyExecutionsForReconciliation, findEmergencyExecutionsAwaitingSignatures } from '../models/emergencyExecutionModel';
import { reconcileEmergencyPayout, reconcileEmergencyFinalization } from '../services/emergencyPayout.service';
import { notifyEmergencySigners } from '../services/emergencyNotification.service';
import { reconcileEmergencyPostAudits } from '../services/emergencyPostAuditEscalation.service';

const POLL_INTERVAL_MS = 30_000;
let interval: ReturnType<typeof setInterval> | undefined;
let currentCycle: Promise<void> | undefined;

/** Đối soát tuần tự tối đa 25 khoản mỗi lượt; CAS trong model ngăn hai instance tạo lệnh trùng. */
export async function reconcileEmergencyPayouts(): Promise<void> {
  // Danh sách thông báo lỗi không được ngăn đối soát tiền hoặc chuyển hậu kiểm quá hạn.
  try {
    const waiting = await findEmergencyExecutionsAwaitingSignatures();
    for (const record of waiting) {
      try { await notifyEmergencySigners(record); }
      catch { getLogger().warn('CERF chưa thông báo đủ ba người ký.', { emergencyRequestId: record.emergencyRequestId }); }
    }
  } catch { getLogger().warn('Chưa đọc được danh sách CERF chờ chữ ký.'); }
  try { await reconcileEmergencyPostAudits(); }
  catch { getLogger().warn('Chưa đọc được danh sách hậu kiểm CERF quá hạn.'); }
  const allowPayout = process.env.ENABLE_EMERGENCY_PAYOUT_WORKER === 'true';
  const allowFinalization = process.env.ENABLE_EMERGENCY_FINALIZATION_WORKER === 'true';
  if (!allowPayout && !allowFinalization) return;
  const records = await findEmergencyExecutionsForReconciliation();
  for (const record of records) {
    if (allowPayout) {
      try { await reconcileEmergencyPayout(record); }
      catch {
        // POST có thể đã tới ngân hàng trước timeout; không bỏ bước GET/finalize độc lập phía sau.
        getLogger().warn('CERF chưa đối soát xong lệnh chuyển; giữ khoản chi để kiểm tra lại.', { emergencyRequestId: record.emergencyRequestId });
      }
    }
    if (allowFinalization) {
      try { await reconcileEmergencyFinalization(record); }
      catch {
        // Không log payload hoặc thông tin tài khoản do lỗi provider có thể mang dữ liệu ngân hàng.
        getLogger().warn('CERF chưa chốt xong khoản chi; sẽ thử đọc lại ở lượt sau.', { emergencyRequestId: record.emergencyRequestId });
      }
    }
  }
}

/** Chỉ bật chi PayOS khi vận hành cấu hình tường minh; không chạy chồng hai chu kỳ trong một process. */
export function startEmergencyPayoutWorker(): void {
  if (interval || process.env.ENABLE_EMERGENCY_WORKFLOW_WORKER !== 'true') return;
  const tick = (): void => {
    if (currentCycle) return;
    currentCycle = reconcileEmergencyPayouts().catch(() => { getLogger().warn('Chưa đọc được hàng đợi CERF.'); }).finally(() => { currentCycle = undefined; });
  };
  interval = setInterval(tick, POLL_INTERVAL_MS);
  tick();
}

/** Dừng polling và chờ thao tác đang chạy để không ngắt tiến trình ngay giữa lệnh PayOS. */
export async function stopEmergencyPayoutWorker(): Promise<void> {
  if (interval) clearInterval(interval);
  interval = undefined;
  await currentCycle;
}
