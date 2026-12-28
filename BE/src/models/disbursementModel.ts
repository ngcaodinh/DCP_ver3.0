import mongoose, { Schema, type ClientSession } from 'mongoose';
import type { ConstraintBundle, EvidenceSensorWindowFix, PositioningSource } from '../constants/evidenceCapturePolicy';
import type { AssuranceConflict, AssuranceLevel } from '../constants/evidenceAssurancePolicy';
import { evidenceConstraintSchema, evidenceSensorWindowFixSchema } from './evidenceCaptureMetadataSchema';
import { mutateDisbursementPriorityQueue } from './disbursementPriorityQueueModel';

/**
 * Trạng thái yêu cầu giải ngân.
 * None: chưa khởi tạo
 * Pending: chờ ký duyệt (yêu cầu 2/3 từ 3 vai trò)
 * Approved: đủ chữ ký, sẵn sàng chuyển khoản
 * Rejected: bị từ chối bởi một vai trò
 * Expired: quá 7 ngày không đủ chữ ký
 * Cancelled: admin cancel thủ công
 * Completed: đã chuyển khoản thành công
 */
export type DisbursementStatus =
  | 'NONE'
  | 'PENDING'
  | 'APPROVED'
  | 'EXECUTING'
  | 'COMPLETED'
  | 'REJECTED'
  | 'EXPIRED'
  | 'CANCELLED';

export type DisbursementRequestMode = 'NORMAL' | 'EMERGENCY';

export type DisbursementTransferStatus =
  | 'PROCESSING'
  | 'SUCCESS'
  | 'FAILED'
  | 'MANUAL_REVIEW';

/** Metadata bất biến của ảnh camera/GPS được chụp khi tổ chức gửi yêu cầu giải ngân. */
export type DisbursementEvidencePhoto = {
  cid: string;
  contentSha256: string;
  fileName: string;
  mimeType: 'image/jpeg';
  gps: { latitude: number; longitude: number } | null;
  accuracyMeters: number | null;
  positioningSource?: PositioningSource;
  fieldSessionId?: string | null;
  fieldSessionReservationId?: string | null;
  qrAnchorWindowId?: string | null;
  constraintBundle?: ConstraintBundle;
  sensorWindow?: EvidenceSensorWindowFix[];
  assuranceLevel?: AssuranceLevel | null;
  assuranceConflict?: AssuranceConflict | null;
  uncertaintyRadiusMeters?: number | null;
  geolocationTimestampDeltaMs?: number | null;
  isClockSkewDegraded?: boolean;
  isGeolocationTimestampDegraded?: boolean;
  lowAccuracyOverride: boolean;
  overrideUnlockedAfterMs: number | null;
  lowAccuracyReason: string | null;
  capturedAt: Date;
  capturedAtClient: Date;
  geolocationTimestamp: string;
  clockSkewSeconds: number;
};

/**
 * Bản ghi yêu cầu giải ngân trong MongoDB.
 * Đồng bộ với MultisigDisbursement.sol on-chain.
 */
