import { createHash, randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { assertNormalizedBankStatementIndexes } from '../config/normalizedBankStatementIndexes';
import { ApplicationError } from '../utils/applicationError';
import { validateNormalizedBankStatementPage, validateNormalizedBankStatementScope } from '../utils/normalizedBankStatement';
import { NormalizedBankStatementPageModel, NormalizedBankStatementRunModel,
  type NormalizedBankStatementRun, type NormalizedBankStatementPageRecord } from '../models/normalizedBankStatementModel';

export type NormalizedBankStatementRunInput = Pick<NormalizedBankStatementRun,
  'provider' | 'statementId' | 'accountHash' | 'from' | 'to' | 'cutoff'>;
export interface AppendNormalizedBankStatementResult {
  ordinal: number;
  nextCursor: string | null;
  exhausted: boolean;
  idempotent: boolean;
}

const MAX_NORMALIZED_PAGE_BYTES = 1_000_000;

/** Kiểm định danh/cursor không rỗng, không cắt khoảng trắng làm thay đổi dữ liệu adapter. */
function assertIdentifier(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !value.length || value.length > 200 || value.trim() !== value) {
    throw new ApplicationError('Định danh hoặc cursor sao kê không hợp lệ.', 400, 'VALIDATION_ERROR');
  }
}

/** Kiểm kích thước JSON của object; adapter vẫn phải giới hạn byte trước parse/serialize. */
function assertPageSize(rawPage: unknown): void {
  try {
    if (Buffer.byteLength(JSON.stringify(rawPage), 'utf8') > MAX_NORMALIZED_PAGE_BYTES) {
      throw new ApplicationError('Trang sao kê vượt kích thước cho phép.', 400, 'VALIDATION_ERROR');
    }
  } catch (error) {
    if (error instanceof ApplicationError) throw error;
    throw new ApplicationError('Payload trang sao kê không thể đọc.', 400, 'VALIDATION_ERROR');
  }
}

/** Tạo run với phạm vi cố định; chỉ dùng nội bộ, không xác thực ngân hàng hoặc mở quyền chi. */
export async function createNormalizedBankStatementRun(input: NormalizedBankStatementRunInput): Promise<NormalizedBankStatementRun> {
  const scope = validateNormalizedBankStatementScope({ provider: input.provider, statementId: input.statementId,
    accountHash: input.accountHash, from: input.from, to: input.to }, input.cutoff);
  const run: NormalizedBankStatementRun = { runId: randomUUID(), provider: scope.provider, statementId: scope.statementId,
    accountHash: scope.accountHash.toLowerCase(), from: scope.from, to: scope.to, cutoff: new Date(input.cutoff),
    nextCursor: null, pageCount: 0, exhausted: false };
  await assertNormalizedBankStatementIndexes();
  await NormalizedBankStatementRunModel.create([run], { writeConcern: { w: 'majority' } });
  return run;
}

/** Trả receipt của đúng trang, không dùng trạng thái hiện tại của run thay kết quả retry cũ. */
function pageReceipt(page: Pick<NormalizedBankStatementPageRecord, 'ordinal' | 'nextCursor'>, idempotent: boolean): AppendNormalizedBankStatementResult {
  return { ordinal: page.ordinal, nextCursor: page.nextCursor, exhausted: page.nextCursor === null, idempotent };
}

/**
 * Ghi trang và tiến độ nguyên tử, dedup trong một run qua restart; không ghi sổ tiền.
 * Caller tương lai phải xác minh provider/hash/chữ ký/coverage và giới hạn body trước khi gọi.
 */
export async function appendNormalizedBankStatementPage(
  runId: string, inputCursor: string | null, rawPage: unknown
): Promise<AppendNormalizedBankStatementResult> {
  assertIdentifier(runId);
  if (inputCursor !== null) assertIdentifier(inputCursor);
  assertPageSize(rawPage);
  await assertNormalizedBankStatementIndexes();
  const initial = await NormalizedBankStatementRunModel.findOne({ runId }).lean<NormalizedBankStatementRun>().exec();
  if (!initial) throw new ApplicationError('Không tìm thấy run sao kê.', 404, 'NOT_FOUND');
  // Sao chép qua schema trước transaction: caller không thể sửa object khi Mongo đang await/retry.
  const page = validateNormalizedBankStatementPage(rawPage, { expectedAccountHash: initial.accountHash, cutoff: initial.cutoff });
  if (page.provider !== initial.provider || page.statementId !== initial.statementId
    || page.from !== initial.from || page.to !== initial.to) {
    throw new ApplicationError('Trang sao kê không khớp phạm vi run.', 409, 'PAYOUT_UNVERIFIED');
  }
  const pageHash = page.pageHash.toLowerCase();
  const digest = `0x${createHash('sha256').update(JSON.stringify(page)).digest('hex')}`;
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(async () => {
      const existing = await NormalizedBankStatementPageModel.findOne({ runId, pageHash })
        .session(session).lean<NormalizedBankStatementPageRecord>().exec();
      if (existing) {
        if (existing.inputCursor !== inputCursor || existing.payloadDigest !== digest) {
          throw new ApplicationError('Replay trang khác nội dung hoặc cursor gốc.', 409, 'CONFLICT');
        }
        return pageReceipt(existing, true);
      }
      const run = await NormalizedBankStatementRunModel.findOne({ runId }).session(session).lean<NormalizedBankStatementRun>().exec();
      if (!run || run.exhausted || run.nextCursor !== inputCursor) {
        throw new ApplicationError('Cursor không tiếp nối run sao kê.', 409, 'CONFLICT');
      }
      if (page.nextCursor !== null && (page.nextCursor === inputCursor
        || await NormalizedBankStatementPageModel.exists({ runId, inputCursor: page.nextCursor }).session(session))) {
        throw new ApplicationError('Cursor sao kê bị lặp.', 409, 'CONFLICT');
      }
      const sourceReferences = page.lines.map(line => line.sourceReference);
      if (sourceReferences.length && await NormalizedBankStatementPageModel.exists({ runId,
        sourceReferences: { $in: sourceReferences } }).session(session)) {
        throw new ApplicationError('Nguồn sao kê đã xuất hiện ở trang khác.', 409, 'CONFLICT');
      }
      // Ghi run trước insert: hai writer cạnh tranh phải retry toàn transaction với snapshot mới.
      const updated = await NormalizedBankStatementRunModel.updateOne({ runId, pageCount: run.pageCount,
        exhausted: false, nextCursor: inputCursor }, { $set: { nextCursor: page.nextCursor, exhausted: page.nextCursor === null },
        $inc: { pageCount: 1 } }, { session, runValidators: true }).exec();
      if (updated.modifiedCount !== 1) throw new ApplicationError('Run sao kê vừa thay đổi.', 409, 'CONFLICT');
      const record: NormalizedBankStatementPageRecord = { runId, ordinal: run.pageCount, inputCursor,
        pageHash, payloadDigest: digest, nextCursor: page.nextCursor, sourceReferences, page };
      await NormalizedBankStatementPageModel.create([record], { session });
      return pageReceipt(record, false);
    }, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' }, readPreference: 'primary' });
  } finally { await session.endSession(); }
}
