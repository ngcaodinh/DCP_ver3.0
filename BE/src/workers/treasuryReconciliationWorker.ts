import { getLogger } from '../config/logger';
import { advanceTreasuryReconciliationCycle } from '../services/treasuryReconciliationCycle.service';

let timer: ReturnType<typeof setInterval> | null = null;
let active: Promise<void> | null = null;

/** Bật kiểm nguồn mỗi phút khi operator cấu hình; không chồng chu kỳ và không phát sinh lệnh chuyển tiền. */
export function startTreasuryReconciliationWorker(): void {
  if (timer || process.env.ENABLE_TREASURY_RECONCILIATION_WORKER !== 'true') return;
  /** Lỗi nguồn không ghi payload ngân hàng/URL RPC vào log vận hành. */
  const refresh = (): void => {
    if (active) return;
    active = advanceTreasuryReconciliationCycle().then(() => undefined).catch(() => getLogger().error('Không thể cập nhật snapshot đối soát nguồn tiền.'))
      .finally(() => { active = null; });
  };
  refresh(); timer = setInterval(refresh, 60000); timer.unref();
}

/** Đợi lần kiểm đang chạy xong trước khi đóng database, không bỏ dở công bố snapshot. */
export async function stopTreasuryReconciliationWorker(): Promise<void> {
  if (timer) clearInterval(timer); timer = null; await active;
}