export type DisbursementRecord = {
  chainId?: number | null;
  executorAddress?: string | null;
  priorityQfTrust?: number;
  priorityQfRoundId?: string | null;
  budgetEvidenceCid?: string | null;
  priorityQfNormalized?: number;
  priorityMilestoneReadiness?: number;
  priorityAging?: number;
  priorityRank?: number;
  priorityComputedAt?: Date | null;
  priorityVotingOpenedAt?: Date | null;
  /** Bản ghi cũ chưa có dữ liệu theo đợt; không suy diễn từ thứ tự tạo. */
  batchIndex?: number | null;
  fieldVerificationId?: string | null;
  requestId: string;                    // UUID hoặc số từ contract
  onChainRequestId: number;             // requestId trên blockchain (uint256)
  projectId: string;                    // projectId dự án
  onChainProjectId: number;             // projectId trên blockchain
  organizationId: string;               // Tổ chức tạo request
  requestMode: DisbursementRequestMode;
  emergencyReason: string | null;
  requiredApprovals: number;
  raisedRatioBpsAtCreation: number;
  beneficiaryWalletAddress: string;      // Địa chỉ ví nhận tiền
  beneficiaryBankAccount: {
    bankName: string;
    bankAccountNumber: string;
    accountHolderName: string;
    branchName?: string;
  };
  amount: number;                       // Số token muốn rút
  usagePurpose: string;                // Mục đích sử dụng khoản giải ngân
  evidenceCid: string;                 // CID IPFS của bằng chứng sử dụng tiền
  /** Legacy records trước T3 có thể chưa có field này; mọi request mới bắt buộc dùng ảnh camera/GPS. */
  evidencePhotos?: DisbursementEvidencePhoto[];
  status: DisbursementStatus;
  // Tracking chữ ký từ 3 vai trò
  approvals: Array<{
    signerRole: 'ADMIN_SIGNER' | 'ORG_SIGNER' | 'REGULATORY_SIGNER';
    signerUserId: string;
    signerAddress: string;
    transactionHash: string;
    signedAt: Date;
    comment?: string;
  }>;
  rejection: {
    signerRole: string;
    signerUserId: string;
    signerAddress: string;
    reason: string;
    rejectedAt: Date;
  } | null;
  timeoutDeadline: Date | null;
  payosTransferId: string | null;      // PayOS transfer ID khi thực hiện chuyển khoản
  payosTransferStatus: DisbursementTransferStatus | null;
  payosTransferAttemptCount: number;
  payosTransferLastError: string | null;
  transferIdempotencyKey: string | null;
  /** Hash tạo request on-chain, dùng cho audit và saga recovery; không phải hash finalize transfer. */
  creationTransactionHash?: string | null;
  transactionHash: string | null;      // Hash giao dịch burn token trên blockchain
  finalizeTransactionHash: string | null;
  /** Hash đã broadcast, chưa được xem là burn hoàn tất khi thiếu receipt đủ xác nhận. */
  finalizeSubmittedTransactionHash?: string | null;
  /** Lease claim ngắn chặn nhiều caller cùng finalize on-chain. */
  finalizeClaimId?: string | null;
  finalizeClaimedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
  expiredAt: Date | null;              // Thời điểm hết hạn (createdAt + 7 ngày)
  expiryTransactionHash?: string | null;
  expiryConfirmedAt?: Date | null;
  expiryCheckedAt?: Date | null;
  completedAt: Date | null;
};

const approvalSchema = new Schema({
  signerRole: { type: String, required: true },
  signerUserId: { type: String, required: true },
  signerAddress: { type: String, required: true },
  transactionHash: { type: String, required: true },
  signedAt: { type: Date, required: true },
  comment: { type: String, default: null }
}, { _id: false });

const rejectionSchema = new Schema({
  signerRole: { type: String, required: true },
  signerUserId: { type: String, required: true },
  signerAddress: { type: String, required: true },
  reason: { type: String, required: true },
  rejectedAt: { type: Date, required: true }
}, { _id: false });

