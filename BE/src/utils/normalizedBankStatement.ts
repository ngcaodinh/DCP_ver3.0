import { z } from 'zod';
import { ApplicationError } from './applicationError';

const MAXIMUM_VND_AMOUNT = (1n << 256n) - 1n;
const canonicalVnd = z.string().refine(value => /^(0|[1-9]\d{0,77})$/.test(value) && BigInt(value) <= MAXIMUM_VND_AMOUNT);
// Date chỉ giữ millisecond; không nhận độ chính xác cao hơn rồi âm thầm làm tròn mốc.
const isoUtc = z.string().datetime({ offset: false }).regex(/T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/);
const hashValue = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
// Không biến đổi nội dung mà adapter cần đối chiếu với chữ ký gốc.
const nonEmptyId = z.string().min(1).max(200).refine(value => value.trim() === value);

const lineSchema = z.object({
  sourceReference: nonEmptyId,
  accountHash: hashValue,
  direction: z.enum(['CREDIT', 'DEBIT']),
  amountVnd: canonicalVnd,
  bookedAt: isoUtc,
  balanceAfterVnd: canonicalVnd.nullable(),
  providerTransferId: nonEmptyId.nullable(),
  rawEvidenceHash: hashValue
}).strict();

const pageSchema = z.object({
  provider: nonEmptyId,
  statementId: nonEmptyId,
  accountHash: hashValue,
  from: isoUtc,
  to: isoUtc,
  observedAt: isoUtc,
  lines: z.array(lineSchema).max(250),
  nextCursor: nonEmptyId.nullable(),
  pageHash: hashValue,
  signature: nonEmptyId
}).strict();

export type NormalizedBankStatementLine = z.infer<typeof lineSchema>;
export type NormalizedBankStatementPage = z.infer<typeof pageSchema>;

type StatementValidationContext = {
  expectedAccountHash: string;
  cutoff: Date;
  previousPageHash?: string | null;
};

/** Kiểm phạm vi cố định của run trước khi nhận trang; không cấp trạng thái đã xác thực. */
export function validateNormalizedBankStatementScope(input: unknown, cutoff: Date): {
  provider: string; statementId: string; accountHash: string; from: string; to: string;
} {
  const scopeSchema = z.object({ provider: nonEmptyId, statementId: nonEmptyId, accountHash: hashValue, from: isoUtc, to: isoUtc }).strict();
  const parsed = scopeSchema.safeParse(input);
  if (!parsed.success || !(cutoff instanceof Date) || !Number.isFinite(cutoff.getTime())) {
    throw new ApplicationError('Phạm vi xác minh sao kê không hợp lệ.', 400, 'VALIDATION_ERROR');
  }
  const from = new Date(parsed.data.from); const to = new Date(parsed.data.to);
  if (from > to || to > cutoff) throw new ApplicationError('Khoảng sao kê vượt cutoff.', 409, 'PAYOUT_UNVERIFIED');
  return parsed.data;
}

/** Chỉ kiểm cấu trúc/phạm vi một trang; không xác thực chữ ký, hash nội dung hoặc đầy đủ sao kê. */
export function validateNormalizedBankStatementPage(
  input: unknown,
  context: StatementValidationContext
): NormalizedBankStatementPage {
  const parsed = pageSchema.safeParse(input);
  if (!parsed.success) {
    throw new ApplicationError('Trang sao kê normalized không hợp lệ.', 400, 'VALIDATION_ERROR');
  }
  if (!context || !hashValue.safeParse(context.expectedAccountHash).success
    || (context.previousPageHash != null && !hashValue.safeParse(context.previousPageHash).success)
    || !(context.cutoff instanceof Date) || !Number.isFinite(context.cutoff.getTime())) {
    throw new ApplicationError('Phạm vi xác minh sao kê không hợp lệ.', 503, 'PAYOUT_UNVERIFIED');
  }
  const page = parsed.data;
  const from = new Date(page.from);
  const to = new Date(page.to);
  const observedAt = new Date(page.observedAt);
  const accountHash = page.accountHash.toLowerCase();
  if (accountHash !== context.expectedAccountHash.toLowerCase() || from > to || to > observedAt || observedAt > context.cutoff) {
    throw new ApplicationError('Trang sao kê không thuộc tài khoản hoặc cutoff hiện hành.', 409, 'PAYOUT_UNVERIFIED');
  }
  if (context.previousPageHash != null && page.pageHash.toLowerCase() === context.previousPageHash.toLowerCase()) {
    throw new ApplicationError('Trang sao kê bị replay.', 409, 'CONFLICT');
  }
  const sourceReferences = new Set<string>();
  for (const line of page.lines) {
    if (line.accountHash.toLowerCase() !== accountHash || sourceReferences.has(line.sourceReference)) {
      throw new ApplicationError('Dòng sao kê trùng hoặc sai tài khoản.', 409, 'PAYOUT_UNVERIFIED');
    }
    const bookedAt = new Date(line.bookedAt);
    if (bookedAt < from || bookedAt > to || bookedAt > context.cutoff) {
      throw new ApplicationError('Dòng sao kê nằm ngoài phạm vi cutoff.', 409, 'PAYOUT_UNVERIFIED');
    }
    sourceReferences.add(line.sourceReference);
  }
  return page;
}
