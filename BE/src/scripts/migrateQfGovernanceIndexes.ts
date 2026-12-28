import mongoose from 'mongoose';
import dotenv from 'dotenv';
import '../models/disbursementFieldVerificationModel';
import '../models/disbursementModel';
import '../models/activeProjectChallengeModel';
import '../models/disbursementCreationIntentModel';
import '../models/disbursementQueueExceptionModel';
import '../models/disbursementPriorityQueueModel';
import '../models/emergencyDisbursementModel';
import '../models/evidencePhotoRegistryModel';
import '../models/evidencePostHocLocalizationModel';
import '../models/fieldSessionModel';
import '../models/emergencyExecutionModel';
import '../models/notificationModel';
import '../models/emergencySignatureModel';
import '../models/emergencyCancellationSignatureModel';
import '../models/emergencyGdacsSignatureModel';
import '../models/daoFundingModel';
import '../models/operatingFundingModel';
import '../models/operatingFeeEvidenceModel';
import '../models/operatingFeeReservationModel';
import '../models/daoTreasuryLedgerModel';
import '../models/treasuryPaymentEvidenceModel';
import '../models/treasuryReconciliationSnapshotModel';
import '../models/treasuryReconciliationCheckpointModel';
import { assertTreasuryCheckpointIndexes } from '../config/treasuryCheckpointIndexes';
import { assertNormalizedBankStatementIndexes } from '../config/normalizedBankStatementIndexes';
import '../models/emergencyVendorModel';
import '../models/emergencyVndmsAttestationModel';
import '../models/qfRoundModel';
import '../models/qfRoundOpeningLockModel';
import '../models/qfSnapshotModel';
import '../models/qfAdvanceModel';
import '../models/qfAdvanceCapacityModel';
import '../models/qrAnchorWindowModel';
import '../models/executorProjectDecisionModel';

const MODEL_NAMES = [
  'DaoFunding', 'OperatingFunding',
  'DaoTreasuryLedger', 'TreasuryCorrection', 'TreasuryCorrectionSignature',
  'TreasuryPaymentEvidence', 'OperatingFeeEvidence', 'OperatingFeeLedgerAccount', 'OperatingFeeLedgerEntry',
  'OperatingFeeReservation', 'OperatingFeeReservationLock',
  'TreasuryReconciliationSnapshot',
  'NormalizedBankStatementRun', 'NormalizedBankStatementPage',
  'TreasuryIncomingCheckpoint', 'TreasuryIncomingCheckpointPage',
  'TreasuryPayoutCheckpointPage', 'TreasuryPayoutSeenSource',
  'Disbursement', 'DisbursementFieldVerification', 'DisbursementCreationIntent', 'DisbursementQueueException',
  'DisbursementQueueBypass', 'DisbursementQueueExceptionQuota', 'DisbursementPriorityQueueState',
  'EmergencyDisbursement', 'EmergencyExecution', 'EmergencySignature', 'EmergencyCancellationSignature', 'EmergencyRecoverySignature', 'EmergencyGdacsSignature', 'EmergencyVendor', 'EmergencyVndmsAttestation', 'Notification',
  'QfRound', 'QfRoundOpeningLock', 'QfSnapshot', 'QfAdvance', 'QfAdvanceCapacity', 'QrAnchorWindow',
  'ExecutorProjectDecision', 'ExecutorProjectSignature', 'ActiveProjectChallenge', 'EvidencePhotoRegistry', 'EvidencePostHocLocalization', 'FieldSession'
] as const;

/** Tạo index theo schema trước khi bật ghi; chỉ thêm index, không xóa dữ liệu hoặc dùng syncIndexes. */
export async function ensureQfGovernanceIndexes(): Promise<void> {
  for (const name of MODEL_NAMES) {
    // Tạo tuần tự để giới hạn tải build index, dừng ngay khi một unique constraint có dữ liệu xung đột.
    await mongoose.model(name).createIndexes();
  }
  // createIndexes không gỡ TTL/unique thừa; chỉ báo thành công khi tiến độ không thể bị các index đó phá vỡ.
  await assertTreasuryCheckpointIndexes();
  await assertNormalizedBankStatementIndexes();
}

/** Kết nối từ cấu hình vận hành và không log URI, chứng từ hay thông tin tài khoản. */
async function main(): Promise<void> {
  dotenv.config();
  const uri = process.env.MONGODB_URI?.trim();
  if (!uri) throw new Error('Thiếu MONGODB_URI.');
  await mongoose.connect(uri, { autoIndex: false, dbName: process.env.MONGODB_DB_NAME?.trim() || undefined });
  try {
    await ensureQfGovernanceIndexes();
    console.log('Đã tạo index cho biên bản theo đợt, hàng đợi, CERF và QF.');
  } finally { await mongoose.disconnect(); }
}

if (require.main === module) {
  void main().catch(() => { console.error('Không tạo được toàn bộ index QFGOV. Chưa bật ghi trước khi xử lý xung đột.'); process.exitCode = 1; });
}