const disbursementEvidencePhotoSchema = new Schema<DisbursementEvidencePhoto>({
  cid: { type: String, required: true },
  contentSha256: { type: String, required: true },
  fileName: { type: String, required: true },
  mimeType: { type: String, enum: ['image/jpeg'], required: true },
  gps: {
    type: new Schema({ latitude: { type: Number, required: true, min: -90, max: 90 }, longitude: { type: Number, required: true, min: -180, max: 180 } }, { _id: false }),
    default: null
  },
  accuracyMeters: { type: Number, default: null, min: 0 },
  positioningSource: { type: String, enum: ['GNSS', 'FUSED_UNKNOWN', 'NETWORK_INFERRED', 'NONE'], default: 'FUSED_UNKNOWN' },
  fieldSessionId: { type: String, default: null },
  fieldSessionReservationId: { type: String, default: null },
  qrAnchorWindowId: { type: String, default: null },
  constraintBundle: { type: [evidenceConstraintSchema], default: [] },
  sensorWindow: { type: [evidenceSensorWindowFixSchema], default: [] },
  assuranceLevel: { type: String, enum: ['L0', 'L1', 'L2', 'L3', 'L4'], default: null },
  assuranceConflict: { type: String, enum: ['CONSTRAINT_CONFLICT'], default: null },
  uncertaintyRadiusMeters: { type: Number, default: null, min: 0 },
  geolocationTimestampDeltaMs: { type: Number, default: null, min: 0 },
  isClockSkewDegraded: { type: Boolean, default: false },
  isGeolocationTimestampDegraded: { type: Boolean, default: false },
  lowAccuracyOverride: { type: Boolean, required: true },
  overrideUnlockedAfterMs: { type: Number, default: null },
  lowAccuracyReason: { type: String, default: null },
  capturedAt: { type: Date, required: true },
  capturedAtClient: { type: Date, required: true },
  geolocationTimestamp: { type: String, required: true },
  clockSkewSeconds: { type: Number, required: true }
}, { _id: false, strict: 'throw' });

const disbursementSchema = new Schema<DisbursementRecord>({
  chainId: { type: Number, default: null },
  executorAddress: { type: String, lowercase: true, default: null },
  priorityQfTrust: { type: Number, default: 0, min: 0 },
  priorityQfRoundId: { type: String, default: null },
  budgetEvidenceCid: { type: String, default: null },
  priorityQfNormalized: { type: Number, default: 0, min: 0, max: 1 },
  priorityMilestoneReadiness: { type: Number, default: 0, min: 0, max: 1 },
  priorityAging: { type: Number, default: 0, min: 0, max: 1 },
  priorityRank: { type: Number, default: 0, min: 0, max: 1 },
  priorityComputedAt: { type: Date, default: null },
  priorityVotingOpenedAt: { type: Date, default: null },
  batchIndex: { type: Number, default: null, min: 1, validate: (value: number | null) => value === null || Number.isSafeInteger(value) },
  fieldVerificationId: { type: String, default: null },
  requestId: { type: String, required: true, unique: true },
  onChainRequestId: { type: Number, required: true },
  projectId: { type: String, required: true, index: true },
  onChainProjectId: { type: Number, required: true },
  organizationId: { type: String, required: true, index: true },
  requestMode: { type: String, required: true, enum: ['NORMAL', 'EMERGENCY'] },
  emergencyReason: { type: String, default: null },
  requiredApprovals: { type: Number, required: true },
  raisedRatioBpsAtCreation: { type: Number, required: true },
  beneficiaryWalletAddress: { type: String, required: true },
  beneficiaryBankAccount: {
    bankName: { type: String, required: true },
    bankAccountNumber: { type: String, required: true },
    accountHolderName: { type: String, required: true },
    branchName: { type: String, default: null }
  },
  amount: { type: Number, required: true },
  usagePurpose: { type: String, required: true, trim: true },
  evidenceCid: { type: String, required: true },
  evidencePhotos: { type: [disbursementEvidencePhotoSchema], default: [] },
  status: { type: String, required: true, index: true },
  approvals: { type: [approvalSchema], default: [] },
  rejection: { type: rejectionSchema, default: null },
  timeoutDeadline: { type: Date, default: null },
  payosTransferId: { type: String, default: null },
  payosTransferStatus: { type: String, default: null },
  payosTransferAttemptCount: { type: Number, default: 0 },
  payosTransferLastError: { type: String, default: null },
  transferIdempotencyKey: { type: String, default: null },
  creationTransactionHash: { type: String, default: null, index: true, sparse: true },
  transactionHash: { type: String, default: null },
  finalizeTransactionHash: { type: String, default: null },
  finalizeSubmittedTransactionHash: { type: String, default: null },
  finalizeClaimId: { type: String, default: null },
  finalizeClaimedAt: { type: Date, default: null },
  createdAt: { type: Date, required: true },
  updatedAt: { type: Date, required: true },
  expiredAt: { type: Date, default: null },
  expiryTransactionHash: { type: String, default: null },
  expiryConfirmedAt: { type: Date, default: null },
  expiryCheckedAt: { type: Date, default: null },
  completedAt: { type: Date, default: null }
});

