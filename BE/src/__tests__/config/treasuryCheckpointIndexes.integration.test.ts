import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import type { CreateIndexesOptions } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { TreasuryIncomingCheckpointModel, TreasuryIncomingCheckpointPageModel,
  TreasuryPayoutCheckpointPageModel, TreasuryPayoutSeenSourceModel } from '../../models/treasuryReconciliationCheckpointModel';
import { assertTreasuryCheckpointIndexes } from '../../config/treasuryCheckpointIndexes';
import { verifyRequiredTreasuryPaymentIndexes } from '../../config/treasuryPaymentIndexes';
import { ensureQfGovernanceIndexes } from '../../scripts/migrateQfGovernanceIndexes';

let mongo: MongoMemoryServer;
const checkpointModels = [TreasuryIncomingCheckpointModel, TreasuryIncomingCheckpointPageModel, TreasuryPayoutCheckpointPageModel, TreasuryPayoutSeenSourceModel];
const payoutSpecs: Array<{ name: string; model: typeof TreasuryPayoutSeenSourceModel;
  key: Record<string, 1>; index: string; row: Record<string, string | number> }> = [
  { name: 'payout_page', model: TreasuryPayoutCheckpointPageModel, key: { runId: 1, ordinal: 1 }, index: 'runId_1_ordinal_1', row: { runId: 'duplicate', ordinal: 0 } },
  { name: 'provider', model: TreasuryPayoutSeenSourceModel, key: { runId: 1, providerKey: 1 }, index: 'runId_1_providerKey_1', row: { runId: 'duplicate', providerKey: 'provider' } },
  { name: 'source', model: TreasuryPayoutSeenSourceModel, key: { runId: 1, sourceKey: 1 }, index: 'runId_1_sourceKey_1', row: { runId: 'duplicate', sourceKey: 'source' } }
];
const unsafeOptions: Array<[string, CreateIndexesOptions | null]> = [
  ['missing', null], ['non_unique', {}], ['sparse', { unique: true, sparse: true }],
  ['partial', { unique: true, partialFilterExpression: { runId: { $type: 'string' } } }],
  ['hidden', { unique: true, hidden: true }], ['collation', { unique: true, collation: { locale: 'en', strength: 2 } }]
];

