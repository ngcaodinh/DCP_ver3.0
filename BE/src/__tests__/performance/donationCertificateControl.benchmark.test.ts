import crypto from 'crypto';
import { performance } from 'node:perf_hooks';
import type { Request, Response } from 'express';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import PDFDocument from 'pdfkit';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { handleDownloadDonationCertificatePdf } from '../../controllers/donationCertificateController';
import { DonationCertificateMongoModel } from '../../models/donationCertificateModel';
import { upsertPendingDonationCertificate } from '../../repositories/donationCertificateRepository';
import { signedPdfStore } from '../../services/signing/signedPdfStore';

const SHOULD_RUN_BENCHMARK = process.env.RUN_DONATION_CERTIFICATE_BENCHMARK === 'true';
const BENCHMARK_SAMPLE_COUNT = 1_000;
const TAMPER_SAMPLE_COUNT = 500;
const SEMANTIC_TAMPER_SAMPLE_COUNT = 500;
const ORIGINAL_CONTROL_SAMPLE_COUNT = 500;
const BENCHMARK_CHAIN_ID = 80_002;
const BENCHMARK_OBSERVED_AT = new Date('2026-09-14T00:00:00.000Z');
const benchmarkDescribe = SHOULD_RUN_BENCHMARK ? describe : describe.skip;

interface LatencyStatistics {
  sampleCount: number;
  successCount: number;
  successRatePercent: number;
  meanMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
}

interface ResponseRecorder {
  response: Response;
  getStatusCode: () => number | null;
  getPayload: () => unknown;
}

let mongoServer: MongoMemoryServer;
let benchmarkPdf: Buffer;
let uniqueCertificateStatistics: LatencyStatistics | null = null;
let duplicateTransactionStatistics: LatencyStatistics | null = null;
let randomFuzzingStatistics: LatencyStatistics | null = null;
let semanticTamperingStatistics: LatencyStatistics | null = null;
let originalControlStatistics: LatencyStatistics | null = null;

/** Tạo transaction hash có định dạng EVM hợp lệ và không trùng cho mẫu benchmark. */
function createTransactionHash(sampleIndex: number): string {
  return `0x${sampleIndex.toString(16).padStart(64, '0')}`;
}

/** Tạo input candidate đi qua repository thật, gồm unique index MongoDB thay vì mock. */
function createCandidateInput(sampleIndex: number): {
  chainId: number;
  transactionHash: string;
  donorUserId: string;
  expectedProjectId: string;
  expectedDonorAddress: string;
  expectedAmountRaw: string;
  expectedIsAnonymous: false;
  firstObservedAt: Date;
  requestedFinalityMode: 'RPC_FINALIZED';
  allowConfirmationFallback: boolean;
} {
  return {
    chainId: BENCHMARK_CHAIN_ID,
    transactionHash: createTransactionHash(sampleIndex),
    donorUserId: 'benchmark-donor',
    expectedProjectId: 'benchmark-project',
    expectedDonorAddress: '0x1111111111111111111111111111111111111111',
    expectedAmountRaw: '1000',
    expectedIsAnonymous: false,
    firstObservedAt: BENCHMARK_OBSERVED_AT,
    requestedFinalityMode: 'RPC_FINALIZED',
    allowConfirmationFallback: false
  };
}

/** Tạo PDF thật bằng PDFKit để GridFS và kiểm tra SHA-256 không chạy trên dữ liệu giả dạng text. */
function createBenchmarkPdf(content: string = 'DCP donation certificate benchmark PDF'): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const document = new PDFDocument({ margin: 48 });
    const chunks: Buffer[] = [];
    document.on('data', (chunk: Buffer) => chunks.push(chunk));
    document.once('end', () => resolve(Buffer.concat(chunks)));
    document.once('error', reject);
    document.fontSize(16).text(content);
    document.fontSize(10).text('This file exists only for local integrity-measurement tests.');
    document.end();
  });
}