/** Giới hạn số amount COMPLETED trả về trong summary để payload luôn được bounded. */
export const MAX_COMPLETED_DISBURSEMENT_AMOUNTS = 100;

// Index phục vụ query nhanh theo org và project
disbursementSchema.index({ organizationId: 1, projectId: 1 });
disbursementSchema.index({ projectId: 1, status: 1, createdAt: -1 });
disbursementSchema.index({ beneficiaryWalletAddress: 1 });
disbursementSchema.index({ status: 1, createdAt: -1 });
disbursementSchema.index({ status: 1, priorityRank: -1, createdAt: 1, requestId: 1 });
disbursementSchema.index({ status: 1, requestId: 1 });
disbursementSchema.index({ chainId: 1, executorAddress: 1, status: 1, expiryConfirmedAt: 1, expiryCheckedAt: 1, requestId: 1 });
disbursementSchema.index({ payosTransferId: 1 }, { sparse: true });
// Legacy/test records có thể chưa có id on-chain; uniqueness chỉ áp dụng khi request đã được materialize từ chain.
disbursementSchema.index({ chainId: 1, executorAddress: 1, onChainRequestId: 1 }, { unique: true, partialFilterExpression: { onChainRequestId: { $type: 'number' } } });

export const DisbursementMongoModel = mongoose.models?.Disbursement
  || mongoose.model<DisbursementRecord>('Disbursement', disbursementSchema);

const EXECUTOR_EXPIRY_RETRY_INTERVAL_MS = 60_000;

/** Nhận một ca hết hạn bằng CAS; timestamp vừa là lease ngắn vừa giúp ca lỗi nhường lượt. */
export async function claimExecutorExpiry(scope: { chainId: number; executorAddress: string }, now: Date): Promise<DisbursementRecord | null> {
  const retryBefore = new Date(now.getTime() - EXECUTOR_EXPIRY_RETRY_INTERVAL_MS);
  return DisbursementMongoModel.findOneAndUpdate({
    ...scope, status: 'EXPIRED', expiryConfirmedAt: null,
    $or: [{ expiryCheckedAt: null }, { expiryCheckedAt: { $lte: retryBefore } }]
  }, { $set: { expiryCheckedAt: now } }, { returnDocument: 'after', sort: { expiryCheckedAt: 1, requestId: 1 } })
    .lean<DisbursementRecord>().exec();
}

// ============ CRUD FUNCTIONS ============

/** Chuẩn hóa payload cập nhật. Mục đích: tránh ghi trùng updatedAt gây xung đột MongoDB. */
function buildDisbursementUpdatePayload(payload: Partial<DisbursementRecord>): Partial<DisbursementRecord> {
  const safePayload = { ...payload };
  delete safePayload.updatedAt;
  return {
    ...safePayload,
    updatedAt: new Date()
  };
}

/** Tìm bản ghi theo requestId. Mục đích: truy vấn chi tiết một yêu cầu giải ngân. */
export async function findDisbursementByRequestId(
  requestId: string,
  session?: ClientSession
): Promise<DisbursementRecord | null> {
  const query = DisbursementMongoModel.findOne({ requestId });
  if (session) query.session(session);
  return query.lean<DisbursementRecord>().exec();
}

/** Tìm nhiều bản ghi giải ngân theo requestId để tránh N+1 query khi render queue admin. */
export async function findDisbursementsByRequestIds(requestIds: string[]): Promise<DisbursementRecord[]> {
  const normalizedRequestIds = [...new Set(requestIds.map(requestId => String(requestId || '').trim()).filter(Boolean))];
  if (normalizedRequestIds.length === 0) {
    return [];
  }

  return DisbursementMongoModel.find({ requestId: { $in: normalizedRequestIds } })
    .lean<DisbursementRecord[]>()
    .exec();
}

