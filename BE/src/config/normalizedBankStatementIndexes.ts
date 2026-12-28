import type { IndexDescriptionInfo } from 'mongodb';
import { NormalizedBankStatementRunModel, NormalizedBankStatementPageModel } from '../models/normalizedBankStatementModel';

interface RequiredIndex { key: Record<string, number>; unique: boolean; }
const runIndexes: RequiredIndex[] = [{ key: { runId: 1 }, unique: true }];
const pageIndexes: RequiredIndex[] = [
  { key: { runId: 1, ordinal: 1 }, unique: true },
  { key: { runId: 1, pageHash: 1 }, unique: true },
  { key: { runId: 1, inputCursor: 1 }, unique: true },
  { key: { runId: 1, sourceReferences: 1 }, unique: false }
];

/** So cả thứ tự key và phạm vi so sánh để không bỏ sót null cursor hoặc gộp định danh khác nhau. */
function matches(index: IndexDescriptionInfo, required: RequiredIndex): boolean {
  return JSON.stringify(index.key) === JSON.stringify(required.key) && Boolean(index.unique) === required.unique
    && !index.sparse && !index.hidden && !index.partialFilterExpression
    && (!index.collation || index.collation.locale === 'simple');
}

/** Không cho TTL xóa lịch sử hoặc unique thừa chặn nhiều trang/run hợp lệ. */
function valid(indexes: IndexDescriptionInfo[], required: RequiredIndex[]): boolean {
  return required.every(spec => indexes.some(index => matches(index, spec)))
    && indexes.every(index => index.expireAfterSeconds === undefined
      && (!index.unique || JSON.stringify(index.key) === JSON.stringify({ _id: 1 })
        || required.some(spec => matches(index, spec))));
}

/** Kiểm sau migration và trước dùng service; không tự tạo/xóa index hoặc hạ cấp khi thiếu quyền đọc. */
export async function assertNormalizedBankStatementIndexes(): Promise<void> {
  const [runs, pages] = await Promise.all([NormalizedBankStatementRunModel, NormalizedBankStatementPageModel].map(async model => {
    try { return await model.collection.indexes(); }
    catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 26) return [];
      throw error;
    }
  }));
  if (valid(runs, runIndexes) && valid(pages, pageIndexes)) return;
  throw new Error('Index sao kê normalized thiếu hoặc không an toàn. Chạy migration QFGOV và xử lý index xung đột; không đặt TTL cho run/page.');
}
