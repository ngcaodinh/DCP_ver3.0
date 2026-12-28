import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { Wallet, verifyMessage, type HDNodeWallet } from 'ethers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Benchmark này đo primitive SHA-256/ECDSA trên payload giả lập; không thay thế kiểm thử luồng cảnh báo, Pinata/IPFS hay MongoDB production.
const SHOULD_RUN_BENCHMARK = process.env.RUN_TAMPER_DETECTION_BENCHMARK === 'true';
const benchmarkDescribe = SHOULD_RUN_BENCHMARK ? describe : describe.skip;
const MONEY_TAMPER_SAMPLE_COUNT = 500;
const BENEFICIARY_TAMPER_SAMPLE_COUNT = 500;
const IPFS_TAMPER_SAMPLE_COUNT = 200;
const EXIF_TAMPER_SAMPLE_COUNT = 200;
const DISBURSEMENT_DELETION_SAMPLE_COUNT = 100;
const ECDSA_FORGERY_SAMPLE_COUNT = 1_000;

interface DetectionMetrics {
  scenario: string;
  sampleCount: number;
  detectedCount: number;
  truePositiveRatePercent: number;
  meanLatencyMs: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
}

interface HashTamperingScenario {
  scenario: string;
  sampleCount: number;
  createOriginal: (sampleIndex: number) => Buffer;
  createTampered: (original: Buffer, sampleIndex: number) => Buffer;
}

let genuineSigner: HDNodeWallet;
let forgedSigner: HDNodeWallet;
const benchmarkMetrics: DetectionMetrics[] = [];

/** Tạo SHA-256 dạng hex cho snapshot trước và sau khi có một thay đổi ngoài chuỗi. */
function createSha256(value: Buffer): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

/** Đổi một byte xác định để mô phỏng file bị ghi đè mà vẫn giữ dữ liệu đầu vào có kích thước hợp lệ. */
function mutateSingleByte(original: Buffer, sampleIndex: number): Buffer {
  const tampered = Buffer.from(original);
  const byteOffset = sampleIndex % tampered.length;
  tampered[byteOffset] ^= 0xff;
  return tampered;
}

/** Chuẩn hóa số liệu latency theo từng mẫu, không nhầm lẫn thời gian xử lý với throughput toàn batch. */
function calculateDetectionMetrics(
  scenario: string,
  sampleCount: number,
  detectedCount: number,
  latenciesMs: number[]
): DetectionMetrics {
  const sortedLatencies = [...latenciesMs].sort((left, right) => left - right);
  const percentile = (ratio: number): number => sortedLatencies[Math.max(0, Math.ceil(sortedLatencies.length * ratio) - 1)] ?? 0;
  const round = (value: number): number => Number(value.toFixed(6));
  return {
    scenario,
    sampleCount,
    detectedCount,
    truePositiveRatePercent: round(detectedCount / sampleCount * 100),
    meanLatencyMs: round(latenciesMs.reduce((sum, latency) => sum + latency, 0) / sampleCount),
    p50LatencyMs: round(percentile(0.5)),
    p95LatencyMs: round(percentile(0.95))
  };
}

/** Đo việc so sánh SHA-256 phát hiện một payload hay artifact đã bị can thiệp sau khi snapshot. */
function measureHashTampering(scenario: HashTamperingScenario): DetectionMetrics {
  const latenciesMs: number[] = [];
  let detectedCount = 0;
  for (let sampleIndex = 0; sampleIndex < scenario.sampleCount; sampleIndex += 1) {
    const original = scenario.createOriginal(sampleIndex);
    const expectedHash = createSha256(original);
    const tampered = scenario.createTampered(original, sampleIndex);
    const startedAt = performance.now();
    const isDetected = !crypto.timingSafeEqual(Buffer.from(expectedHash, 'hex'), Buffer.from(createSha256(tampered), 'hex'));
    latenciesMs.push(performance.now() - startedAt);
    if (isDetected) detectedCount += 1;
  }
  return calculateDetectionMetrics(scenario.scenario, scenario.sampleCount, detectedCount, latenciesMs);
}

/** Đo việc chữ ký do ví không được ủy quyền tạo bị loại khi khôi phục signer từ thông điệp gốc. */
async function measureEcdsaForgeryDetection(): Promise<DetectionMetrics> {
  const latenciesMs: number[] = [];
  let detectedCount = 0;
  for (let sampleIndex = 0; sampleIndex < ECDSA_FORGERY_SAMPLE_COUNT; sampleIndex += 1) {
    const message = `DCP committee approval: disbursement-${sampleIndex}`;
    const forgedSignature = await forgedSigner.signMessage(message);
    const startedAt = performance.now();
    const recoveredSigner = verifyMessage(message, forgedSignature);
    const isDetected = recoveredSigner.toLowerCase() !== genuineSigner.address.toLowerCase();
    latenciesMs.push(performance.now() - startedAt);
    if (isDetected) detectedCount += 1;
  }
  return calculateDetectionMetrics('Giả mạo chữ ký ECDSA', ECDSA_FORGERY_SAMPLE_COUNT, detectedCount, latenciesMs);
}

/** Tạo payload canonical của giao dịch để thay đổi amountRaw có thể được đối chiếu bằng mã băm. */
function createMoneyRecord(sampleIndex: number): Buffer {
  return Buffer.from(JSON.stringify({ donationId: `donation-${sampleIndex}`, amountRaw: '500000', projectId: 'project-1' }));
}