/** Tìm bản ghi theo onChainRequestId để đồng bộ event blockchain với record off-chain. */
export async function findDisbursementByOnChainRequestId(onChainRequestId: number, session?: ClientSession): Promise<DisbursementRecord | null> {
  const query = DisbursementMongoModel.findOne({ onChainRequestId });
  if (session) query.session(session);
  return query.lean<DisbursementRecord>().exec();
}

/** Tìm bản ghi theo payosTransferId. Mục đích: xử lý callback hoặc đối soát transfer từ cổng thanh toán. */
export async function findDisbursementByPayosTransferId(payosTransferId: string): Promise<DisbursementRecord | null> {
  return DisbursementMongoModel.findOne({ payosTransferId }).lean<DisbursementRecord>().exec();
}

/** Tìm các yêu cầu giải ngân theo trạng thái. Mục đích: phục vụ dashboard ký duyệt. */
export async function findDisbursementsByStatus(status: DisbursementStatus): Promise<DisbursementRecord[]> {
  return DisbursementMongoModel.find({ status }).sort({ createdAt: -1 }).lean<DisbursementRecord[]>().exec();
}

/** Quét keyset khoản đang chi và Executor chờ xử lý; không tải toàn bộ lịch sử vào bộ nhớ. */
export async function findDisbursementsForTransferReconciliation(after: string | null, limit: number): Promise<DisbursementRecord[]> {
  return DisbursementMongoModel.find({
    ...(after ? { requestId: { $gt: after } } : {}),
    $or: [
      { status: 'EXECUTING' },
      { status: 'APPROVED', payosTransferStatus: 'PROCESSING' },
      { status: 'APPROVED', executorAddress: { $type: 'string' }, payosTransferStatus: { $in: ['MANUAL_REVIEW', 'FAILED'] } }
    ]
  }).sort({ requestId: 1 }).limit(Math.max(1, Math.min(100, limit))).maxTimeMS(5000).lean<DisbursementRecord[]>().exec();
}

/**
 * Hàm lấy danh sách yêu cầu giải ngân mới nhất.
 * Mục đích: cung cấp dữ liệu thật cho timeline và audit log trên dashboard admin.
 */
export async function findLatestDisbursements(limitCount: number): Promise<DisbursementRecord[]> {
  const normalizedLimitCount = Number.isFinite(limitCount)
    ? Math.max(1, Math.min(200, Math.floor(limitCount)))
    : 20;

  return DisbursementMongoModel.find({})
    .sort({ updatedAt: -1 })
    .limit(normalizedLimitCount)
    .lean<DisbursementRecord[]>()
    .exec();
}

/** Tìm các yêu cầu giải ngân theo projectId. Mục đích: xem lịch sử giải ngân dự án.
 * Giới hạn tối đa 1000 bản ghi mới nhất để tránh OOM/timeout khi project có lịch sử giải ngân lớn. */
export async function findDisbursementsByProjectId(
  projectId: string,
  limitCount: number = 1000
): Promise<DisbursementRecord[]> {
  const normalizedLimitCount = Number.isFinite(limitCount)
    ? Math.max(1, Math.min(1000, Math.floor(limitCount)))
    : 1000;

  return DisbursementMongoModel.find({ projectId })
    .sort({ createdAt: -1 })
    .limit(normalizedLimitCount)
    .lean<DisbursementRecord[]>()
    .exec();
}

/** Lấy batch PENDING nhỏ để saga recovery kiểm tra record nào thiếu committee case. */
export async function findPendingDisbursementsForCommitteeRecovery(limitCount: number): Promise<DisbursementRecord[]> {
  const limit = Number.isFinite(limitCount) ? Math.max(1, Math.min(100, Math.floor(limitCount))) : 25;
  return DisbursementMongoModel.find({ status: 'PENDING' })
    .sort({ createdAt: 1 })
    .limit(limit)
    .lean<DisbursementRecord[]>()
    .exec();
}

