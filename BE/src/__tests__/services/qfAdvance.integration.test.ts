import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';

vi.mock('../../models/projectModel', () => ({ findProjectByProjectId: vi.fn(async () => ({ projectId: 'project', organizationId: 'owner', status: 'ACTIVE' })) }));
vi.mock('../../models/organizationKycModel', () => ({ findLatestSubmissionByOrganizationId: vi.fn(async () => ({ status: 'APPROVED' })) }));

import { createQfAdvanceRequest } from '../../services/qfAdvance.service';
import { createQfRound, findQfRoundById, transitionQfRoundStatus } from '../../models/qfRoundModel';
import { createQfSnapshots } from '../../models/qfSnapshotModel';
import { createQfAdvance, sumPendingQfAdvancesByProjectId } from '../../models/qfAdvanceModel';
import { reserveQfAdvanceCapacity } from '../../models/qfAdvanceCapacityModel';
import * as capacityModel from '../../models/qfAdvanceCapacityModel';
import { runMongoTransaction } from '../../utils/mongoTransaction';

let replica: MongoMemoryReplSet;

/** Dựng khoản ứng đủ điều kiện, nhỏ hơn trần lịch sử 100 đồng. */
function payload(amount = 60) {
  return { projectId: 'project', roundId: 'current', beneficiaryLegalEntityId: 'owner', amount,
    collateral: { guarantorLegalEntityId: 'guarantor', agreementNumber: 'guarantee', guaranteedAmount: 100,
      expiresAt: new Date(Date.now() + 86_400_000), verifiedBy: 'regulator', verifiedAt: new Date(), documentCid: 'bafy-guarantee' } };
}

