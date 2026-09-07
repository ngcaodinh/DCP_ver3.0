import { getLogger } from '../config/logger';
import { runWithWorkerContext } from '../config/requestContext';
import { runEvidencePostHocLocalizationBatch } from '../services/evidencePostHocLocalization.service';

const logger = getLogger();
const EVIDENCE_POSTHOC_POLL_INTERVAL_MS = 60_000;
const EVIDENCE_POSTHOC_MAX_ITEMS_PER_RUN = 20;
let intervalId: ReturnType<typeof setInterval> | null = null;
let isRunning = false;

/** Khởi động hậu kiểm định kỳ sau khi phiên thực địa đóng; worker không tạo notification hay luồng bỏ phiếu. */
export function startEvidencePostHocLocalizationWorker(): void {
  if (intervalId || process.env.EVIDENCE_POSTHOC_LOCALIZATION_ENABLED === 'false') return;
  void runScheduledEvidencePostHocLocalization();
  intervalId = setInterval(() => { void runScheduledEvidencePostHocLocalization(); }, EVIDENCE_POSTHOC_POLL_INTERVAL_MS);
}

/** Dừng interval để graceful shutdown không để job mới chạy sau khi HTTP server đã đóng. */
export function stopEvidencePostHocLocalizationWorker(): void {
  if (intervalId) clearInterval(intervalId);
  intervalId = null;
}

/** Chống chồng vòng xử lý và giữ log bounded theo batch thay vì theo dữ liệu tọa độ từng ảnh. */
async function runScheduledEvidencePostHocLocalization(): Promise<void> {
  if (isRunning) return;
  isRunning = true;
  try {
    const result = await runWithWorkerContext('evidence-posthoc-localization', () => runEvidencePostHocLocalizationBatch(EVIDENCE_POSTHOC_MAX_ITEMS_PER_RUN));
    if (result.processed) logger.info('Đã chạy hậu kiểm vị trí evidence.', { context: result });
  } catch (error) {
    logger.error('Hậu kiểm vị trí evidence thất bại.', { errorMessage: error instanceof Error ? error.message : 'Unknown error' });
  } finally {
    isRunning = false;
  }
}