/** Lấy batch giải ngân theo project để portal Ủy ban không tạo truy vấn lặp cho từng hồ sơ. */
export async function findDisbursementsByProjectIds(projectIds: string[], limitPerProject: number = 200): Promise<DisbursementRecord[]> {
  const normalizedProjectIds = [...new Set(projectIds.map(projectId => String(projectId || '').trim()).filter(Boolean))];
  if (!normalizedProjectIds.length) return [];
  const normalizedLimit = Number.isFinite(limitPerProject) ? Math.max(1, Math.min(200, Math.floor(limitPerProject))) : 200;
  return DisbursementMongoModel.aggregate<DisbursementRecord>([
    { $match: { projectId: { $in: normalizedProjectIds } } },
    { $sort: { projectId: 1, createdAt: -1 } },
    { $group: { _id: '$projectId', items: { $push: '$$ROOT' } } },
    { $project: { items: { $slice: ['$items', normalizedLimit] } } },
    { $unwind: '$items' },
    { $replaceRoot: { newRoot: '$items' } }
  ]).exec();
}

/** Đếm yêu cầu giải ngân PENDING theo nhiều dự án bằng một aggregate để portal Ủy ban không tạo N+1 query. */
export async function countPendingDisbursementsByProjectIds(projectIds: string[]): Promise<Map<string, number>> {
  const normalizedProjectIds = [...new Set(projectIds.map(projectId => String(projectId || '').trim()).filter(Boolean))];
  if (normalizedProjectIds.length === 0) return new Map();
  const rows = await DisbursementMongoModel.aggregate<{ _id: string; count: number }>([
    { $match: { projectId: { $in: normalizedProjectIds }, status: 'PENDING' } },
    { $group: { _id: '$projectId', count: { $sum: 1 } } }
  ]).exec();
  return new Map(rows.map(row => [row._id, row.count]));
}

/** Lấy tối đa các khoản giải ngân COMPLETED gần nhất để giới hạn payload summary. */
export async function findCompletedDisbursementAmountsByProjectId(
  projectId: string,
  limitCount: number
): Promise<number[]> {
  const normalizedLimitCount = Number.isFinite(limitCount)
    ? Math.max(1, Math.min(MAX_COMPLETED_DISBURSEMENT_AMOUNTS, Math.floor(limitCount)))
    : MAX_COMPLETED_DISBURSEMENT_AMOUNTS;

  const records = await DisbursementMongoModel.find({ projectId, status: 'COMPLETED' })
    .sort({ createdAt: -1 })
    .limit(normalizedLimitCount)
    .select('amount')
    .lean<Array<Pick<DisbursementRecord, 'amount'>>>()
    .exec();

  return records.map(record => record.amount);
}

/** Tìm các yêu cầu giải ngân theo organizationId. Mục đích: trang quản lý của tổ chức. */
export async function findDisbursementsByOrganizationId(organizationId: string): Promise<DisbursementRecord[]> {
  return DisbursementMongoModel.find({ organizationId }).sort({ createdAt: -1 }).lean<DisbursementRecord[]>().exec();
}

/**
 * Tính tổng disbursement đã hoàn thành cho một project bằng aggregation query.
 * Mục đích: thay thế findDisbursementsByProjectId + filter trong verification.service
 * để tránh fetch toàn bộ disbursement records khi chỉ cần total và count.
 */
