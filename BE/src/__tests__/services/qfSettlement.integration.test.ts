import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';

// Chỉ giả cache ngoài Mongo; ranking, allocator, model và transaction đều chạy thật.
vi.mock('../../config/redis', () => ({ getRedisClientIfReady: () => ({ get: async () => null, set: async () => 'OK' }) }));

import { settleQfRound } from '../../services/qfMatching.service';
import { getProjectTrustAdjustedQfScores } from '../../services/qf-ranking.service';
import { createQfRound, findQfRoundById } from '../../models/qfRoundModel';
import { createQfAdvance } from '../../models/qfAdvanceModel';
import * as capacityModel from '../../models/qfAdvanceCapacityModel';
import { findQfSnapshotsByRoundId } from '../../models/qfSnapshotModel';
import { upsertDonationByTransactionHash } from '../../models/donationModel';

const modelNames = ['QfRound', 'QfSnapshot', 'QfAdvance', 'QfAdvanceCapacity', 'Donation', 'DonorTrustScore'];
const startAt = new Date('2026-01-01T00:00:00Z');
const endAt = new Date('2026-02-01T00:00:00Z');
let replica: MongoMemoryReplSet;

/** Ghi donation thật trong cửa sổ Round để engine QF đọc toàn bộ qua model hiện hành. */
async function seedDonations(): Promise<void> {
  const timestamp = new Date('2026-01-15T00:00:00Z');
  for (let index = 1; index <= 2; index++) {
    await upsertDonationByTransactionHash({
      transactionHash: `0x${index.toString(16).padStart(64, '0')}`, projectId: 'project',
      donorAddress: `0x${index.toString(16).padStart(40, '0')}`, amount: 100, timestamp,
      isAnonymous: false, blockNumber: index, donationStatus: 'INDEXED', onChainConfirmedAt: timestamp,
      indexedAt: timestamp, correlationId: `donation-${index}`, createdAt: timestamp, updatedAt: timestamp
    });
  }
}

/** Dựng khoản ứng đã được vận hành ghi sổ và reservation tương ứng, không tạo donation từ khoản vay. */
async function seedAdvance(advanceId: string, amount: number, disbursedAt: Date, projectId = 'project', roundId = 'round'): Promise<void> {
  await createQfAdvance({ advanceId, projectId, roundId, beneficiaryLegalEntityId: 'owner', amount, disbursedAt,
    collateral: { guarantorLegalEntityId: 'guarantor', agreementNumber: 'guarantee', guaranteedAmount: amount,
      expiresAt: new Date('2027-01-01T00:00:00Z'), verifiedBy: 'regulator', verifiedAt: startAt, documentCid: 'bafy-guarantee' },
    settlementStatus: 'PENDING_SETTLEMENT', settledAmount: 0, settledAt: null });
  await mongoose.model('QfAdvanceCapacity').updateOne({ projectId }, { $inc: { reservedAmount: amount } }, { upsert: true });
}

