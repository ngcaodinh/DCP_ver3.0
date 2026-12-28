import express, { type Express } from 'express';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { DonationCertificateMongoModel } from '../src/models/donationCertificateModel';
import { upsertPendingDonationCertificate } from '../src/repositories/donationCertificateRepository';

const HARNESS_HOST = '127.0.0.1';
const HARNESS_PORT = 4011;
const HARNESS_CONNECTION_BACKLOG = 2048;
const BENCHMARK_CHAIN_ID = 80_002;
const BENCHMARK_TRANSACTION_HASH = `0x${'c'.repeat(64)}`;
const BENCHMARK_OBSERVED_AT = new Date('2026-09-18T00:00:00.000Z');

let mongoServer: MongoMemoryServer | null = null;
let server: ReturnType<Express['listen']> | null = null;

/** Tạo input cố định để mọi request JMeter cạnh tranh cùng một khóa idempotency MongoDB. */
function createBenchmarkCandidate(): {
  chainId: number;
  transactionHash: string;
  donorUserId: string;
  expectedProjectId: string;
  expectedDonorAddress: string;
  expectedAmountRaw: string;
  expectedIsAnonymous: false;
  firstObservedAt: Date;
  requestedFinalityMode: 'RPC_FINALIZED';
  allowConfirmationFallback: false;
} {
  return {
    chainId: BENCHMARK_CHAIN_ID,
    transactionHash: BENCHMARK_TRANSACTION_HASH,
    donorUserId: 'jmeter-benchmark-donor',
    expectedProjectId: 'jmeter-benchmark-project',
    expectedDonorAddress: '0x1111111111111111111111111111111111111111',
    expectedAmountRaw: '1000',
    expectedIsAnonymous: false,
    firstObservedAt: BENCHMARK_OBSERVED_AT,
    requestedFinalityMode: 'RPC_FINALIZED',
    allowConfirmationFallback: false
  };
}

/** Khởi tạo HTTP harness chỉ bind loopback để JMeter đo đường repository thật mà không mở endpoint ứng dụng. */
async function startHarness(): Promise<void> {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  await DonationCertificateMongoModel.init();

  const application = express();
  application.use(express.json());
  application.get('/health', (_request, response) => response.status(200).json({ success: true }));
  application.post('/benchmark/reset', async (_request, response) => {
    await DonationCertificateMongoModel.deleteMany({});
    response.status(204).send();
  });
  application.post('/benchmark/certificates/create', async (_request, response) => {
    const result = await upsertPendingDonationCertificate(createBenchmarkCandidate());
    response.status(200).json({ success: true, data: { certificate: { certificateId: result.record.certificateId, created: result.created } } });
  });
  application.post('/benchmark/shutdown', (_request, response) => {
    response.status(202).end();
    response.once('finish', () => {
      void stopHarness().finally(() => process.exit(0));
    });
  });

  await new Promise<void>((resolve, reject) => {
    // Dùng backlog lớn hơn số virtual user để JMeter đo repository thay vì bị giới hạn hàng đợi TCP mặc định của harness.
    server = application.listen({ port: HARNESS_PORT, host: HARNESS_HOST, backlog: HARNESS_CONNECTION_BACKLOG }, resolve);
    server.once('error', reject);
  });
  console.info(`JMETER_CERTIFICATE_HARNESS_READY=http://${HARNESS_HOST}:${HARNESS_PORT}`);
}

/** Đóng HTTP server và MongoDB in-memory khi JMeter runner kết thúc hoặc nhận tín hiệu dừng. */
async function stopHarness(): Promise<void> {
  if (server) await new Promise<void>(resolve => server?.close(() => resolve()));
  server = null;
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
  mongoServer = null;
}

void startHarness().catch(error => {
  console.error('JMETER_CERTIFICATE_HARNESS_FAILED', error);
  process.exitCode = 1;
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void stopHarness().finally(() => process.exit(0));
  });
}