export async function getCompletedDisbursementSummaryByProjectId(
  projectId: string
): Promise<{ totalCompletedAmount: number; completedCount: number }> {
  const result = await DisbursementMongoModel.aggregate<{
    totalCompletedAmount: number;
    completedCount: number;
  }>([
    { $match: { projectId, status: 'COMPLETED' } },
    { $group: {
      _id: null,
      totalCompletedAmount: { $sum: '$amount' },
      completedCount: { $sum: 1 }
    }}
  ]).exec();

  if (!result.length) {
    return { totalCompletedAmount: 0, completedCount: 0 };
  }
  return {
    totalCompletedAmount: result[0]?.totalCompletedAmount ?? 0,
    completedCount: result[0]?.completedCount ?? 0
  };
}

/** Tìm yêu cầu PENDING theo beneficiary wallet. Mục đích: enforce chỉ 1 request pending mỗi beneficiary. */
export async function findPendingDisbursementByBeneficiary(beneficiaryWalletAddress: string): Promise<DisbursementRecord | null> {
  return DisbursementMongoModel.findOne({
    beneficiaryWalletAddress,
    status: 'PENDING'
  }).lean<DisbursementRecord>().exec();
}

/** Tạo mới bản ghi giải ngân. Mục đích: lưu yêu cầu rút tiền vào MongoDB. */
export async function createDisbursementRecord(record: DisbursementRecord, session?: ClientSession): Promise<DisbursementRecord> {
  /** Tạo bản ghi và đọc lại sau khi điểm được lưu trong cùng session. */
  const create = async (transactionSession?: ClientSession): Promise<DisbursementRecord> => {
    const created = await DisbursementMongoModel.create([record], transactionSession ? { session: transactionSession } : undefined);
    return created[0].toObject() as DisbursementRecord;
  };
  return record.status === 'PENDING' ? mutateDisbursementPriorityQueue(create, session) : create(session);
}

/** Upsert theo id request contract để event replay không tạo record giải ngân trùng. */
export async function upsertDisbursementRecordByOnChainRequestId(
  record: DisbursementRecord,
  session?: ClientSession
): Promise<{ record: DisbursementRecord; created: boolean }> {
  return mutateDisbursementPriorityQueue(async transactionSession => {
    const updateResult = await DisbursementMongoModel.updateOne(
      { onChainRequestId: record.onChainRequestId, chainId: record.chainId ?? null, executorAddress: record.executorAddress ?? null },
      { $setOnInsert: record },
      { upsert: true, ...(transactionSession ? { session: transactionSession } : {}) }
    ).exec();
    const persistedRecord = await findDisbursementByRequestId(record.requestId, transactionSession);
    if (!persistedRecord) throw new Error(`Không thể đọc lại disbursement on-chain requestId=${record.onChainRequestId}.`);
    return { record: persistedRecord, created: updateResult.upsertedCount === 1 };
  }, session);
}

/** Cập nhật bản ghi giải ngân theo requestId. Mục đích: cập nhật trạng thái và chữ ký. */
export async function updateDisbursementByRequestId(
  requestId: string,
  payload: Partial<DisbursementRecord>
): Promise<DisbursementRecord | null> {
  return updateDisbursementByRequestIdWithCondition(requestId, {}, payload);
}

/** Cập nhật bản ghi theo requestId và điều kiện. Mục đích: tạo lock idempotency khi xử lý auto-transfer. */
export async function updateDisbursementByRequestIdWithCondition(
  requestId: string,
  condition: Record<string, unknown>,
  payload: Partial<DisbursementRecord>,
  session?: ClientSession
): Promise<DisbursementRecord | null> {
  /** Cập nhật có điều kiện và truyền session xuống repository để giữ nguyên tính nguyên tử. */
  const update = async (transactionSession?: ClientSession): Promise<DisbursementRecord | null> => {
    const updated = await DisbursementMongoModel.findOneAndUpdate(
      { requestId, ...condition },
      { $set: buildDisbursementUpdatePayload(payload) },
      { returnDocument: 'after', ...(transactionSession ? { session: transactionSession } : {}) }
    ).exec();
    return updated ? (updated.toObject() as DisbursementRecord) : null;
  };
  return payload.status ? mutateDisbursementPriorityQueue(update, session) : update(session);
}

