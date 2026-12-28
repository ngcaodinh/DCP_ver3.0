import { TreasuryPaymentEvidenceModel } from '../models/treasuryPaymentEvidenceModel';
import { TreasuryReconciliationSnapshotModel } from '../models/treasuryReconciliationSnapshotModel';
import { OperatingFundingModel } from '../models/operatingFundingModel';
import { OperatingFeeEvidenceModel, OperatingFeeLedgerAccountModel, OperatingFeeLedgerEntryModel } from '../models/operatingFeeEvidenceModel';
import { OperatingFeeReservationModel, OperatingFeeReservationLockModel } from '../models/operatingFeeReservationModel';
import { getLogger } from './logger';
import { assertTreasuryCheckpointIndexes } from './treasuryCheckpointIndexes';

/** Chặn traffic production nếu chứng từ hoặc nguồn kinh phí thiếu unique constraint, sai phạm vi hay bị đặt TTL. */
export async function verifyRequiredTreasuryPaymentIndexes(): Promise<void> {
  const required = [{ sourceKey: 1 }, { orderCode: 1 }, { flow: 1, sourceId: 1 }];
  const [indexes, operatingIndexes] = await Promise.all([
    TreasuryPaymentEvidenceModel.collection.indexes().catch((error: unknown) => {
      if (error && typeof error === 'object' && 'code' in error && error.code === 26) return [];
      throw error;
    }),
    OperatingFundingModel.collection.indexes().catch((error: unknown) => {
      if (error && typeof error === 'object' && 'code' in error && error.code === 26) return [];
      throw error;
    })
  ]);
  const valid = required.every(key => indexes.some(index => JSON.stringify(index.key) === JSON.stringify(key)
    && index.unique === true && !index.sparse && !index.partialFilterExpression))
    && indexes.every(index => index.expireAfterSeconds === undefined);
  const operatingValid = [{ fundingId: 1 }, { orderCode: 1 }].every(key => operatingIndexes.some(index =>
    JSON.stringify(index.key) === JSON.stringify(key) && index.unique === true && !index.sparse && !index.partialFilterExpression))
    && operatingIndexes.some(index => JSON.stringify(index.key) === JSON.stringify({ bankTransactionKey: 1 })
      && index.unique === true && !index.sparse
    && JSON.stringify(index.partialFilterExpression) === JSON.stringify({ bankTransactionKey: { $type: 'string' } }))
    && operatingIndexes.every(index => index.expireAfterSeconds === undefined);
  let feeLedgerValid = true;
  if (process.env.ENABLE_OPERATING_FEE_LEDGER === 'true') {
    const [evidenceIndexes, accountIndexes, entryIndexes, reservationIndexes, lockIndexes] = await Promise.all([
      OperatingFeeEvidenceModel.collection.indexes(),
      OperatingFeeLedgerAccountModel.collection.indexes(),
      OperatingFeeLedgerEntryModel.collection.indexes(),
      OperatingFeeReservationModel.collection.indexes(),
      OperatingFeeReservationLockModel.collection.indexes()
    ]);
    feeLedgerValid = evidenceIndexes.some(index => JSON.stringify(index.key) === JSON.stringify({ evidenceId: 1 }) && index.unique === true)
      && evidenceIndexes.some(index => JSON.stringify(index.key) === JSON.stringify({ sourceReference: 1 }) && index.unique === true)
      && evidenceIndexes.some(index => JSON.stringify(index.key) === JSON.stringify({ disbursementRequestId: 1, event: 1 })
        && index.unique === true && JSON.stringify(index.partialFilterExpression) === JSON.stringify({ event: 'FEE_SETTLED' }))
      && accountIndexes.some(index => JSON.stringify(index.key) === JSON.stringify({ disbursementRequestId: 1, ownerKind: 1 }) && index.unique === true)
      && entryIndexes.some(index => JSON.stringify(index.key) === JSON.stringify({ entryId: 1 }) && index.unique === true)
      && entryIndexes.some(index => JSON.stringify(index.key) === JSON.stringify({ evidenceId: 1, ownerKind: 1 }) && index.unique === true)
      && reservationIndexes.some(index => JSON.stringify(index.key) === JSON.stringify({ reservationId: 1 }) && index.unique === true)
      && reservationIndexes.some(index => JSON.stringify(index.key) === JSON.stringify({ disbursementRequestId: 1, ownerKind: 1 }) && index.unique === true)
      && reservationIndexes.some(index => JSON.stringify(index.key) === JSON.stringify({ capEvidenceReference: 1 }) && index.unique === true)
      && lockIndexes.some(index => JSON.stringify(index.key) === JSON.stringify({ scopeKey: 1 }) && index.unique === true)
      && [...evidenceIndexes, ...accountIndexes, ...entryIndexes, ...reservationIndexes, ...lockIndexes].every(index => index.expireAfterSeconds === undefined);
  }
  let snapshotValid = true;
  if (process.env.ENABLE_TREASURY_RECONCILIATION_WORKER === 'true') {
    await assertTreasuryCheckpointIndexes();
    const snapshotIndexes = await TreasuryReconciliationSnapshotModel.collection.indexes().catch((error: unknown) => {
      if (error && typeof error === 'object' && 'code' in error && error.code === 26) return [];
      throw error;
    });
    snapshotValid = snapshotIndexes.some(index => JSON.stringify(index.key) === JSON.stringify({ scopeKey: 1 })
      && index.unique === true && !index.sparse && !index.partialFilterExpression);
  }
  if (valid && snapshotValid && operatingValid && feeLedgerValid) return;
  const message = 'Index sổ chứng từ ngân hàng hoặc nguồn kinh phí thiếu hoặc không an toàn. Chạy migration QFGOV trước khi nhận webhook; không đặt TTL cho chứng từ và khoản nạp.';
  if (process.env.NODE_ENV === 'production') throw new Error(message);
  getLogger().warn(message);
}