/** Tạo payload canonical chứa thông tin người thụ hưởng cho bài đo thay đổi trường nghiệp vụ. */
function createBeneficiaryRecord(sampleIndex: number): Buffer {
  return Buffer.from(JSON.stringify({ requestId: `disbursement-${sampleIndex}`, beneficiaryWallet: '0x1111111111111111111111111111111111111111', bankAccount: '0123456789' }));
}

/** Tạo artifact PDF đại diện chứng từ trước khi nội dung tương ứng CID bị thay thế trái phép. */
function createIpfsDocument(sampleIndex: number): Buffer {
  return Buffer.from(`%PDF-1.7\nDCP evidence document ${sampleIndex}\n%%EOF`);
}

/** Tạo JPEG tối thiểu có vùng EXIF để phép đo chỉ thay đổi metadata vẫn làm sai hash toàn bộ file. */
function createEvidencePhoto(sampleIndex: number): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe1]), Buffer.from(`Exif\u0000\u0000capturedAt=2026-09-17T00:00:${sampleIndex.toString().padStart(2, '0')}Z`), Buffer.from([0xff, 0xd9])]);
}

/** Tạo snapshot giải ngân trước khi mô phỏng thao tác xóa bản ghi khỏi kho dữ liệu ngoài chuỗi. */
function createDisbursementRecord(sampleIndex: number): Buffer {
  return Buffer.from(JSON.stringify({ requestId: `request-${sampleIndex}`, status: 'APPROVED', amountRaw: '750000' }));
}

benchmarkDescribe('tamper-detection matrix benchmark', () => {
  beforeAll(() => {
    genuineSigner = Wallet.createRandom();
    forgedSigner = Wallet.createRandom();
  });

  afterAll(() => {
    console.info(`DCP_TAMPER_DETECTION_BENCHMARK=${JSON.stringify({
      totalSampleCount: benchmarkMetrics.reduce((sum, metric) => sum + metric.sampleCount, 0),
      environment: { node: process.version, platform: process.platform },
      metrics: benchmarkMetrics
    })}`);
  });

  it('phát hiện 500 lần sửa đổi số tiền từ snapshot SHA-256', () => {
    const metrics = measureHashTampering({
      scenario: 'Sửa đổi số tiền',
      sampleCount: MONEY_TAMPER_SAMPLE_COUNT,
      createOriginal: createMoneyRecord,
      createTampered: original => Buffer.from(original.toString().replace('500000', '500001'))
    });
    benchmarkMetrics.push(metrics);
    expect(metrics).toMatchObject({ detectedCount: MONEY_TAMPER_SAMPLE_COUNT, truePositiveRatePercent: 100 });
  });

  it('phát hiện 500 lần sửa thông tin thụ hưởng từ snapshot SHA-256', () => {
    const metrics = measureHashTampering({
      scenario: 'Sửa thông tin thụ hưởng',
      sampleCount: BENEFICIARY_TAMPER_SAMPLE_COUNT,
      createOriginal: createBeneficiaryRecord,
      createTampered: original => Buffer.from(original.toString().replace('0123456789', '9876543210'))
    });
    benchmarkMetrics.push(metrics);
    expect(metrics).toMatchObject({ detectedCount: BENEFICIARY_TAMPER_SAMPLE_COUNT, truePositiveRatePercent: 100 });
  });

  it('phát hiện 200 chứng từ IPFS bị thay bytes bằng snapshot SHA-256', () => {
    const metrics = measureHashTampering({
      scenario: 'Đổi chứng từ IPFS',
      sampleCount: IPFS_TAMPER_SAMPLE_COUNT,
      createOriginal: createIpfsDocument,
      createTampered: mutateSingleByte
    });
    benchmarkMetrics.push(metrics);
    expect(metrics).toMatchObject({ detectedCount: IPFS_TAMPER_SAMPLE_COUNT, truePositiveRatePercent: 100 });
  });

  it('phát hiện 200 ảnh bị đổi EXIF bằng snapshot SHA-256', () => {
    const metrics = measureHashTampering({
      scenario: 'Thay ảnh minh chứng',
      sampleCount: EXIF_TAMPER_SAMPLE_COUNT,
      createOriginal: createEvidencePhoto,
      createTampered: original => Buffer.from(original.toString().replace('capturedAt=', 'capturedBy='))
    });
    benchmarkMetrics.push(metrics);
    expect(metrics).toMatchObject({ detectedCount: EXIF_TAMPER_SAMPLE_COUNT, truePositiveRatePercent: 100 });
  });

  it('phát hiện 100 bản ghi giải ngân bị xóa bằng snapshot SHA-256', () => {
    const metrics = measureHashTampering({
      scenario: 'Xóa giải ngân',
      sampleCount: DISBURSEMENT_DELETION_SAMPLE_COUNT,
      createOriginal: createDisbursementRecord,
      createTampered: () => Buffer.alloc(0)
    });
    benchmarkMetrics.push(metrics);
    expect(metrics).toMatchObject({ detectedCount: DISBURSEMENT_DELETION_SAMPLE_COUNT, truePositiveRatePercent: 100 });
  });

  it('phát hiện 1.000 chữ ký ECDSA do ví không được ủy quyền tạo', async () => {
    const metrics = await measureEcdsaForgeryDetection();
    benchmarkMetrics.push(metrics);
    expect(metrics).toMatchObject({ detectedCount: ECDSA_FORGERY_SAMPLE_COUNT, truePositiveRatePercent: 100 });
  }, 30_000);
});
