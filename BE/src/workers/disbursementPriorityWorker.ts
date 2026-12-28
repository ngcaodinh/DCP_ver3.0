import { getLogger } from '../config/logger';
import { refreshDisbursementPriorityQueue } from '../services/disbursementPriority.service';

const REFRESH_INTERVAL_MS = 60 * 60 * 1000;
let timer: ReturnType<typeof setInterval> | null = null;
let activeRefresh: Promise<void> | null = null;

/** Làm mới điểm mỗi giờ, không chạy chồng hai chu kỳ trên cùng process. */
export function startDisbursementPriorityWorker(): void {
  if (timer) return;
  /** Báo lỗi tính điểm nhưng giữ nguyên snapshot đã commit để không công bố dữ liệu nửa chừng. */
  const refresh = (): void => {
    if (activeRefresh) return;
    activeRefresh = refreshDisbursementPriorityQueue()
      .catch(() => getLogger().error('Không thể cập nhật hàng đợi ưu tiên giải ngân.'))
      .finally(() => { activeRefresh = null; });
  };
  refresh();
  timer = setInterval(refresh, REFRESH_INTERVAL_MS);
  timer.unref();
}

/** Chờ transaction đang chạy xong trước khi đóng kết nối cơ sở dữ liệu. */
export async function stopDisbursementPriorityWorker(): Promise<void> {
  if (timer) clearInterval(timer);
  timer = null;
  await activeRefresh;
}
