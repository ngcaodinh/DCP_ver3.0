import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { id } from 'ethers';
import { NormalizedBankStatementPageModel, NormalizedBankStatementRunModel } from '../../models/normalizedBankStatementModel';
import { appendNormalizedBankStatementPage, createNormalizedBankStatementRun } from '../../services/normalizedBankStatementRun.service';
import type { NormalizedBankStatementPage } from '../../utils/normalizedBankStatement';

let mongo: MongoMemoryReplSet;
const scope = { provider: 'fixture', statementId: 'statement-1', accountHash: id('account'),
  from: '2026-10-11T00:00:00.000Z', to: '2026-10-11T23:59:59.000Z', cutoff: new Date('2026-10-12T00:00:00.000Z') };

/** Trang fixture không có chứng từ ngân hàng thật; hash/chữ ký chỉ kiểm persistence. */
function page(index: number, nextCursor: string | null = null): NormalizedBankStatementPage {
  return { provider: scope.provider, statementId: scope.statementId, accountHash: scope.accountHash,
    from: scope.from, to: scope.to, observedAt: scope.to, lines: [{ sourceReference: `line-${index}`, accountHash: scope.accountHash,
      direction: 'DEBIT', amountVnd: '9007199254740993', bookedAt: scope.from, balanceAfterVnd: null,
      providerTransferId: null, rawEvidenceHash: id(`raw-${index}`) }], nextCursor, pageHash: id(`page-${index}`), signature: 'fixture-only' };
}

