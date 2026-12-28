import { createHash } from 'crypto';
import Queue from 'bull';
import { getLogger } from '../config/logger';
import { getRedisClientIfReady } from '../config/redis';

const logger = getLogger();
const DONATION_RECORD_QUEUE_NAME = process.env.DONATION_RECORD_QUEUE_NAME?.trim() || 'donation-record';
const DONATION_RECORD_DLQ_NAME = `${DONATION_RECORD_QUEUE_NAME}:dlq`;
const DONATION_RECORD_MAX_ATTEMPTS = 3;

export interface DonationRecordJobData {
  authenticatedUserId: string;
  projectId: string;
  transactionHash: string;
  isAnonymous: boolean;
}

let donationRecordQueue: Queue.Queue<DonationRecordJobData> | null = null;
let donationRecordDlq: Queue.Queue<DonationRecordJobData> | null = null;

/** Lấy URL Redis đã kết nối để API chỉ xác nhận request khi broker thực sự sẵn sàng. */
function getRedisUrl(): string | null {
  return getRedisClientIfReady()?.options?.url ?? process.env.REDIS_URL?.trim() ?? null;
}

/** Khởi tạo queue xử lý và DLQ để lưu các job hết retry phục vụ điều tra hoặc replay có kiểm soát. */
function getDonationRecordQueueInstance(): Queue.Queue<DonationRecordJobData> | null {
  if (donationRecordQueue) return donationRecordQueue;
  const redisUrl = getRedisUrl();
  if (!redisUrl) return null;

  donationRecordQueue = new Queue<DonationRecordJobData>(DONATION_RECORD_QUEUE_NAME, redisUrl, {
    defaultJobOptions: {
      attempts: DONATION_RECORD_MAX_ATTEMPTS,
      backoff: { type: 'exponential', delay: 1_000 },
      removeOnComplete: 100,
      removeOnFail: 200
    }
  });
  donationRecordDlq = new Queue<DonationRecordJobData>(DONATION_RECORD_DLQ_NAME, redisUrl, {
    defaultJobOptions: { attempts: 1, removeOnComplete: true, removeOnFail: 200 }
  });
  return donationRecordQueue;
}

/** Sinh job ID idempotent để cùng giao dịch không tạo nhiều tác vụ ghi nhận song song. */
function getDonationRecordJobId(data: DonationRecordJobData): string {
  const fingerprint = createHash('sha256')
    .update(`${data.authenticatedUserId}:${data.projectId}:${data.transactionHash}:${data.isAnonymous}`)
    .digest('hex');
  return `donation-record:${fingerprint}`;
}

/** Đẩy yêu cầu ghi nhận donation vào Redis và chỉ báo thành công sau khi Bull đã lưu job. */
export async function enqueueDonationRecordJob(data: DonationRecordJobData): Promise<{ enqueued: boolean; jobId?: string | number }> {
  const queue = getDonationRecordQueueInstance();
  if (!queue) return { enqueued: false };

  const jobId = getDonationRecordJobId(data);
  try {
    const existingJob = await queue.getJob(jobId);
    if (existingJob) return { enqueued: true, jobId: existingJob.id };
    const job = await queue.add(data, { jobId });
    return { enqueued: true, jobId: job.id };
  } catch (error) {
    const existingJob = await queue.getJob(jobId).catch(() => null);
    if (existingJob) return { enqueued: true, jobId: existingJob.id };
    logger.error('Không thể enqueue donation record job.', {
      errorMessage: error instanceof Error ? error.message : 'UNKNOWN_ERROR'
    });
    return { enqueued: false };
  }
}

/** Cung cấp queue cho worker, không để worker tự tạo broker khi Redis chưa sẵn sàng. */
export function getDonationRecordQueue(): Queue.Queue<DonationRecordJobData> | null {
  return getDonationRecordQueueInstance();
}

/** Lưu job đã hết retry vào DLQ để operator có thể điều tra và replay có kiểm soát. */
export async function moveDonationRecordJobToDlq(data: DonationRecordJobData, failedJobId: string | number): Promise<void> {
  await donationRecordDlq?.add(data, { jobId: `failed:${failedJobId}` });
}

/** Đóng kết nối Bull khi worker shutdown graceful. */
export async function closeDonationRecordQueues(): Promise<void> {
  await Promise.all([donationRecordQueue?.close(), donationRecordDlq?.close()]);
  donationRecordQueue = null;
  donationRecordDlq = null;
}
