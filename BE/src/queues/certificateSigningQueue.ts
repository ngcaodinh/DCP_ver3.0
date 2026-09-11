import Queue from 'bull';

type CertificateSigningJob = { batchId: string };
let queue: Queue.Queue<CertificateSigningJob> | null = null;

function getQueue(): Queue.Queue<CertificateSigningJob> | null {
  const redisUrl = process.env.REDIS_URL?.trim() || 'redis://127.0.0.1:6379';
  if (!queue) queue = new Queue<CertificateSigningJob>('certificate-signing', redisUrl, { defaultJobOptions: { attempts: 1, removeOnComplete: 100, removeOnFail: 200 } });
  return queue;
}

/** Queue tách HTTP request khỏi thời gian chờ xác nhận/ghi PDF. */
export async function enqueueCertificateSigningBatch(batchId: string): Promise<boolean> {
  const signingQueue = getQueue();
  if (!signingQueue) return false;
  await signingQueue.add({ batchId }, { jobId: `certificate-signing:${batchId}` });
  return true;
}

export function getCertificateSigningQueue(): Queue.Queue<CertificateSigningJob> | null { return getQueue(); }

export async function closeCertificateSigningQueue(): Promise<void> {
  await queue?.close();
  queue = null;
}
