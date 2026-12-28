import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../models/authModel', () => ({ findUserById: vi.fn(async () => ({ id: 'member', role: 'executive_member', accountStatus: 'ACTIVE', isSybil: false })) }));
import { DisbursementMongoModel, updateDisbursementByRequestIdWithCondition } from '../../models/disbursementModel';
import { DisbursementCommitteeVoteMongoModel } from '../../models/disbursementCommitteeVoteModel';
import { DisbursementPriorityQueueStateModel, mutateDisbursementPriorityQueue, recomputeDisbursementPriorityQueue } from '../../models/disbursementPriorityQueueModel';
import { DisbursementQueueExceptionModel, DisbursementQueueExceptionQuotaModel, DisbursementQueueBypassModel } from '../../models/disbursementQueueExceptionModel';
import { openDisbursementPriorityVote, getPriorityExceptionMonth } from '../../services/disbursementQueueGate.service';
import { listPriorityCommitteeCases } from '../../services/disbursementQueueListing.service';
import { runMongoTransaction } from '../../utils/mongoTransaction';

let replica: MongoMemoryReplSet;
const models = [DisbursementMongoModel, DisbursementCommitteeVoteMongoModel, DisbursementPriorityQueueStateModel, DisbursementQueueExceptionModel, DisbursementQueueExceptionQuotaModel, DisbursementQueueBypassModel];

/** Dựng hàng đợi tách khỏi camera và chain để kiểm tra tính nguyên tử thực của MongoDB. */
async function seedQueue(): Promise<void> {
  const createdAt = new Date();
  await DisbursementMongoModel.collection.insertMany([100, 50, 20, 10].map((score, index) => ({
    requestId: `DS-${index + 1}`, projectId: `${index + 1}`, status: 'PENDING', createdAt, updatedAt: createdAt,
    priorityQfTrust: score, priorityMilestoneReadiness: 1, priorityVotingOpenedAt: null
  })));
  await DisbursementCommitteeVoteMongoModel.collection.insertMany([1, 2, 3, 4].map(index => ({
    committeeVoteId: `CASE-${index}`, requestId: `DS-${index}`, status: 'PENDING', deadlineAt: new Date(Date.now() + 60_000),
    committeeSnapshot: [{ userId: 'member', role: 'executive_member' }], votes: []
  })));
  await mutateDisbursementPriorityQueue(async () => undefined);
}

