import mongoose, { Schema } from 'mongoose';
import type { NormalizedBankStatementPage } from '../utils/normalizedBankStatement';

export interface NormalizedBankStatementRun {
  runId: string;
  provider: string;
  statementId: string;
  accountHash: string;
  from: string;
  to: string;
  cutoff: Date;
  nextCursor: string | null;
  pageCount: number;
  exhausted: boolean;
}

export interface NormalizedBankStatementPageRecord {
  runId: string;
  ordinal: number;
  inputCursor: string | null;
  pageHash: string;
  payloadDigest: string;
  nextCursor: string | null;
  sourceReferences: string[];
  page: NormalizedBankStatementPage;
}

const immutableText = { type: String, required: true, immutable: true };
const immutableHash = { ...immutableText, match: /^0x[0-9a-f]{64}$/ };
const runSchema = new Schema<NormalizedBankStatementRun>({
  runId: { ...immutableText, unique: true },
  provider: immutableText, statementId: immutableText, accountHash: immutableHash,
  from: immutableText, to: immutableText,
  cutoff: { type: Date, required: true, immutable: true },
  nextCursor: { type: String, default: null },
  pageCount: { type: Number, required: true, min: 0, validate: Number.isSafeInteger },
  // Hết trang do adapter khai không đồng nghĩa chứng từ đã xác thực hoặc đủ coverage.
  exhausted: { type: Boolean, required: true }
}, { collection: 'normalized_bank_statement_runs', strict: 'throw' });

const pageSchema = new Schema<NormalizedBankStatementPageRecord>({
  runId: immutableText,
  ordinal: { type: Number, required: true, min: 0, validate: Number.isSafeInteger, immutable: true },
  inputCursor: { type: String, default: null, immutable: true },
  pageHash: immutableHash, payloadDigest: immutableHash,
  nextCursor: { type: String, default: null, immutable: true },
  sourceReferences: { type: [String], required: true, immutable: true,
    validate: (values: string[]) => values.length <= 250 && values.every(value => value.length > 0 && value.length <= 200 && value.trim() === value) },
  // Payload đã kiểm cấu trúc, chưa chứng minh chữ ký ngân hàng; ẩn khỏi truy vấn mặc định.
  page: { type: Schema.Types.Mixed, required: true, immutable: true, select: false }
}, { collection: 'normalized_bank_statement_pages', strict: 'throw' });
pageSchema.index({ runId: 1, ordinal: 1 }, { unique: true });
pageSchema.index({ runId: 1, pageHash: 1 }, { unique: true });
pageSchema.index({ runId: 1, inputCursor: 1 }, { unique: true });
// CAS trên run tuần tự hóa việc kiểm nguồn và ghi trang; index này phục vụ truy vấn tối đa 250 reference.
pageSchema.index({ runId: 1, sourceReferences: 1 });

// Không TTL: lịch sử trang là bằng chứng retry và phát hiện trùng sau restart.
export const NormalizedBankStatementRunModel = mongoose.models.NormalizedBankStatementRun
  || mongoose.model<NormalizedBankStatementRun>('NormalizedBankStatementRun', runSchema);
export const NormalizedBankStatementPageModel = mongoose.models.NormalizedBankStatementPage
  || mongoose.model<NormalizedBankStatementPageRecord>('NormalizedBankStatementPage', pageSchema);
