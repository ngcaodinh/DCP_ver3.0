import { getLogger } from '../config/logger';
import { runWithWorkerContext } from '../config/requestContext';
import { reconcilePendingSessionPhotoReleases } from '../services/fieldSession.service';

const logger = getLogger();
const PHOTO_RESERVATION_RECOVERY_INTERVAL_MS = 60_000;
const PHOTO_RESERVATION_RECOVERY_LIMIT = 50;
let intervalId: ReturnType<typeof setInterval> | null = null;
let isRunning = false;

/** Khởi động worker bù quota bền vững cho reservation đã đánh dấu RELEASE_PENDING nhưng caller bị lỗi tạm thời. */
export function startFieldSessionPhotoReservationRecoveryWorker(): void {
  if (intervalId) return;
  void runScheduledFieldSessionPhotoReservationRecovery();
  intervalId = setInterval(() => { void runScheduledFieldSessionPhotoReservationRecovery(); }, PHOTO_RESERVATION_RECOVERY_INTERVAL_MS);
}

/** Dừng worker recovery trước shutdown để không mở giao dịch Mongo mới khi tiến trình đang thoát. */
export function stopFieldSessionPhotoReservationRecoveryWorker(): void {
  if (intervalId) clearInterval(intervalId);
  intervalId = null;
}

/** Chống vòng recovery chồng nhau và log theo batch, không ghi dữ liệu evidence nhạy cảm. */
async function runScheduledFieldSessionPhotoReservationRecovery(): Promise<void> {
  if (isRunning) return;
  isRunning = true;
  try {
    const releasedCount = await runWithWorkerContext('field-session-photo-reservation-recovery', () => reconcilePendingSessionPhotoReleases(PHOTO_RESERVATION_RECOVERY_LIMIT));
    if (releasedCount) logger.info('Đã khôi phục quota evidence bị kẹt.', { context: { releasedCount } });
  } catch (error) {
    logger.error('Khôi phục quota evidence thất bại; sẽ thử lại ở chu kỳ sau.', { errorMessage: error instanceof Error ? error.message : 'Unknown error' });
  } finally {
    isRunning = false;
  }
}

export const __fieldSessionPhotoReservationRecoveryWorkerTestHooks = { runScheduledFieldSessionPhotoReservationRecovery };
