import { id } from 'ethers';
import { DaoTreasuryLedgerModel, type DaoTreasuryLedgerRecord, type DaoTreasuryRevision } from '../models/daoTreasuryLedgerModel';
import { ApplicationError } from '../utils/applicationError';
import { readDaoTreasuryEvidence, type DaoTreasuryEvidence } from './daoTreasuryEvidence.service';

/** Băm phiên bản trước để hồ sơ sửa không áp dụng lên nội dung đã bị đổi giữa hai lần đọc. */
export function daoTreasuryRevisionHash(revision: DaoTreasuryRevision): string {
  return id(JSON.stringify([revision.revision, revision.amountVnd, revision.evidenceHash, revision.recordedAt.toISOString(), revision.correctionId]));
}

/** Chỉ đọc phiên bản hiện hành khi lịch sử liên tục; lỗi cấu trúc phải được điều tra thay vì cộng sai tiền. */
export function currentDaoTreasuryRevision(record: DaoTreasuryLedgerRecord): DaoTreasuryRevision {
  const current = record.revisions.at(-1);
  if (!current || current.revision !== record.revision || record.revisions.length !== record.revision + 1
    || record.revisions.some((item, index) => item.revision !== index)) throw new ApplicationError('Lịch sử sổ DAO không liên tục; cần kiểm tra dữ liệu.', 409, 'CONFLICT');
  return current;
}

/** So phần định danh bất biến, không cho bản sửa chuyển tiền sang nguồn hoặc deployment khác. */
export function assertDaoTreasurySource(record: DaoTreasuryLedgerRecord, evidence: DaoTreasuryEvidence): void {
  if (record.sourceKey !== evidence.sourceKey || record.chainId !== evidence.chainId
    || record.vaultAddress.toLowerCase() !== evidence.vaultAddress.toLowerCase() || record.treasuryAccountHash !== evidence.treasuryAccountHash) {
    throw new ApplicationError('Nguồn sổ DAO không khớp chứng từ; cần điều tra nguồn tiền.', 409, 'CONFLICT');
  }
}

/** Ghi tự động một lần từ chứng từ đã xác minh; lệch bản cũ chỉ báo lỗi, không ghi đè để làm khớp. */
export async function recordDaoTreasuryFunding(fundingId: string): Promise<void> {
  const evidence = await readDaoTreasuryEvidence(fundingId);
  const { amountVnd, evidenceHash, ...source } = evidence;
  const initial: DaoTreasuryLedgerRecord = { ...source, revision: 0,
    revisions: [{ revision: 0, amountVnd, evidenceHash, recordedAt: new Date(), correctionId: null, reason: null, signatures: [] }] };
  try {
    await DaoTreasuryLedgerModel.updateOne({ fundingId }, { $setOnInsert: initial }, { upsert: true, runValidators: true }).exec();
  } catch (error) {
    if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 11000) throw error;
    // Upsert đồng thời cùng funding được đọc lại; nguồn đã thuộc funding khác vẫn bị từ chối.
  }
  const record = await DaoTreasuryLedgerModel.findOne({ fundingId }).lean<DaoTreasuryLedgerRecord>().exec();
  if (!record) throw new ApplicationError('Chứng từ đã có trong một khoản nạp khác.', 409, 'CONFLICT');
  assertDaoTreasurySource(record, evidence);
  const current = currentDaoTreasuryRevision(record);
  if (current.amountVnd !== amountVnd || current.evidenceHash !== evidenceHash) throw new ApplicationError('Sổ DAO lệch chứng từ gốc; cần hồ sơ sửa với đủ sáu chữ ký.', 409, 'RECONCILIATION_REQUIRED');
}