/** Tạo PDF lệch 1–8 byte nhưng vẫn giữ một bản gốc để đối chiếu SHA-256. */
function createTamperedPdf(originalPdf: Buffer, sampleIndex: number): Buffer {
  const tamperedPdf = Buffer.from(originalPdf);
  const changedByteCount = sampleIndex % 8 + 1;
  for (let byteOffset = 0; byteOffset < changedByteCount; byteOffset += 1) {
    const bytePosition = (sampleIndex * 17 + byteOffset) % tamperedPdf.length;
    tamperedPdf[bytePosition] ^= 0xff;
  }
  return tamperedPdf;
}

/** Tạo response recorder tối thiểu để gọi controller thật và đọc HTTP status mà không mock repository hoặc GridFS. */
function createResponseRecorder(): ResponseRecorder {
  let statusCode: number | null = null;
  let payload: unknown = null;
  const responseRecorder = {
    status: (status: number) => {
      statusCode = status;
      return responseRecorder;
    },
    json: (body: unknown) => {
      payload = body;
      return responseRecorder;
    },
    setHeader: () => responseRecorder,
    send: (body: unknown) => {
      payload = body;
      return responseRecorder;
    }
  };
  return { response: responseRecorder as unknown as Response, getStatusCode: () => statusCode, getPayload: () => payload };
}

/** Tính mean và percentile từ thời gian từng request để không nhầm throughput với latency. */
function calculateLatencyStatistics(durationsMs: number[], successfulSamples: number): LatencyStatistics {
  const sortedDurations = [...durationsMs].sort((left, right) => left - right);
  const getPercentile = (percentile: number): number => sortedDurations[Math.max(0, Math.ceil(sortedDurations.length * percentile) - 1)];
  const round = (value: number): number => Number(value.toFixed(3));
  return {
    sampleCount: durationsMs.length,
    successCount: successfulSamples,
    successRatePercent: round(successfulSamples / durationsMs.length * 100),
    meanMs: round(durationsMs.reduce((sum, duration) => sum + duration, 0) / durationsMs.length),
    p50Ms: round(getPercentile(0.5)),
    p95Ms: round(getPercentile(0.95)),
    p99Ms: round(getPercentile(0.99))
  };
}

/** Tạo record certificate đã đủ hai chữ ký để endpoint đi qua đọc GridFS và kiểm tra SHA-256. */
function createSignedCertificateRecord(certificateId: string, storageKey: string, originalPdfSha256: string): Record<string, unknown> {
  const now = BENCHMARK_OBSERVED_AT;
  return {
    certificateId,
    schemaVersion: 1,
    chainId: BENCHMARK_CHAIN_ID,
    transactionHash: createTransactionHash(Number.parseInt(certificateId.slice(-8), 16) || 1),
    donorUserId: 'benchmark-donor',
    expectedProjectId: 'benchmark-project',
    expectedDonorAddress: '0x1111111111111111111111111111111111111111',
    expectedAmountRaw: '1000',
    expectedIsAnonymous: false,
    signatures: {
      fundIssuer: { status: 'SIGNED', attemptCount: 1, signedAt: now, certSubject: 'CN=Benchmark DAO', tsaUsed: false },
      implementingOrg: { status: 'SIGNED', attemptCount: 1, signedAt: now, certSubject: 'CN=Benchmark Organization', tsaUsed: false },
      padesLevel: 'B-B',
      providerMode: 'DEMO',
      pdfStorageKey: storageKey,
      pdfSha256: originalPdfSha256,
      fullySignedAt: now
    },
    firstObservedAt: now,
    issuanceStatus: 'ISSUED',
    issuanceEmail: { status: 'SENT', attemptCount: 1 },
    revocationEmail: { status: 'NOT_QUEUED', attemptCount: 0 },
    requestedFinalityMode: 'RPC_FINALIZED',
    allowConfirmationFallback: false,
    finalityCheckCount: 1,
    nextFinalityCheckAt: now,
    issuedAt: now,
    createdAt: now,
    updatedAt: now
  };
}

