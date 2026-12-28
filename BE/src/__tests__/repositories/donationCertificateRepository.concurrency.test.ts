import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  records: new Map<string, Record<string, unknown>>(),
  findOne: vi.fn(),
  create: vi.fn()
}));

vi.mock('../../models/donationCertificateModel', () => ({
  DonationCertificateMongoModel: {
    findOne: mocks.findOne,
    create: mocks.create
  }
}));

import { upsertPendingDonationCertificate } from '../../repositories/donationCertificateRepository';

const SAMPLE_COUNT = 1_000;
const OBSERVED_AT = new Date('2026-09-14T00:00:00.000Z');

/** Tạo đầu vào candidate tối thiểu với transaction hash khác nhau cho mỗi mẫu. */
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
    chainId: 80_002,
    transactionHash: `0x${sampleIndex.toString(16).padStart(64, '0')}`,
    donorUserId: 'donor-1',
    expectedProjectId: 'project-1',
    expectedDonorAddress: '0x1111111111111111111111111111111111111111',
    expectedAmountRaw: '1000',
    expectedIsAnonymous: false,
    firstObservedAt: OBSERVED_AT,
    requestedFinalityMode: 'RPC_FINALIZED',
    allowConfirmationFallback: false
  };
}

/** Tạo khóa idempotency giống unique index `(chainId, transactionHash)` của MongoDB. */
function createRecordKey(chainId: number, transactionHash: string): string {
  return `${chainId}:${transactionHash.toLowerCase()}`;
}

describe('donationCertificateRepository concurrency contract', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.records.clear();
    mocks.findOne.mockImplementation((filter: { chainId: number; transactionHash: string }) => ({
      lean: <T>() => ({
        exec: async (): Promise<T | null> => (mocks.records.get(createRecordKey(filter.chainId, filter.transactionHash)) ?? null) as T | null
      })
    }));
    mocks.create.mockImplementation(async (document: Record<string, unknown>) => {
      // Nhường event loop để mọi request vượt qua lượt đọc đầu, mô phỏng race trước unique index.
      await Promise.resolve();
      const key = createRecordKey(document.chainId as number, document.transactionHash as string);
      if (mocks.records.has(key)) throw Object.assign(new Error('duplicate key'), { code: 11_000 });
      const record = { ...document };
      mocks.records.set(key, record);
      return { toObject: (): Record<string, unknown> => record };
    });
  });

  it('tạo 1.000 mã certificate phân biệt cho 1.000 giao dịch khác nhau, không suy ra mã tuần tự', async () => {
    const results = await Promise.all(
      Array.from({ length: SAMPLE_COUNT }, (_, sampleIndex) => upsertPendingDonationCertificate(createCandidateInput(sampleIndex + 1)))
    );
    const certificateIds = results.map(result => result.record.certificateId);

    expect(mocks.records).toHaveLength(SAMPLE_COUNT);
    expect(new Set(certificateIds)).toHaveLength(SAMPLE_COUNT);
    expect(certificateIds.every(certificateId => /^DCP-2026-[A-F0-9]{32}$/.test(certificateId))).toBe(true);
    expect(results.every(result => result.created)).toBe(true);
  });

  it('giữ một candidate duy nhất khi 1.000 request đồng thời cùng tham chiếu một giao dịch on-chain', async () => {
    const input = createCandidateInput(1);
    const results = await Promise.all(
      Array.from({ length: SAMPLE_COUNT }, () => upsertPendingDonationCertificate(input))
    );
    const certificateIds = new Set(results.map(result => result.record.certificateId));

    expect(mocks.records).toHaveLength(1);
    expect(certificateIds).toHaveLength(1);
    expect(results.filter(result => result.created)).toHaveLength(1);
  });
});
