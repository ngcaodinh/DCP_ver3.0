import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import type { CreateIndexesOptions } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { NormalizedBankStatementRunModel, NormalizedBankStatementPageModel } from '../../models/normalizedBankStatementModel';
import { assertNormalizedBankStatementIndexes } from '../../config/normalizedBankStatementIndexes';
import { ensureQfGovernanceIndexes } from '../../scripts/migrateQfGovernanceIndexes';
import { createNormalizedBankStatementRun, appendNormalizedBankStatementPage } from '../../services/normalizedBankStatementRun.service';

let mongo: MongoMemoryServer;
const models = [NormalizedBankStatementRunModel, NormalizedBankStatementPageModel];
const scope = { provider: 'fixture', statementId: 'statement', accountHash: `0x${'a'.repeat(64)}`,
  from: '2026-10-11T00:00:00.000Z', to: '2026-10-11T23:59:59.000Z', cutoff: new Date('2026-10-12T00:00:00.000Z') };
const specs: Array<{ model: typeof NormalizedBankStatementRunModel; key: Record<string, 1>; name: string; unique: boolean }> = [
  { model: NormalizedBankStatementRunModel, key: { runId: 1 }, name: 'runId_1', unique: true },
  { model: NormalizedBankStatementPageModel, key: { runId: 1, ordinal: 1 }, name: 'runId_1_ordinal_1', unique: true },
  { model: NormalizedBankStatementPageModel, key: { runId: 1, pageHash: 1 }, name: 'runId_1_pageHash_1', unique: true },
  { model: NormalizedBankStatementPageModel, key: { runId: 1, inputCursor: 1 }, name: 'runId_1_inputCursor_1', unique: true },
  { model: NormalizedBankStatementPageModel, key: { runId: 1, sourceReferences: 1 }, name: 'runId_1_sourceReferences_1', unique: false }
];
const variants = ['missing', 'wrong-unique', 'sparse', 'partial', 'hidden', 'collation'] as const;

describe('index sao kê normalized: migration thật và guard trước sử dụng', () => {
  beforeAll(async () => {
    mongo = await MongoMemoryServer.create(); await mongoose.connect(mongo.getUri(), { autoIndex: false });
    await ensureQfGovernanceIndexes();
  });
  beforeEach(async () => {
    vi.restoreAllMocks();
    // Chỉ làm sạch MongoMemoryServer riêng của suite; không chạy thao tác này trên database mục tiêu.
    for (const model of models) { await model.deleteMany({}); await model.collection.dropIndexes(); await model.createIndexes(); }
  });
  afterAll(async () => { vi.restoreAllMocks(); await mongoose.disconnect(); await mongo.stop(); });

  it('migration tạo đủ index khi autoIndex tắt; chạy lại giữ dữ liệu và index', async () => {
    const run = await createNormalizedBankStatementRun(scope);
    const before = await Promise.all(models.map(model => model.collection.indexes()));
    await ensureQfGovernanceIndexes(); await ensureQfGovernanceIndexes();
    await expect(assertNormalizedBankStatementIndexes()).resolves.toBeUndefined();
    expect(await NormalizedBankStatementRunModel.findOne({ runId: run.runId }).lean()).toMatchObject(run);
    expect(await Promise.all(models.map(model => model.collection.indexes()))).toEqual(before);
  });

  it.each(specs.flatMap(spec => variants.map(variant => ({ ...spec, variant }))))('$name từ chối $variant', async spec => {
    await spec.model.collection.dropIndex(spec.name);
    if (spec.variant !== 'missing') {
      const options: CreateIndexesOptions = { unique: spec.unique };
      if (spec.variant === 'wrong-unique') options.unique = !spec.unique;
      if (spec.variant === 'sparse') options.sparse = true;
      if (spec.variant === 'partial') options.partialFilterExpression = { runId: { $type: 'string' } };
      if (spec.variant === 'hidden') options.hidden = true;
      if (spec.variant === 'collation') options.collation = { locale: 'en', strength: 2 };
      await spec.model.collection.createIndex(spec.key, options);
    }
    await expect(assertNormalizedBankStatementIndexes()).rejects.toThrow('Index sao kê');
    await expect(createNormalizedBankStatementRun(scope)).rejects.toThrow('Index sao kê');
    expect(await NormalizedBankStatementRunModel.countDocuments()).toBe(0);
  });

  it.each(models.map((model, index) => ({ model, index })))('TTL hoặc unique thừa ở collection $index làm migration thất bại, không tự xóa', async ({ model }) => {
    await model.collection.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    await expect(ensureQfGovernanceIndexes()).rejects.toThrow('Index sao kê');
    expect((await model.collection.indexes()).some(index => index.expireAfterSeconds === 0)).toBe(true);
    await model.collection.dropIndex('expiresAt_1');
    await model.collection.createIndex({ statementId: 1 }, { unique: true });
    await expect(assertNormalizedBankStatementIndexes()).rejects.toThrow('Index sao kê');
  });

  it('append kiểm lại index sau khi tạo run; index bị gỡ không được bỏ qua vì cache', async () => {
    const run = await createNormalizedBankStatementRun(scope);
    await NormalizedBankStatementPageModel.collection.dropIndex('runId_1_inputCursor_1');
    await expect(appendNormalizedBankStatementPage(run.runId, null, {})).rejects.toThrow('Index sao kê');
    expect(await NormalizedBankStatementRunModel.findOne({ runId: run.runId }).lean()).toMatchObject({ pageCount: 0, exhausted: false });
    expect(await NormalizedBankStatementPageModel.countDocuments()).toBe(0);
  });

  it('duplicate hiện có chặn build unique; migration không xóa dữ liệu để tạo index', async () => {
    await NormalizedBankStatementPageModel.collection.dropIndex('runId_1_pageHash_1');
    await NormalizedBankStatementPageModel.collection.insertMany([
      { runId: 'duplicate', ordinal: 0, inputCursor: null, pageHash: 'same' },
      { runId: 'duplicate', ordinal: 1, inputCursor: 'next', pageHash: 'same' }
    ]);
    await expect(ensureQfGovernanceIndexes()).rejects.toMatchObject({ code: 11000 });
    expect(await NormalizedBankStatementPageModel.countDocuments()).toBe(2);
  });

  it('thiếu collection bị chặn; lỗi quyền đọc index được giữ nguyên', async () => {
    const read = vi.spyOn(NormalizedBankStatementPageModel.collection, 'indexes');
    read.mockRejectedValueOnce(Object.assign(new Error('missing namespace'), { code: 26 }));
    await expect(assertNormalizedBankStatementIndexes()).rejects.toThrow('Index sao kê');
    read.mockRejectedValueOnce(Object.assign(new Error('unauthorized'), { code: 13 }));
    await expect(assertNormalizedBankStatementIndexes()).rejects.toMatchObject({ code: 13 });
  });
});
