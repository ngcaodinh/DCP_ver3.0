import type { IndexDescriptionInfo } from 'mongodb';
import { TreasuryIncomingCheckpointModel, TreasuryIncomingCheckpointPageModel,
  TreasuryPayoutCheckpointPageModel, TreasuryPayoutSeenSourceModel } from '../models/treasuryReconciliationCheckpointModel';

interface RequiredIndex { key: Record<string, number>; partialFilterExpression?: { active: true }; }
const runIndexes: RequiredIndex[] = [{ key: { runId: 1 } }, { key: { scopeKey: 1 }, partialFilterExpression: { active: true } }];
const pageIndexes: RequiredIndex[] = [{ key: { runId: 1, ordinal: 1 } }];
const sourceIndexes: RequiredIndex[] = [{ key: { runId: 1, providerKey: 1 } }, { key: { runId: 1, sourceKey: 1 } }];

/** So cả key và phạm vi unique; full unique scopeKey sẽ chặn lịch sử nhiều run đã đóng. */
function matches(index: IndexDescriptionInfo, required: RequiredIndex): boolean {
  return JSON.stringify(index.key) === JSON.stringify(required.key) && index.unique === true && !index.sparse && !index.hidden
    && (!index.collation || index.collation.locale === 'simple')
    && JSON.stringify(index.partialFilterExpression) === JSON.stringify(required.partialFilterExpression);
}

/** TTL làm mất tiến độ; unique ngoài schema có thể chặn trang hoặc run hợp lệ trong quá trình chạy. */
function valid(indexes: IndexDescriptionInfo[], required: RequiredIndex[]): boolean {
  return required.every(specification => indexes.some(index => matches(index, specification)))
    && indexes.every(index => index.expireAfterSeconds === undefined
      && (!index.unique || JSON.stringify(index.key) === JSON.stringify({ _id: 1 }) || required.some(specification => matches(index, specification))));
}

/** Dùng chung sau migration và trước bật worker; chỉ kiểm, tuyệt đối không tự xóa index/dữ liệu. */
export async function assertTreasuryCheckpointIndexes(): Promise<void> {
  const [runs, pages, payoutPages, payoutSources] = await Promise.all([
    TreasuryIncomingCheckpointModel, TreasuryIncomingCheckpointPageModel, TreasuryPayoutCheckpointPageModel, TreasuryPayoutSeenSourceModel
  ].map(async model => {
    try { return await model.collection.indexes(); }
    catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 26) return [];
      throw error;
    }
  }));
  if (valid(runs, runIndexes) && valid(pages, pageIndexes) && valid(payoutPages, pageIndexes) && valid(payoutSources, sourceIndexes)) return;
  throw new Error('Index checkpoint đối soát thiếu hoặc không an toàn. Chạy migration QFGOV và xử lý index xung đột trước bật worker; không đặt TTL cho checkpoint/trang/mã nguồn.');
}
