import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { createQfRound, findQfRoundById } from '../../models/qfRoundModel';
import { closeQfRound, openQfRound } from '../../services/qfMatching.service';

let replica: MongoMemoryReplSet;
const startAt = new Date('2026-01-01T00:00:00Z');
const endAt = new Date('2026-02-01T00:00:00Z');

/** Tạo Round nháp với cửa sổ cố định để kiểm thử tranh chấp và ranh giới thời gian. */
async function draft(roundId: string, start = startAt, end = endAt): Promise<void> {
  await createQfRound({ roundId, name: roundId, startAt: start, endAt: end, status: 'DRAFT', matchingPoolAmount: 1000 });
}

describe('QF round exclusive donation window', () => {
  beforeAll(async () => {
    replica = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(replica.getUri());
    await Promise.all(['QfRound', 'QfRoundOpeningLock'].map(name => mongoose.model(name).init()));
  }, 60_000);
  afterAll(async () => { await mongoose.disconnect(); await replica?.stop(); });
  beforeEach(async () => { await Promise.all(['QfRound', 'QfRoundOpeningLock'].map(name => mongoose.model(name).deleteMany({}))); });

  it('chỉ một transaction mở được hai cửa sổ trùng nhau', async () => {
    await Promise.all([draft('first'), draft('second')]);
    const outcomes = await Promise.allSettled([openQfRound('first'), openQfRound('second')]);
    expect(outcomes.filter(outcome => outcome.status === 'fulfilled')).toHaveLength(1);
    expect(await mongoose.model('QfRound').countDocuments({ status: 'OPEN' })).toBe(1);
    expect(await mongoose.model('QfRound').countDocuments({ status: 'DRAFT' })).toBe(1);
  });

  it('đóng vòng cũ không cho mở lại cửa sổ trùng donation', async () => {
    await draft('first');
    await openQfRound('first');
    await closeQfRound('first');
    await draft('second');
    await expect(openQfRound('second')).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect((await findQfRoundById('second'))?.status).toBe('DRAFT');
  });

  it('cho phép hai cửa sổ nối tiếp tại ranh giới endAt/startAt', async () => {
    await draft('first');
    await openQfRound('first');
    await draft('second', endAt, new Date('2026-03-01T00:00:00Z'));
    await expect(openQfRound('second')).resolves.toMatchObject({ status: 'OPEN' });
  });
});