describe('QF advance atomic accounting', () => {
  beforeAll(async () => {
    replica = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(replica.getUri());
    await Promise.all(['QfRound', 'QfSnapshot', 'QfAdvance', 'QfAdvanceCapacity'].map(name => mongoose.model(name).init()));
  }, 60_000);
  afterAll(async () => { await mongoose.disconnect(); await replica?.stop(); });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
  beforeEach(async () => {
    await Promise.all(['QfRound', 'QfSnapshot', 'QfAdvance', 'QfAdvanceCapacity'].map(name => mongoose.model(name).deleteMany({})));
    const startAt = new Date(Date.now() - 60_000);
    await createQfRound({ roundId: 'current', name: 'Current', startAt, endAt: new Date(Date.now() + 60_000), status: 'OPEN', matchingPoolAmount: 1000 });
    const previousAt = new Date(startAt.getTime() - 60_000);
    await createQfSnapshots([{ snapshotId: 'previous:project', roundId: 'previous', projectId: 'project', totalDonation: 1000, qfMatching: 200,
      qfTotalScore: 10, capExcludedAmount: 0, calculatedAt: previousAt, createdAt: previousAt }]);
  });

  it('chỉ một trong hai khoản ứng đồng thời được chiếm trần 50%', async () => {
    const results = await Promise.allSettled([createQfAdvanceRequest(payload()), createQfAdvanceRequest(payload())]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(await sumPendingQfAdvancesByProjectId('project')).toBe(60);
    expect(await mongoose.model('QfAdvanceCapacity').findOne({ projectId: 'project' }).lean()).toMatchObject({ reservedAmount: 60 });
  });

  it.each(['collateral', 'round'])('rollback revision và capacity nếu %s hết hạn sau reservation thật', async boundary => {
    const record = payload();
    const round = await findQfRoundById('current');
    record.collateral.expiresAt = new Date(Date.now() + 10_000);
    const expiredAt = boundary === 'collateral' ? record.collateral.expiresAt : round!.endAt;
    if (boundary === 'round') record.collateral.expiresAt = new Date(round!.endAt.getTime() + 60_000);
    const reserve = capacityModel.reserveQfAdvanceCapacity;
    // Chỉ giả thời gian sau khi model thật đã ghi trong transaction; không giả hành vi rollback Mongo.
    vi.useFakeTimers({ toFake: ['Date'] });
    const reservation = vi.spyOn(capacityModel, 'reserveQfAdvanceCapacity').mockImplementationOnce(async (...args) => {
      const reserved = await reserve(...args);
      expect(reserved).toBe(true);
      vi.setSystemTime(expiredAt);
      return reserved;
    });
    await expect(createQfAdvanceRequest(record)).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(reservation).toHaveBeenCalledTimes(1);
    expect(await mongoose.model('QfAdvance').countDocuments()).toBe(0);
    expect(await mongoose.model('QfAdvanceCapacity').countDocuments()).toBe(0);
    expect((await findQfRoundById('current'))?.advanceRevision).toBe(0);
  });

  it('retry transaction không dùng mốc cũ để nhận bảo lãnh vừa hết hạn', async () => {
    const record = payload();
    record.collateral.expiresAt = new Date(Date.now() + 10_000);
    const reserve = capacityModel.reserveQfAdvanceCapacity;
    vi.useFakeTimers({ toFake: ['Date'] });
    const reservation = vi.spyOn(capacityModel, 'reserveQfAdvanceCapacity').mockImplementationOnce(async (...args) => {
      expect(await reserve(...args)).toBe(true);
      vi.setSystemTime(record.collateral.expiresAt);
      // Driver thật phải abort và chạy lại callback khi gặp lỗi transaction tạm thời.
      const error = new mongoose.mongo.MongoServerError({ message: 'Simulated write conflict', code: 112 });
      error.addErrorLabel('TransientTransactionError');
      throw error;
    });
    await expect(createQfAdvanceRequest(record)).rejects.toMatchObject({ errorCode: 'CONFLICT', message: 'Bảo lãnh pháp nhân đã hết hiệu lực.' });
    expect(reservation).toHaveBeenCalledTimes(1);
    expect(await mongoose.model('QfAdvance').countDocuments()).toBe(0);
    expect(await mongoose.model('QfAdvanceCapacity').countDocuments()).toBe(0);
    expect((await findQfRoundById('current'))?.advanceRevision).toBe(0);
  });

  it('rollback cả revision Round và capacity khi document khoản ứng không hợp lệ', async () => {
    const invalid = payload();
    invalid.collateral.documentCid = '';
    await expect(createQfAdvanceRequest(invalid)).rejects.toThrow();
    expect(await sumPendingQfAdvancesByProjectId('project')).toBe(0);
    expect(await mongoose.model('QfAdvanceCapacity').countDocuments()).toBe(0);
    expect((await findQfRoundById('current'))?.advanceRevision).toBe(0);
  });

  it('không nhận khoản ứng sau khi đóng Round và không giữ capacity', async () => {
    await transitionQfRoundStatus('current', 'OPEN', 'CLOSED');
    await expect(createQfAdvanceRequest(payload())).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(await mongoose.model('QfAdvanceCapacity').countDocuments()).toBe(0);
  });

  it('rollback reservation trên sổ đã tồn tại nếu transaction bị hủy sau insert', async () => {
    await createQfAdvanceRequest(payload(40));
    await expect(runMongoTransaction(async session => {
      expect(await reserveQfAdvanceCapacity('project', 30, 100, 40, session)).toBe(true);
      await createQfAdvance({ ...payload(30), advanceId: 'rollback', disbursedAt: new Date(), settlementStatus: 'PENDING_SETTLEMENT', settledAmount: 0, settledAt: null }, session);
      throw new Error('Simulated transaction failure');
    }, true)).rejects.toThrow('Simulated transaction failure');
    expect(await sumPendingQfAdvancesByProjectId('project')).toBe(40);
    expect(await mongoose.model('QfAdvanceCapacity').findOne({ projectId: 'project' }).lean()).toMatchObject({ reservedAmount: 40 });
  });
});