/** Lưu các artifact PDF vào GridFS kèm hash của bản gốc để endpoint tự đối soát khi tải xuống. */
async function seedPdfIntegritySamples(
  samples: Array<{ certificateId: string; storageKey: string; pdf: Buffer }>,
  originalPdfSha256: string
): Promise<void> {
  await DonationCertificateMongoModel.insertMany(samples.map(sample => createSignedCertificateRecord(sample.certificateId, sample.storageKey, originalPdfSha256)));
  await Promise.all(samples.map(sample => signedPdfStore.put(sample.storageKey, sample.pdf, {
    certificateId: sample.certificateId,
    signerRole: 'IMPLEMENTING_ORG',
    inputSha256: originalPdfSha256,
    certSubject: 'CN=Benchmark Organization',
    signedAt: BENCHMARK_OBSERVED_AT,
    tsaUsed: false,
    padesLevel: 'B-B'
  })));
}

/** Đo toàn bộ đường truy xuất PDF, bao gồm đọc GridFS, băm SHA-256 và phản hồi của controller. */
async function measurePdfDownloadOutcomes(
  samples: Array<{ certificateId: string }>,
  isCorrectOutcome: (statusCode: number | null, payload: unknown) => boolean
): Promise<LatencyStatistics> {
  const results = await Promise.all(samples.map(async sample => {
    const responseRecorder = createResponseRecorder();
    const startedAt = performance.now();
    await handleDownloadDonationCertificatePdf({ params: { certificateId: sample.certificateId } } as unknown as Request, responseRecorder.response);
    return { elapsedMs: performance.now() - startedAt, statusCode: responseRecorder.getStatusCode(), payload: responseRecorder.getPayload() };
  }));
  return calculateLatencyStatistics(
    results.map(result => result.elapsedMs),
    results.filter(result => isCorrectOutcome(result.statusCode, result.payload)).length
  );
}

/** Xác nhận controller từ chối PDF khác hash gốc bằng mã lỗi không cung cấp artifact đã ký. */
function isHashMismatchRejected(statusCode: number | null, payload: unknown): boolean {
  return statusCode === 409 && typeof payload === 'object' && payload !== null && 'errorCode' in payload && payload.errorCode === 'SIGNED_PDF_UNAVAILABLE';
}