/** Đồng bộ đúng request bị hủy cùng giao dịch đóng dự án; cập nhật lại hàng đợi trong transaction. */
export async function rejectExecutorRequestAfterProjectClosure(scope: { projectId: string; chainId: number; executorAddress: string; onChainRequestId: number }): Promise<void> {
  await mutateDisbursementPriorityQueue(async session => {
    const record = await DisbursementMongoModel.findOne(scope).session(session || null).lean<DisbursementRecord>().exec();
    if (!record) throw new Error('Request đã bị hủy trên chain đang chờ materialize để đồng bộ.');
    if (record.status === 'REJECTED') return;
    const updated = await DisbursementMongoModel.updateOne({ ...scope, status: 'PENDING' }, { $set: { status: 'REJECTED', updatedAt: new Date() } }, { session }).exec();
    if (updated.modifiedCount !== 1) throw new Error('Trạng thái request không khớp event đóng dự án.');
  });
}

/** Ghi chữ ký worker một lần theo vai; điều kiện mảng bảo vệ khi nhiều instance worker cùng quét một request. */
export async function appendDisbursementApprovalIfRoleAbsent(
  requestId: string,
  approval: DisbursementRecord['approvals'][number],
  status: DisbursementStatus,
  requiredApprovals: number,
  timeoutDeadline: Date | null
): Promise<DisbursementRecord | null> {
  return mutateDisbursementPriorityQueue(async session => {
    const updated = await DisbursementMongoModel.findOneAndUpdate(
    { requestId, 'approvals.signerRole': { $ne: approval.signerRole } },
    {
      $push: { approvals: approval },
      $set: { status, requiredApprovals, timeoutDeadline, transactionHash: approval.transactionHash, updatedAt: new Date() }
    },
    { returnDocument: 'after', ...(session ? { session } : {}) }
  ).exec();
  return updated ? (updated.toObject() as DisbursementRecord) : null;
  });
}

/** Đếm số bản ghi theo trạng thái. Mục đích: thống kê dashboard. */
export async function countDisbursementsByStatus(status: DisbursementStatus): Promise<number> {
  return DisbursementMongoModel.countDocuments({ status }).exec();
}

/**
 * Tìm tất cả disbursements đang trong trạng thái MANUAL_REVIEW.
 * Mục đích: Socket.io polling bridge + A3 pending-review list.
 */
export async function findDisbursementsInManualReview(
  limitCount: number = 200,
  cursor?: { updatedAt: Date; requestId: string }
): Promise<DisbursementRecord[]> {
  const normalizedLimitCount = Number.isFinite(limitCount)
    ? Math.max(1, Math.min(500, Math.floor(limitCount)))
    : 200;
  const filter: Record<string, unknown> = { payosTransferStatus: 'MANUAL_REVIEW' };

  if (cursor) {
    filter['$or'] = [
      { updatedAt: { $lt: cursor.updatedAt } },
      { updatedAt: cursor.updatedAt, requestId: { $lt: cursor.requestId } }
    ];
  }

  return DisbursementMongoModel.find(filter)
    .sort({ updatedAt: -1, requestId: -1 })
    .limit(normalizedLimitCount)
    .lean<DisbursementRecord[]>()
    .exec();
}

/**
 * Tìm disbursements có payosTransferStatus === MANUAL_REVIEW và requestId không thuộc danh sách đã có trong queue.
 * Mục đích: A3 sync — tìm disbursements cần enqueue mà chưa có queue item.
 */
export async function findDisbursementsNeedingManualReview(
  excludeRequestIds: string[]
): Promise<DisbursementRecord[]> {
  const filter: Record<string, unknown> = { payosTransferStatus: 'MANUAL_REVIEW' };
  if (excludeRequestIds.length > 0) {
    filter['requestId'] = { $nin: excludeRequestIds };
  }
  return DisbursementMongoModel.find(filter)
    .sort({ updatedAt: -1 })
    .lean<DisbursementRecord[]>()
    .exec();
}