describe('QF settlement: Round, snapshot và cấn trừ nguyên tử', () => {
  beforeAll(async () => {
    replica = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(replica.getUri());
    await Promise.all(modelNames.map(name => mongoose.model(name).init()));
  }, 60_000);
  afterAll(async () => { await mongoose.disconnect(); await replica?.stop(); });
  afterEach(() => vi.restoreAllMocks());
  beforeEach(async () => {
    await Promise.all(modelNames.map(name => mongoose.model(name).deleteMany({})));
    await createQfRound({ roundId: 'round', name: 'Round', startAt, endAt, status: 'CLOSED', matchingPoolAmount: 1000 });
  });

  it('cấn trừ FIFO, ghi phần thiếu cho bảo lãnh, giữ khoản vòng khác và không tự tăng điểm QF', async () => {
    await seedDonations();
    const scoresBefore = await getProjectTrustAdjustedQfScores(['project'], 'round');
    // Cố ý insert khoản sau trước để kiểm sort theo thời điểm, không phụ thuộc thứ tự lưu.
    await seedAdvance('later', 60, new Date('2026-01-20T00:00:00Z'));
    await seedAdvance('earlier', 60, new Date('2026-01-10T00:00:00Z'));
    await seedAdvance('other-round', 20, startAt, 'project', 'other-round');
    const result = await settleQfRound('round');
    expect(result.round.status).toBe('SETTLED');
    expect(result.snapshots).toHaveLength(1);
    expect(result.snapshots[0]).toMatchObject({ projectId: 'project', totalDonation: 200, qfMatching: 100 });
    expect(await mongoose.model('QfAdvance').findOne({ advanceId: 'earlier' }).lean()).toMatchObject({ settledAmount: 60, settlementStatus: 'SETTLED', settledAt: expect.any(Date) });
    expect(await mongoose.model('QfAdvance').findOne({ advanceId: 'later' }).lean()).toMatchObject({ settledAmount: 40, settlementStatus: 'GUARANTOR_CLAIM_REQUIRED', settledAt: expect.any(Date) });
    expect(await mongoose.model('QfAdvance').findOne({ advanceId: 'other-round' }).lean()).toMatchObject({ settledAmount: 0, settlementStatus: 'PENDING_SETTLEMENT', settledAt: null });
    expect(await mongoose.model('QfAdvanceCapacity').findOne({ projectId: 'project' }).lean()).toMatchObject({ reservedAmount: 20 });
    expect(await getProjectTrustAdjustedQfScores(['project'], 'round')).toEqual(scoresBefore);
    expect(await mongoose.model('Donation').countDocuments()).toBe(2);
  });

  it('Round không có donation vẫn chốt khoản ứng thiếu toàn bộ sang bảo lãnh', async () => {
    await seedAdvance('unmatched', 60, startAt);
    const result = await settleQfRound('round');
    expect(result.snapshots).toEqual([]);
    expect(result.allocation.undistributedAmount).toBe(1000);
    expect((await findQfRoundById('round'))?.status).toBe('SETTLED');
    expect(await mongoose.model('QfAdvance').findOne({ advanceId: 'unmatched' }).lean()).toMatchObject({ settledAmount: 0, settlementStatus: 'GUARANTOR_CLAIM_REQUIRED' });
    expect(await mongoose.model('QfAdvanceCapacity').findOne({ projectId: 'project' }).lean()).toMatchObject({ reservedAmount: 0 });
  });

  it('hai lệnh chốt đồng thời chỉ một thắng; gọi lại không trừ lần hai hoặc sửa snapshot', async () => {
    await seedDonations();
    await seedAdvance('advance', 60, startAt);
    const results = await Promise.allSettled([settleQfRound('round'), settleQfRound('round')]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const before = await findQfSnapshotsByRoundId('round');
    expect(before).toHaveLength(1);
    await expect(settleQfRound('round')).rejects.toMatchObject({ errorCode: 'INVALID_STATUS_TRANSITION' });
    expect(await findQfSnapshotsByRoundId('round')).toEqual(before);
    expect(await mongoose.model('QfAdvance').findOne({ advanceId: 'advance' }).lean()).toMatchObject({ settledAmount: 60, settlementStatus: 'SETTLED' });
    expect(await mongoose.model('QfAdvanceCapacity').findOne({ projectId: 'project' }).lean()).toMatchObject({ reservedAmount: 0 });
  });

  it('lỗi sau cấn trừ rollback Round, snapshot, khoản ứng và capacity; retry sau đó thành công', async () => {
    await seedDonations();
    await seedAdvance('advance', 60, startAt);
    const release = capacityModel.releaseQfAdvanceCapacity;
    const fault = vi.spyOn(capacityModel, 'releaseQfAdvanceCapacity').mockImplementationOnce(async (...args) => {
      await release(...args);
      throw new Error('Simulated failure after capacity release');
    });
    await expect(settleQfRound('round')).rejects.toThrow('Simulated failure after capacity release');
    expect((await findQfRoundById('round'))?.status).toBe('CLOSED');
    expect(await findQfSnapshotsByRoundId('round')).toEqual([]);
    expect(await mongoose.model('QfAdvance').findOne({ advanceId: 'advance' }).lean()).toMatchObject({ settledAmount: 0, settlementStatus: 'PENDING_SETTLEMENT', settledAt: null });
    expect(await mongoose.model('QfAdvanceCapacity').findOne({ projectId: 'project' }).lean()).toMatchObject({ reservedAmount: 60 });
    fault.mockRestore();
    await expect(settleQfRound('round')).resolves.toMatchObject({ round: { status: 'SETTLED' } });
    expect(await findQfSnapshotsByRoundId('round')).toHaveLength(1);
    expect(await mongoose.model('QfAdvanceCapacity').findOne({ projectId: 'project' }).lean()).toMatchObject({ reservedAmount: 0 });
  });
});
