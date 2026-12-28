import express, { type Express } from 'express';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { connectToRedisSafely } from '../src/config/redis';
import { DonationCertificateMongoModel } from '../src/models/donationCertificateModel';
import { getDonationRecordQueue, closeDonationRecordQueues, enqueueDonationRecordJob } from '../src/queues/donationRecordQueue';
import { upsertPendingDonationCertificate } from '../src/repositories/donationCertificateRepository';

const HARNESS_HOST = '127.0.0.1';
const HARNESS_PORT = 4012;
const HARNESS_CONNECTION_BACKLOG = 2048;
const BENCHMARK_CHAIN_ID = 80_002;
const BENCHMARK_TRANSACTION_HASH = `0x${'c'.repeat(64)}`;
const BENCHMARK_OBSERVED_AT = new Date('2026-09-19T00:00:00.000Z');
const BENCHMARK_JOB_DATA = {
  authenticatedUserId: 'jmeter-benchmark-donor',
  projectId: 'jmeter-benchmark-project',
  transactionHash: BENCHMARK_TRANSACTION_HASH,
  isAnonymous: false
};

let mongoServer: MongoMemoryServer | null = null;
let server: ReturnType<Express['listen']> | null = null;
let processedJobs = 0;
let failedJobs = 0;
const certificateIds = new Set<string>();

/** Tạo input cố định để các job cùng kiểm tra một khóa idempotency certificate trong MongoDB. */
function createBenchmarkCandidate() {
  return {
    chainId: BENCHMARK_CHAIN_ID,
    transactionHash: BENCHMARK_TRANSACTION_HASH,
    donorUserId: BENCHMARK_JOB_DATA.authenticatedUserId,
    expectedProjectId: BENCHMARK_JOB_DATA.projectId,
    expectedDonorAddress: '0x1111111111111111111111111111111111111111',
    expectedAmountRaw: '1000',
    expectedIsAnonymous: false,
    firstObservedAt: BENCHMARK_OBSERVED_AT,
    requestedFinalityMode: 'RPC_FINALIZED' as const,
    allowConfirmationFallback: false
  };
}

/** Chờ worker xử lý hết các job đang chờ để kết quả benchmark bao gồm kiểm chứng idempotency hậu xử lý. */
async function drainQueue(timeoutMs = 30_000): Promise<{ drainCompleted: boolean; pendingJobs: number }> {
  const queue = getDonationRecordQueue();
  if (!queue) return { drainCompleted: false, pendingJobs: -1 };

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const counts = await queue.getJobCounts('waiting', 'active', 'delayed', 'paused');
    const pendingJobs = counts.waiting + counts.active + counts.delayed + counts.paused;
    if (pendingJobs === 0) return { drainCompleted: true, pendingJobs };
    await new Promise(resolve => setTimeout(resolve, 50));
  }

  const counts = await queue.getJobCounts('waiting', 'active', 'delayed', 'paused');
  return { drainCompleted: false, pendingJobs: counts.waiting + counts.active + counts.delayed + counts.paused };
}

/** Xóa trạng thái isolated queue và Mongo in-memory giữa các mức tải để từng mức độc lập. */
async function resetBenchmark(): Promise<void> {
  const queue = getDonationRecordQueue();
  if (!queue) throw new Error('Donation record queue is unavailable.');
  await drainQueue();
  await queue.pause(true);
  await queue.empty();
  await Promise.all([
    queue.clean(0, 'completed'),
    queue.clean(0, 'failed'),
    queue.clean(0, 'delayed')
  ]);
  await queue.resume(true);
  await DonationCertificateMongoModel.deleteMany({});
  processedJobs = 0;
  failedJobs = 0;
  certificateIds.clear();
}

/** Khởi tạo harness loopback: đo tiếp nhận durable bằng Bull/Redis và worker ghi certificate trên MongoDB in-memory. */
async function startHarness(): Promise<void> {
  await connectToRedisSafely();
  const queue = getDonationRecordQueue();
  if (!queue) throw new Error('Redis queue is unavailable. Set a reachable REDIS_URL before running JMeter.');

  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  await DonationCertificateMongoModel.init();
  queue.process(8, async () => {
    try {
      const result = await upsertPendingDonationCertificate(createBenchmarkCandidate());
      certificateIds.add(result.record.certificateId);
      processedJobs += 1;
    } catch (error) {
      failedJobs += 1;
      throw error;
    }
  });

  const application = express();
  application.use(express.json());
  application.get('/health', (_request, response) => response.status(200).json({ success: true, queue: 'ready' }));
  application.post('/benchmark/reset', async (_request, response) => {
    await resetBenchmark();
    response.status(204).end();
  });
  application.post('/benchmark/donations/record', async (_request, response) => {
    const queueResult = await enqueueDonationRecordJob(BENCHMARK_JOB_DATA);
    if (!queueResult.enqueued || queueResult.jobId === undefined) {
      response.status(503).json({ success: false, error: { code: 'QUEUE_UNAVAILABLE' } });
      return;
    }
    response.status(202).json({ success: true, data: { jobId: String(queueResult.jobId), status: 'QUEUED' } });
  });
  application.post('/benchmark/drain', async (_request, response) => {
    const drainResult = await drainQueue();
    response.status(drainResult.drainCompleted ? 200 : 504).json({
      success: drainResult.drainCompleted,
      data: {
        processedJobs,
        failedJobs,
        uniqueCertificateIds: certificateIds.size,
        certificateIds: [...certificateIds],
        ...drainResult
      }
    });
  });
  application.post('/benchmark/shutdown', (_request, response) => {
    response.status(202).end();
    response.once('finish', () => void stopHarness().finally(() => process.exit(0)));
  });

  await new Promise<void>((resolve, reject) => {
    server = application.listen({ port: HARNESS_PORT, host: HARNESS_HOST, backlog: HARNESS_CONNECTION_BACKLOG }, resolve);
    server.once('error', reject);
  });
  console.info(`JMETER_DONATION_QUEUE_HARNESS_READY=http://${HARNESS_HOST}:${HARNESS_PORT}`);
}

/** Đóng HTTP, Bull, MongoDB in-memory sau benchmark; Redis ứng dụng đang chạy không bị dừng. */
async function stopHarness(): Promise<void> {
  if (server) await new Promise<void>(resolve => server?.close(() => resolve()));
  server = null;
  await closeDonationRecordQueues();
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
  mongoServer = null;
}

void startHarness().catch(error => {
  console.error('JMETER_DONATION_QUEUE_HARNESS_FAILED', error);
  process.exitCode = 1;
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => void stopHarness().finally(() => process.exit(0)));
}
