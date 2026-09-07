import { getLogger } from '../config/logger';
import { expireOverdueFeedbackModerationCases } from '../services/feedbackModerationCommitteeVoting.service';

const logger = getLogger();
const EXPIRY_POLL_INTERVAL_MS = 60 * 60 * 1000;
let intervalId: ReturnType<typeof setInterval> | null = null;

/** Khởi động quét deadline moderation để proposal quá hạn được giải phóng và không thể bị vote muộn. */
export function startFeedbackModerationCommitteeExpiryWorker(): void {
  if (intervalId) return;
  void runFeedbackModerationCommitteeExpiryOnce();
  intervalId = setInterval(() => { void runFeedbackModerationCommitteeExpiryOnce(); }, EXPIRY_POLL_INTERVAL_MS);
}

/** Dừng timer khi shutdown để process không giữ event loop hoặc tiếp tục mutation sau signal. */
export function stopFeedbackModerationCommitteeExpiryWorker(): void {
  if (intervalId) clearInterval(intervalId);
  intervalId = null;
}

/** Quét một chu kỳ và ghi log chỉ theo tổng số, không lộ feedback ID hay nội dung phản hồi. */
export async function runFeedbackModerationCommitteeExpiryOnce(): Promise<number> {
  try {
    const expiredCount = await expireOverdueFeedbackModerationCases();
    logger.info('Đã quét deadline moderation feedback.', { context: { expiredCount } });
    return expiredCount;
  } catch (error) {
    logger.error('Không thể quét deadline moderation feedback.', { errorMessage: error instanceof Error ? error.message : 'UNKNOWN_ERROR' });
    throw error;
  }
}
