import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { claimExecutorExpiry, DisbursementMongoModel } from '../../models/disbursementModel';

const scope = { chainId: 80002, executorAddress: '0x2222222222222222222222222222222222222222' };
const now = new Date('2026-09-24T00:00:00Z');
let replica: MongoMemoryReplSet;

describe('Executor expiry claims', () => {
  beforeAll(async () => {
    replica = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(replica.getUri());
    await DisbursementMongoModel.init();
  }, 60000);
  afterAll(async () => { await mongoose.disconnect(); await replica?.stop(); });
  beforeEach(async () => { await DisbursementMongoModel.deleteMany({}); });

  it('hai worker chỉ một được nhận cùng hồ sơ, kể cả bản ghi cũ chưa có field expiry', async () => {
    await DisbursementMongoModel.collection.insertOne({ ...scope, requestId: 'expiry-1', status: 'EXPIRED' });
    const records = await Promise.all([claimExecutorExpiry(scope, now), claimExecutorExpiry(scope, now)]);
    expect(records.filter(Boolean)).toHaveLength(1);
    expect(await claimExecutorExpiry(scope, new Date(now.getTime() + 59999))).toBeNull();
    expect(await claimExecutorExpiry(scope, new Date(now.getTime() + 60000))).toMatchObject({ requestId: 'expiry-1' });
  });

  it('ca lỗi nhường lượt cho ca chưa kiểm tra; loại deployment khác và ca đã đồng bộ', async () => {
    await DisbursementMongoModel.collection.insertMany([
      { ...scope, requestId: 'old', status: 'EXPIRED' },
      { ...scope, requestId: 'next', status: 'EXPIRED' },
      { ...scope, requestId: 'confirmed', status: 'EXPIRED', expiryConfirmedAt: now },
      { ...scope, requestId: 'pending', status: 'PENDING' },
      { ...scope, requestId: 'other-chain', chainId: 1, status: 'EXPIRED' }
    ]);
    const first = await claimExecutorExpiry(scope, now);
    const second = await claimExecutorExpiry(scope, now);
    expect(new Set([first?.requestId, second?.requestId])).toEqual(new Set(['old', 'next']));
    expect(await claimExecutorExpiry(scope, now)).toBeNull();
  });
});