benchmarkDescribe('donation certificate control benchmark on real MongoDB', () => {
  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    await DonationCertificateMongoModel.init();
    benchmarkPdf = await createBenchmarkPdf();
  }, 60_000);

  beforeEach(async () => {
    await Promise.all([
      DonationCertificateMongoModel.deleteMany({}),
      mongoose.connection.collection('signedCertificatePdfs.files').deleteMany({}),
      mongoose.connection.collection('signedCertificatePdfs.chunks').deleteMany({})
    ]);
  });

  afterAll(async () => {
    console.info(`DCP_DONATION_CERTIFICATE_BENCHMARK=${JSON.stringify({
      environment: {
        mongodb: 'MongoMemoryServer',
        node: process.version,
        platform: process.platform,
        pdfSizeBytes: benchmarkPdf?.length ?? 0
      },
      uniqueTransactions: uniqueCertificateStatistics,
      duplicateTransactionIdempotency: duplicateTransactionStatistics,
      randomFuzzingSha256Guard: randomFuzzingStatistics,
      semanticTamperingSha256Guard: semanticTamperingStatistics,
      originalPdfControl: originalControlStatistics
    })}`);
    await mongoose.disconnect();
    await mongoServer.stop();
  });

  it('đo 1.000 giao dịch khác nhau qua repository và unique index MongoDB thật', async () => {
    const results = await Promise.all(Array.from({ length: BENCHMARK_SAMPLE_COUNT }, async (_, sampleIndex) => {
      const startedAt = performance.now();
      const result = await upsertPendingDonationCertificate(createCandidateInput(sampleIndex + 1));
      return { elapsedMs: performance.now() - startedAt, result };
    }));
    uniqueCertificateStatistics = calculateLatencyStatistics(
      results.map(result => result.elapsedMs),
      results.filter(result => result.result.created).length
    );

    expect(new Set(results.map(result => result.result.record.certificateId))).toHaveLength(BENCHMARK_SAMPLE_COUNT);
    expect(uniqueCertificateStatistics.successCount).toBe(BENCHMARK_SAMPLE_COUNT);
    expect(await DonationCertificateMongoModel.countDocuments()).toBe(BENCHMARK_SAMPLE_COUNT);
  });

  it('đo 1.000 request đồng thời cho cùng transaction qua duplicate-key handling MongoDB thật', async () => {
    const input = createCandidateInput(BENCHMARK_SAMPLE_COUNT + 1);
    const results = await Promise.all(Array.from({ length: BENCHMARK_SAMPLE_COUNT }, async () => {
      const startedAt = performance.now();
      const result = await upsertPendingDonationCertificate(input);
      return { elapsedMs: performance.now() - startedAt, result };
    }));
    duplicateTransactionStatistics = calculateLatencyStatistics(
      results.map(result => result.elapsedMs),
      results.filter(result => result.result.record.certificateId === results[0].result.record.certificateId).length
    );

    expect(results.filter(result => result.result.created)).toHaveLength(1);
    expect(duplicateTransactionStatistics.successCount).toBe(BENCHMARK_SAMPLE_COUNT);
    expect(await DonationCertificateMongoModel.countDocuments({
      chainId: BENCHMARK_CHAIN_ID,
      transactionHash: input.transactionHash
    })).toBe(1);
  });

  it('đo 500 PDF thật trong GridFS bị đổi 1–8 byte và bị controller chặn theo SHA-256', async () => {
    const originalPdfSha256 = crypto.createHash('sha256').update(benchmarkPdf).digest('hex');
    const samples = Array.from({ length: TAMPER_SAMPLE_COUNT }, (_, sampleIndex) => {
      const certificateId = `DCP-2026-${(sampleIndex + 1).toString(16).padStart(32, '0').toUpperCase()}`;
      return { certificateId, storageKey: `benchmark/${certificateId}.pdf`, pdf: createTamperedPdf(benchmarkPdf, sampleIndex) };
    });
    await seedPdfIntegritySamples(samples, originalPdfSha256);
    randomFuzzingStatistics = await measurePdfDownloadOutcomes(samples, isHashMismatchRejected);

    expect(randomFuzzingStatistics.successCount).toBe(TAMPER_SAMPLE_COUNT);
  });

  it('đo 500 PDF hợp lệ có nội dung bị thay đổi và bị controller chặn theo SHA-256', async () => {
    const originalPdfSha256 = crypto.createHash('sha256').update(benchmarkPdf).digest('hex');
    const semanticallyTamperedPdf = await createBenchmarkPdf('DCP donation certificate: beneficiary changed without authorization');
    expect(crypto.createHash('sha256').update(semanticallyTamperedPdf).digest('hex')).not.toBe(originalPdfSha256);
    const samples = Array.from({ length: SEMANTIC_TAMPER_SAMPLE_COUNT }, (_, sampleIndex) => {
      const certificateId = `DCP-2026-${(sampleIndex + 10_001).toString(16).padStart(32, '0').toUpperCase()}`;
      return { certificateId, storageKey: `benchmark/${certificateId}.pdf`, pdf: semanticallyTamperedPdf };
    });
    await seedPdfIntegritySamples(samples, originalPdfSha256);
    semanticTamperingStatistics = await measurePdfDownloadOutcomes(samples, isHashMismatchRejected);

    expect(semanticTamperingStatistics.successCount).toBe(SEMANTIC_TAMPER_SAMPLE_COUNT);
  });

  it('đo 500 PDF nguyên bản để tính tỷ lệ từ chối sai của controller', async () => {
    const originalPdfSha256 = crypto.createHash('sha256').update(benchmarkPdf).digest('hex');
    const samples = Array.from({ length: ORIGINAL_CONTROL_SAMPLE_COUNT }, (_, sampleIndex) => {
      const certificateId = `DCP-2026-${(sampleIndex + 20_001).toString(16).padStart(32, '0').toUpperCase()}`;
      return { certificateId, storageKey: `benchmark/${certificateId}.pdf`, pdf: benchmarkPdf };
    });
    await seedPdfIntegritySamples(samples, originalPdfSha256);
    originalControlStatistics = await measurePdfDownloadOutcomes(samples, statusCode => statusCode === 200);

    expect(originalControlStatistics.successCount).toBe(ORIGINAL_CONTROL_SAMPLE_COUNT);
  });
});