describe('G4 migration và startup bảo vệ checkpoint nguồn vào và tiền ra', () => {
  beforeAll(async () => {
    mongo = await MongoMemoryServer.create(); await mongoose.connect(mongo.getUri(), { autoIndex: false });
    // Chạy migration thật trên database test, không dựa autoIndex để che thiếu model trong manifest.
    await ensureQfGovernanceIndexes();
  });
  afterAll(async () => { vi.unstubAllEnvs(); await mongoose.disconnect(); await mongo.stop(); });
  beforeEach(async () => {
    vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('ENABLE_TREASURY_RECONCILIATION_WORKER', 'true');
    for (const model of checkpointModels) {
      await model.deleteMany({});
      // Chỉ reset index trong MongoMemoryServer riêng của suite để mỗi ca bắt đầu từ schema đúng.
      try { await model.collection.dropIndexes(); }
      catch (error) { if ((error as { code?: number }).code !== 26) throw error; }
      await model.createIndexes();
    }
  });

  it('migration thêm đủ index, chạy lại không đổi dữ liệu checkpoint/trang hoặc index hợp lệ', async () => {
    const run = { runId: 'run-1', scopeKey: 'scope-1', active: true, revision: 1, daoCapitalVnd: '500000' };
    const page = { runId: 'run-1', ordinal: 0, result: { daoCapitalVnd: '500000' } };
    await TreasuryIncomingCheckpointModel.collection.insertOne(run);
    await TreasuryIncomingCheckpointPageModel.collection.insertOne(page);
    const payoutPage = { runId: 'run-1', ordinal: 0, result: { unfinalizedPayoutsVnd: '60000' } };
    const seen = { runId: 'run-1', ordinal: 0, sourceKey: 'source', providerKey: 'provider', unfinalizedAmountVnd: '60000' };
    await TreasuryPayoutCheckpointPageModel.collection.insertOne(payoutPage);
    await TreasuryPayoutSeenSourceModel.collection.insertOne(seen);
    const before = await Promise.all(checkpointModels.map(model => model.collection.indexes()));
    await ensureQfGovernanceIndexes(); await ensureQfGovernanceIndexes();
    await expect(verifyRequiredTreasuryPaymentIndexes()).resolves.toBeUndefined();
    expect(await TreasuryIncomingCheckpointModel.collection.findOne({ runId: 'run-1' })).toMatchObject(run);
    expect(await TreasuryIncomingCheckpointPageModel.collection.findOne({ runId: 'run-1' })).toMatchObject(page);
    expect(await TreasuryPayoutCheckpointPageModel.collection.findOne({ runId: 'run-1' })).toMatchObject(payoutPage);
    expect(await TreasuryPayoutSeenSourceModel.collection.findOne({ runId: 'run-1' })).toMatchObject(seen);
    expect(await Promise.all(checkpointModels.map(model => model.collection.indexes()))).toEqual(before);
  });

  it.each(unsafeOptions)('runId %s bị chặn dù có index scope đang mở', async (_name, options) => {
    await TreasuryIncomingCheckpointModel.collection.dropIndex('runId_1');
    if (options) await TreasuryIncomingCheckpointModel.collection.createIndex({ runId: 1 }, { ...options, name: 'unsafe' });
    await expect(verifyRequiredTreasuryPaymentIndexes()).rejects.toThrow('Index checkpoint');
  });

  it.each(unsafeOptions)('page runId/ordinal %s bị chặn', async (_name, options) => {
    await TreasuryIncomingCheckpointPageModel.collection.dropIndex('runId_1_ordinal_1');
    if (options) await TreasuryIncomingCheckpointPageModel.collection.createIndex({ runId: 1, ordinal: 1 }, { ...options, name: 'unsafe' });
    await expect(verifyRequiredTreasuryPaymentIndexes()).rejects.toThrow('Index checkpoint');
  });

  for (const specification of payoutSpecs) {
    it.each(unsafeOptions)(`${specification.name} %s bị chặn trước bật worker`, async (_name, options) => {
      await specification.model.collection.dropIndex(specification.index);
      if (options) await specification.model.collection.createIndex(specification.key, { ...options, name: 'unsafe' });
      await expect(verifyRequiredTreasuryPaymentIndexes()).rejects.toThrow('Index checkpoint');
    });
  }

  it.each([
    ['missing', null], ['non_unique', { partialFilterExpression: { active: true } }],
    ['full_unique', { unique: true }], ['wrong_active', { unique: true, partialFilterExpression: { active: false } }],
    ['narrow_phase', { unique: true, partialFilterExpression: { active: true, phase: 'INCOMING' } }]
  ] as Array<[string, CreateIndexesOptions | null]>)('scopeKey %s không thay được unique active=true', async (_name, options) => {
    await TreasuryIncomingCheckpointModel.collection.dropIndex('scopeKey_1');
    if (options) await TreasuryIncomingCheckpointModel.collection.createIndex({ scopeKey: 1 }, { ...options, name: 'unsafe' });
    await expect(assertTreasuryCheckpointIndexes()).rejects.toThrow('Index checkpoint');
  });

  it.each([0, 1, 2, 3])('TTL trên collection %i bị migration và startup từ chối, không tự gỡ index', async modelIndex => {
    const model = checkpointModels[modelIndex];
    await model.collection.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 3600, name: 'unsafe_ttl' });
    await expect(verifyRequiredTreasuryPaymentIndexes()).rejects.toThrow('Index checkpoint');
    await expect(ensureQfGovernanceIndexes()).rejects.toThrow('Index checkpoint');
    expect((await model.collection.indexes()).some(index => index.name === 'unsafe_ttl')).toBe(true);
  });

  it('full unique scopeKey thừa vẫn bị từ chối khi index partial đúng cũng tồn tại', async () => {
    await TreasuryIncomingCheckpointModel.collection.createIndex({ scopeKey: 1 }, { unique: true, name: 'unsafe_full_scope' });
    await expect(assertTreasuryCheckpointIndexes()).rejects.toThrow('Index checkpoint');
    await expect(ensureQfGovernanceIndexes()).rejects.toThrow('Index checkpoint');
    expect((await TreasuryIncomingCheckpointModel.collection.indexes()).some(index => index.name === 'unsafe_full_scope')).toBe(true);
  });

  it('index partial quá hẹp cho hai run đang mở cùng scope; guard phát hiện đúng nguy cơ', async () => {
    await TreasuryIncomingCheckpointModel.collection.dropIndex('scopeKey_1');
    await TreasuryIncomingCheckpointModel.collection.createIndex({ scopeKey: 1 }, {
      unique: true, partialFilterExpression: { active: true, phase: 'INCOMING' }, name: 'unsafe_scope'
    });
    await TreasuryIncomingCheckpointModel.collection.insertMany([
      { runId: 'a', scopeKey: 'same', active: true, phase: 'INCOMING_COMPLETE' },
      { runId: 'b', scopeKey: 'same', active: true, phase: 'INCOMING_COMPLETE' }
    ]);
    expect(await TreasuryIncomingCheckpointModel.countDocuments({ scopeKey: 'same' })).toBe(2);
    await expect(assertTreasuryCheckpointIndexes()).rejects.toThrow('Index checkpoint');
  });

  it('index đúng cho phép nhiều run đã đóng nhưng chặn hai run đang mở và ordinal trùng', async () => {
    await TreasuryIncomingCheckpointModel.collection.insertMany([
      { runId: 'closed-1', scopeKey: 'same', active: false }, { runId: 'closed-2', scopeKey: 'same', active: false },
      { runId: 'open-1', scopeKey: 'same', active: true }
    ]);
    await expect(TreasuryIncomingCheckpointModel.collection.insertOne({ runId: 'open-2', scopeKey: 'same', active: true })).rejects.toMatchObject({ code: 11000 });
    await TreasuryIncomingCheckpointPageModel.collection.insertOne({ runId: 'open-1', ordinal: 0 });
    await expect(TreasuryIncomingCheckpointPageModel.collection.insertOne({ runId: 'open-1', ordinal: 0 })).rejects.toMatchObject({ code: 11000 });
    await expect(assertTreasuryCheckpointIndexes()).resolves.toBeUndefined();
  });

  it.each(['run', 'page'])('migration gặp dữ liệu %s trùng dừng, không chọn bản thắng hoặc xóa dữ liệu', async kind => {
    const model = kind === 'run' ? TreasuryIncomingCheckpointModel : TreasuryIncomingCheckpointPageModel;
    await model.collection.dropIndex(kind === 'run' ? 'runId_1' : 'runId_1_ordinal_1');
    const rows = kind === 'run'
      ? [{ runId: 'duplicate', scopeKey: 'a', active: true }, { runId: 'duplicate', scopeKey: 'b', active: true }]
      : [{ runId: 'duplicate', ordinal: 0 }, { runId: 'duplicate', ordinal: 0 }];
    await model.collection.insertMany(rows);
    await expect(ensureQfGovernanceIndexes()).rejects.toMatchObject({ code: 11000 });
    expect(await model.countDocuments({ runId: 'duplicate' })).toBe(2);
  });

  it.each(payoutSpecs)('migration giữ nguyên dữ liệu trùng $name, không chọn bản thắng', async specification => {
    await specification.model.collection.dropIndex(specification.index);
    await specification.model.collection.insertMany([
      { sourceKey: 'source-a', providerKey: 'provider-a', ...specification.row },
      { sourceKey: 'source-b', providerKey: 'provider-b', ...specification.row }
    ]);
    await expect(ensureQfGovernanceIndexes()).rejects.toMatchObject({ code: 11000 });
    expect(await specification.model.countDocuments({ runId: 'duplicate' })).toBe(2);
  });

  it('unique provider toàn cục thừa bị chặn vì ngăn kiểm cùng giao dịch ở run sau', async () => {
    await TreasuryPayoutSeenSourceModel.collection.createIndex({ providerKey: 1 }, { unique: true, name: 'unsafe_global_provider' });
    await expect(verifyRequiredTreasuryPaymentIndexes()).rejects.toThrow('Index checkpoint');
    await expect(ensureQfGovernanceIndexes()).rejects.toThrow('Index checkpoint');
    expect((await TreasuryPayoutSeenSourceModel.collection.indexes()).some(index => index.name === 'unsafe_global_provider')).toBe(true);
  });

  it('index tiền ra giới hạn theo run và chống trùng độc lập ở provider, source và trang', async () => {
    await TreasuryPayoutSeenSourceModel.collection.insertMany([
      { runId: 'a', providerKey: 'bank-1', sourceKey: 'source-1' }, { runId: 'b', providerKey: 'bank-1', sourceKey: 'source-1' }
    ]);
    await expect(TreasuryPayoutSeenSourceModel.collection.insertOne({ runId: 'a', providerKey: 'bank-1', sourceKey: 'source-2' })).rejects.toMatchObject({ code: 11000 });
    await expect(TreasuryPayoutSeenSourceModel.collection.insertOne({ runId: 'a', providerKey: 'bank-2', sourceKey: 'source-1' })).rejects.toMatchObject({ code: 11000 });
    await TreasuryPayoutCheckpointPageModel.collection.insertMany([{ runId: 'a', ordinal: 0 }, { runId: 'b', ordinal: 0 }]);
    await expect(TreasuryPayoutCheckpointPageModel.collection.insertOne({ runId: 'a', ordinal: 0 })).rejects.toMatchObject({ code: 11000 });
    await expect(assertTreasuryCheckpointIndexes()).resolves.toBeUndefined();
  });

  it.each([0, 1, 2, 3])('collection %i chưa tồn tại chặn startup nhưng migration tạo lại được khi rỗng', async modelIndex => {
    await checkpointModels[modelIndex].collection.drop();
    await expect(verifyRequiredTreasuryPaymentIndexes()).rejects.toThrow('Index checkpoint');
    await ensureQfGovernanceIndexes();
    await expect(verifyRequiredTreasuryPaymentIndexes()).resolves.toBeUndefined();
  });

  it('tắt worker không yêu cầu checkpoint; bật ở development vẫn phải có index đúng', async () => {
    await TreasuryIncomingCheckpointPageModel.collection.dropIndex('runId_1_ordinal_1');
    vi.stubEnv('ENABLE_TREASURY_RECONCILIATION_WORKER', 'false');
    await expect(verifyRequiredTreasuryPaymentIndexes()).resolves.toBeUndefined();
    vi.stubEnv('ENABLE_TREASURY_RECONCILIATION_WORKER', 'true'); vi.stubEnv('NODE_ENV', 'development');
    await expect(verifyRequiredTreasuryPaymentIndexes()).rejects.toThrow('Index checkpoint');
  });

  it('lỗi quyền đọc index không bị coi là collection rỗng hoặc được phép chạy', async () => {
    vi.spyOn(TreasuryIncomingCheckpointModel.collection, 'indexes').mockRejectedValueOnce(Object.assign(new Error('Unauthorized'), { code: 13 }));
    await expect(assertTreasuryCheckpointIndexes()).rejects.toMatchObject({ code: 13 });
  });
});