describe('priority queue transactions and exception gate', () => {
  beforeAll(async () => {
    replica = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(replica.getUri());
    await Promise.all(models.map(model => model.init()));
  }, 60_000);
  afterAll(async () => { await mongoose.disconnect(); await replica?.stop(); });
  beforeEach(async () => { await Promise.all(models.map(model => model.deleteMany({}))); await seedQueue(); });

  it('renormalizes remaining rows in the same transaction as the highest-QF departure', async () => {
    await runMongoTransaction(async session => {
      await updateDisbursementByRequestIdWithCondition('DS-1', { status: 'PENDING' }, { status: 'APPROVED' }, session);
      const inside = await DisbursementMongoModel.findOne({ requestId: 'DS-2' }).session(session ?? null).lean().exec();
      expect(inside?.priorityQfNormalized).toBe(1);
      expect(inside?.priorityRank).toBeCloseTo(0.8);
    }, true);
    expect((await DisbursementMongoModel.findOne({ requestId: 'DS-3' }).lean().exec())?.priorityQfNormalized).toBe(0.4);
  });

  it('rolls status and recalculated ranks back together', async () => {
    await expect(runMongoTransaction(async session => {
      await updateDisbursementByRequestIdWithCondition('DS-1', { status: 'PENDING' }, { status: 'APPROVED' }, session);
      throw new Error('abort');
    }, true)).rejects.toThrow('abort');
    expect((await DisbursementMongoModel.findOne({ requestId: 'DS-1' }).lean().exec())?.status).toBe('PENDING');
    expect((await DisbursementMongoModel.findOne({ requestId: 'DS-2' }).lean().exec())?.priorityQfNormalized).toBe(0.5);
  });

  it('tính lại mẫu số ngay khi hồ sơ QF cao hơn vào PENDING và rollback cùng nhau', async () => {
    await expect(mutateDisbursementPriorityQueue(async session => {
      await DisbursementMongoModel.collection.insertOne({ requestId: 'DS-5', projectId: '5', status: 'PENDING', createdAt: new Date(), priorityQfTrust: 200, priorityMilestoneReadiness: 1 }, { session });
      await recomputeDisbursementPriorityQueue(session);
      const inside = await DisbursementMongoModel.findOne({ requestId: 'DS-1' }).session(session ?? null).lean().exec();
      expect(inside?.priorityQfNormalized).toBe(0.5);
      throw new Error('rollback new request');
    })).rejects.toThrow('rollback new request');
    expect(await DisbursementMongoModel.countDocuments({ requestId: 'DS-5' })).toBe(0);
    expect((await DisbursementMongoModel.findOne({ requestId: 'DS-1' }).lean().exec())?.priorityQfNormalized).toBe(1);
    await mutateDisbursementPriorityQueue(async session => {
      await DisbursementMongoModel.collection.insertOne({ requestId: 'DS-5', projectId: '5', status: 'PENDING', createdAt: new Date(), priorityQfTrust: 200, priorityMilestoneReadiness: 1 }, { session });
    });
    const first = await DisbursementMongoModel.findOne({ requestId: 'DS-1' }).lean().exec();
    expect(first?.priorityQfNormalized).toBe(0.5);
    expect(first?.priorityRank).toBeCloseTo(0.575);
    expect(first?.priorityComputedAt).toBeInstanceOf(Date);
  });

  it('xử lý hàng đợi rỗng, một hồ sơ và toàn bộ điểm QF bằng không bằng Mongo thật', async () => {
    await DisbursementMongoModel.deleteMany({ requestId: { $ne: 'DS-4' } });
    await mutateDisbursementPriorityQueue(async () => undefined);
    expect((await DisbursementMongoModel.findOne().lean().exec())?.priorityQfNormalized).toBe(1);
    await mutateDisbursementPriorityQueue(async session => {
      await DisbursementMongoModel.updateMany({}, { $set: { priorityQfTrust: 0 } }, { session });
    });
    const zero = await DisbursementMongoModel.findOne().lean().exec();
    expect(zero?.priorityQfNormalized).toBe(0);
    expect(zero?.priorityMilestoneReadiness).toBe(1);
    expect(zero?.priorityAging).toBe(0);
    expect(zero?.priorityRank).toBe(0.35);
    await mutateDisbursementPriorityQueue(async session => { await DisbursementMongoModel.deleteMany({}, { session }); });
    expect(await DisbursementMongoModel.countDocuments()).toBe(0);
  });

  it('blocks bypass and atomically admits only two racing exceptions per month', async () => {
    await expect(openDisbursementPriorityVote('DS-2', 'member')).rejects.toMatchObject({ errorCode: 'PRIORITY_QUEUE_ORDER_REQUIRED' });
    const outcomes = await Promise.allSettled([2, 3, 4].map(index => openDisbursementPriorityVote(`DS-${index}`, 'member', 'Ưu tiên xử lý theo căn cứ thực tế đã được kiểm tra.')));
    expect(outcomes.filter(item => item.status === 'fulfilled')).toHaveLength(2);
    expect(outcomes.filter(item => item.status === 'rejected')).toHaveLength(1);
    const rejected = outcomes.find(item => item.status === 'rejected');
    if (rejected?.status === 'rejected') expect(rejected.reason.errorCode).toBe('PRIORITY_QUEUE_EXCEPTION_LIMIT');
    expect(await DisbursementQueueExceptionModel.countDocuments()).toBe(2);
    const exceptions = await DisbursementQueueExceptionModel.find().lean().exec();
    for (const exception of exceptions) {
      expect(await DisbursementQueueBypassModel.countDocuments({ exceptionId: exception.exceptionId })).toBe(exception.bypassedCount);
      await openDisbursementPriorityVote(exception.requestId, 'member');
    }
    expect((await DisbursementQueueExceptionQuotaModel.findById(getPriorityExceptionMonth(new Date())).lean().exec())?.used).toBe(2);
    await expect(DisbursementQueueExceptionModel.updateOne({}, { $set: { reason: 'rewrite' } })).rejects.toThrow('bất biến');
  });

  it('sorts before pagination and rejects a stale cursor after the queue changes', async () => {
    const first = await listPriorityCommitteeCases('member', null, 2);
    expect(first.items.map(item => item.disbursement.requestId)).toEqual(['DS-1', 'DS-2']);
    const second = await listPriorityCommitteeCases('member', first.nextCursor, 2);
    expect(second.items.map(item => item.disbursement.requestId)).toEqual(['DS-3', 'DS-4']);
    await openDisbursementPriorityVote('DS-1', 'member');
    await expect(listPriorityCommitteeCases('member', first.nextCursor, 2)).rejects.toMatchObject({ errorCode: 'CONFLICT' });
  });

  it('mở đầu hàng không dùng quota, người ngoài snapshot hoặc hồ sơ hết hạn không được mở ngoại lệ', async () => {
    await openDisbursementPriorityVote('DS-1', 'member');
    expect(await DisbursementQueueExceptionQuotaModel.countDocuments()).toBe(0);
    const reason = 'Căn cứ xử lý ngoại lệ đã được kiểm tra và công khai.';
    await expect(openDisbursementPriorityVote('DS-2', 'outsider', reason)).rejects.toMatchObject({ errorCode: 'NOT_COMMITTEE_MEMBER' });
    await DisbursementCommitteeVoteMongoModel.updateOne({ requestId: 'DS-2' }, { $set: { deadlineAt: new Date(Date.now() - 1000) } });
    await expect(openDisbursementPriorityVote('DS-2', 'member', reason)).rejects.toMatchObject({ errorCode: 'NOT_COMMITTEE_MEMBER' });
    expect(await DisbursementQueueExceptionModel.countDocuments()).toBe(0);
    expect((await DisbursementMongoModel.findOne({ requestId: 'DS-2' }).lean().exec())?.priorityVotingOpenedAt).toBeNull();
  });
});
