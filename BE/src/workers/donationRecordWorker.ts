import type { Job } from 'bull';
import { getLogger } from '../config/logger';
import { closeDonationRecordQueues, getDonationRecordQueue, moveDonationRecordJobToDlq, type DonationRecordJobData } from '../queues/donationRecordQueue';
import { recordDonationFromTransactionHash } from '../services/donationService';

const logger = getLogger();
const DONATION_RECORD_WORKER_CONCURRENCY = 8;
let workerStarted = false;

/** Xử lý một donation record đã được Redis lưu bền, giữ nguyên kiểm tra on-chain và idempotency của service hiện có. */
export async function processDonationRecordJob(data: DonationRecordJobData): Promise<void> {
  await recordDonationFromTransactionHash(data.authenticatedUserId, data.projectId, data.transactionHash, data.isAnonymous);
}

/** Khởi động consumer Bull với concurrency giới hạn để tải đỉnh được hấp thụ bởi queue thay vì HTTP request. */
export function startDonationRecordWorker(): void {
  if (workerStarted || process.env.RUN_WORKERS === 'false') return;
  const queue = getDonationRecordQueue();
  if (!queue) {
    logger.warn('Donation record worker không khởi động vì Redis queue chưa sẵn sàng.');
    return;
  }

  workerStarted = true;
  queue.process(DONATION_RECORD_WORKER_CONCURRENCY, async (job: Job<DonationRecordJobData>) => {
    await processDonationRecordJob(job.data);
  });
  queue.on('failed', (job, error) => {
    if (job.attemptsMade < (job.opts.attempts ?? 1)) return;
    void moveDonationRecordJobToDlq(job.data, job.id).catch(dlqError => {
      logger.error('Không thể chuyển donation record job vào DLQ.', {
        errorMessage: dlqError instanceof Error ? dlqError.message : 'UNKNOWN_ERROR'
      });
    });
    logger.error('Donation record job đã hết retry.', {
      jobId: job.id,
      errorMessage: error instanceof Error ? error.message : 'UNKNOWN_ERROR'
    });
  });
}

/** Dừng consumer và đóng queue để không nhận job mới trong graceful shutdown. */
export async function stopDonationRecordWorker(): Promise<void> {
  workerStarted = false;
  await closeDonationRecordQueues();
}