describe('normalized statement persistence: không xác minh tiền thật', () => {
  beforeAll(async () => {
    mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } }); await mongoose.connect(mongo.getUri());
    await Promise.all([NormalizedBankStatementRunModel.init(), NormalizedBankStatementPageModel.init()]);
  });
  beforeEach(async () => {
    vi.restoreAllMocks();
    await Promise.all([NormalizedBankStatementRunModel.deleteMany({}), NormalizedBankStatementPageModel.deleteMany({})]);
  });
  afterAll(async () => { await mongoose.disconnect(); await mongo.stop(); });

  it('giữ tiền chuỗi và payload gốc qua reconnect; retry trang đầu/cuối không tăng số trang', async () => {
    const run = await createNormalizedBankStatementRun(scope);
    expect(await appendNormalizedBankStatementPage(run.runId, null, page(1, 'next'))).toEqual({ ordinal: 0, nextCursor: 'next', exhausted: false, idempotent: false });
    await mongoose.disconnect(); await mongoose.connect(mongo.getUri());
    expect(await appendNormalizedBankStatementPage(run.runId, 'next', page(2))).toEqual({ ordinal: 1, nextCursor: null, exhausted: true, idempotent: false });
    expect(await appendNormalizedBankStatementPage(run.runId, null, page(1, 'next'))).toMatchObject({ ordinal: 0, idempotent: true, exhausted: false });
    expect(await appendNormalizedBankStatementPage(run.runId, 'next', page(2))).toMatchObject({ ordinal: 1, idempotent: true });
    const stored = await NormalizedBankStatementPageModel.findOne({ runId: run.runId, ordinal: 0 }).select('+page').lean();
    expect(stored?.page).toEqual(page(1, 'next'));
    expect(await NormalizedBankStatementPageModel.findOne({ runId: run.runId }).lean()).not.toHaveProperty('page');
    expect(await NormalizedBankStatementRunModel.findOne({ runId: run.runId }).lean()).toMatchObject({ pageCount: 2, exhausted: true });
  });
  it.each(['amount', 'signature', 'cursor', 'hash-case'])('từ chối retry thay đổi %s, giữ nguyên trang gốc', async change => {
    const run = await createNormalizedBankStatementRun(scope); const first = page(1);
    await appendNormalizedBankStatementPage(run.runId, null, first);
    const changed = structuredClone(first);
    if (change === 'amount') changed.lines[0].amountVnd = '1';
    if (change === 'signature') changed.signature = 'different';
    if (change === 'hash-case') changed.pageHash = `0x${changed.pageHash.slice(2).toUpperCase()}`;
    await expect(appendNormalizedBankStatementPage(run.runId, change === 'cursor' ? 'other' : null, changed))
      .rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(await NormalizedBankStatementPageModel.countDocuments()).toBe(1);
  });
  it('hai writer cùng trang trả một receipt mới và một retry, chỉ lưu một trang', async () => {
    const run = await createNormalizedBankStatementRun(scope);
    const results = await Promise.all([appendNormalizedBankStatementPage(run.runId, null, page(1)), appendNormalizedBankStatementPage(run.runId, null, page(1))]);
    expect(results.map(result => result.idempotent).sort()).toEqual([false, true]);
    expect(await NormalizedBankStatementPageModel.countDocuments()).toBe(1);
  });
  it('hai nội dung cạnh tranh cùng cursor chỉ một nội dung được commit', async () => {
    const run = await createNormalizedBankStatementRun(scope);
    const results = await Promise.allSettled([appendNormalizedBankStatementPage(run.runId, null, page(1)), appendNormalizedBankStatementPage(run.runId, null, page(2))]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find(result => result.status === 'rejected')).toMatchObject({ reason: { errorCode: 'CONFLICT' } });
    expect(await NormalizedBankStatementPageModel.countDocuments()).toBe(1);
  });
  it('source trùng trang trước bị từ chối dù pageHash mới; tổng trang không đổi', async () => {
    const run = await createNormalizedBankStatementRun(scope);
    await appendNormalizedBankStatementPage(run.runId, null, page(1, 'next'));
    await expect(appendNormalizedBankStatementPage(run.runId, 'next', { ...page(2), lines: page(1).lines }))
      .rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(await NormalizedBankStatementPageModel.countDocuments()).toBe(1);
    expect(await NormalizedBankStatementRunModel.findOne({ runId: run.runId }).lean()).toMatchObject({ pageCount: 1, nextCursor: 'next', exhausted: false });
  });
  it('lỗi ghi page rollback cursor và tiến độ; retry không mất trang', async () => {
    const run = await createNormalizedBankStatementRun(scope);
    const failure = vi.spyOn(NormalizedBankStatementPageModel, 'create').mockRejectedValueOnce(new Error('insert failed'));
    await expect(appendNormalizedBankStatementPage(run.runId, null, page(1))).rejects.toThrow('insert failed');
    expect(await NormalizedBankStatementRunModel.findOne({ runId: run.runId }).lean()).toMatchObject({ pageCount: 0, nextCursor: null, exhausted: false });
    failure.mockRestore();
    expect(await appendNormalizedBankStatementPage(run.runId, null, page(1))).toMatchObject({ ordinal: 0, idempotent: false });
  });
  it('từ chối cursor nhảy bước, lặp tại chỗ và quay vòng sau nhiều trang', async () => {
    const run = await createNormalizedBankStatementRun(scope);
    await expect(appendNormalizedBankStatementPage(run.runId, 'unknown', page(1))).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    await appendNormalizedBankStatementPage(run.runId, null, page(1, 'a'));
    await expect(appendNormalizedBankStatementPage(run.runId, 'a', page(2, 'a'))).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    await appendNormalizedBankStatementPage(run.runId, 'a', page(2, 'b'));
    await expect(appendNormalizedBankStatementPage(run.runId, 'b', page(3, 'a'))).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(await NormalizedBankStatementPageModel.countDocuments()).toBe(2);
  });
  it.each(['provider', 'statementId', 'accountHash', 'from', 'to', 'observedAt'])('từ chối đổi phạm vi %s', async field => {
    const run = await createNormalizedBankStatementRun(scope);
    const replacements: Record<string, string> = { provider: 'other', statementId: 'other', accountHash: id('other'),
      from: '2026-10-10T00:00:00.000Z', to: '2026-10-11T23:59:58.000Z', observedAt: '2026-10-12T00:00:00.001Z' };
    await expect(appendNormalizedBankStatementPage(run.runId, null, { ...page(1), [field]: replacements[field] })).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
    expect(await NormalizedBankStatementPageModel.countDocuments()).toBe(0);
  });
  it('trang rỗng cuối chỉ đánh dấu exhausted, không thêm trang sau đó hoặc kết luận MATCHED', async () => {
    const run = await createNormalizedBankStatementRun(scope);
    expect(await appendNormalizedBankStatementPage(run.runId, null, { ...page(1), lines: [] })).toMatchObject({ exhausted: true });
    await expect(appendNormalizedBankStatementPage(run.runId, null, page(2))).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(await NormalizedBankStatementRunModel.findOne({ runId: run.runId }).lean()).not.toHaveProperty('status');
  });
  it('run riêng đọc lại cùng nguồn được phép; không dùng persistence này như dedup ghi sổ xuyên run', async () => {
    const first = await createNormalizedBankStatementRun(scope); const second = await createNormalizedBankStatementRun(scope);
    await appendNormalizedBankStatementPage(first.runId, null, page(1));
    expect(await appendNormalizedBankStatementPage(second.runId, null, page(1))).toMatchObject({ idempotent: false });
    expect(await NormalizedBankStatementPageModel.countDocuments()).toBe(2);
  });
  it('từ chối input sai trước mutation', async () => {
    await expect(createNormalizedBankStatementRun({ ...scope, cutoff: new Date(NaN) })).rejects.toThrow();
    await expect(createNormalizedBankStatementRun({ ...scope, provider: ' padded ' })).rejects.toThrow();
    await expect(appendNormalizedBankStatementPage('missing', null, page(1))).rejects.toMatchObject({ errorCode: 'NOT_FOUND' });
    const run = await createNormalizedBankStatementRun(scope);
    await expect(appendNormalizedBankStatementPage(run.runId, ' padded ', page(1))).rejects.toThrow();
    await expect(appendNormalizedBankStatementPage(run.runId, null, { ...page(1), lines: [page(1).lines[0], page(1).lines[0]] })).rejects.toThrow();
    expect(await NormalizedBankStatementPageModel.countDocuments()).toBe(0);
  });
  it('từ chối payload vượt giới hạn trước Zod và giữ run nguyên vẹn', async () => {
    const run = await createNormalizedBankStatementRun(scope);
    await expect(appendNormalizedBankStatementPage(run.runId, null, { ...page(1), extra: 'x'.repeat(1_000_001) }))
      .rejects.toMatchObject({ errorCode: 'VALIDATION_ERROR' });
    expect(await NormalizedBankStatementPageModel.countDocuments()).toBe(0);
    expect(await NormalizedBankStatementRunModel.findOne({ runId: run.runId }).lean()).toMatchObject({ pageCount: 0, exhausted: false });
  });
  it('từ chối payload vòng lặp, undefined và BigInt trước mutation', async () => {
    const run = await createNormalizedBankStatementRun(scope);
    const circular: Record<string, unknown> = {}; circular.self = circular;
    for (const input of [undefined, circular, { ...page(1), extra: 1n }]) {
      await expect(appendNormalizedBankStatementPage(run.runId, null, input)).rejects.toMatchObject({ errorCode: 'VALIDATION_ERROR' });
    }
    expect(await NormalizedBankStatementPageModel.countDocuments()).toBe(0);
  });
});
