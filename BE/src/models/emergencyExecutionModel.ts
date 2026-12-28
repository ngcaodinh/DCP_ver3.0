import mongoose, { Schema, type ClientSession } from 'mongoose';

export interface EmergencyCancellationIntent {
  reason: string;
  reasonHash: string;
  requestedBy: string;
  requestedAt: Date;
  recoveryRequestedAt?: Date | null;
}

export interface EmergencyExecutionRecord {
  emergencyRequestId: string;
  chainId: number;
  vaultAddress: string;
  onChainRequestId: string;
  vendorRef: string;
  creationTransactionHash: string;
  approvalTransactionHash: string | null;
  payoutStartedAt: Date | null;
  payoutStatus: 'NOT_STARTED' | 'PROCESSING' | 'SUCCESS' | 'FAILED';
  providerTransactionId: string | null;
  finalizedTransactionHash: string | null;
  finalizationSubmittedHash?: string | null;
  evidenceLockId?: string | null;
  lastCheckedAt: Date;
  notifiedDrawKey?: string | null;
  cancellation?: EmergencyCancellationIntent | null;
  cancelledTransactionHash?: string | null;
}
const executionSchema = new Schema<EmergencyExecutionRecord>({
  emergencyRequestId: { type: String, required: true, unique: true },
  chainId: { type: Number, required: true }, vaultAddress: { type: String, required: true },
  onChainRequestId: { type: String, required: true }, vendorRef: { type: String, required: true },
  creationTransactionHash: { type: String, required: true }, approvalTransactionHash: { type: String, default: null },
  payoutStartedAt: { type: Date, default: null },
  payoutStatus: { type: String, enum: ['NOT_STARTED', 'PROCESSING', 'SUCCESS', 'FAILED'], default: 'NOT_STARTED' },
  providerTransactionId: { type: String, default: null }, finalizedTransactionHash: { type: String, default: null },
  finalizationSubmittedHash: { type: String, default: null, match: /^0x[\da-fA-F]{64}$/ },
  evidenceLockId: { type: String, default: null },
  lastCheckedAt: { type: Date, default: Date.now },
  notifiedDrawKey: { type: String, default: null },
  cancellation: { type: new Schema<EmergencyCancellationIntent>({
    reason: { type: String, required: true, minlength: 20, maxlength: 1000 },
    reasonHash: { type: String, required: true, match: /^0x[\da-f]{64}$/ },
    requestedBy: { type: String, required: true }, requestedAt: { type: Date, required: true },
    recoveryRequestedAt: { type: Date, default: null }
  }, { _id: false, strict: 'throw' }), default: null },
  cancelledTransactionHash: { type: String, default: null }
}, { timestamps: true, strict: 'throw' });
executionSchema.index({ chainId: 1, vaultAddress: 1, onChainRequestId: 1 }, { unique: true });
executionSchema.index({ finalizedTransactionHash: 1, payoutStatus: 1, lastCheckedAt: 1 });
executionSchema.index({ finalizedTransactionHash: 1, lastCheckedAt: 1, emergencyRequestId: 1 });
const ExecutionModel = mongoose.models?.EmergencyExecution || mongoose.model<EmergencyExecutionRecord>('EmergencyExecution', executionSchema);
// Reader đối soát dùng tên collection để đọc cùng atClusterTime, không nhận quyền ghi model.
export const EMERGENCY_EXECUTION_COLLECTION = ExecutionModel.collection.name;

/** Liên kết hồ sơ CERF đúng một lần với receipt on-chain đã xác minh. */
export async function bindEmergencyExecution(input: Pick<EmergencyExecutionRecord, 'emergencyRequestId' | 'chainId' | 'vaultAddress' | 'onChainRequestId' | 'vendorRef' | 'creationTransactionHash'>): Promise<EmergencyExecutionRecord> {
  const record = await ExecutionModel.findOneAndUpdate({ emergencyRequestId: input.emergencyRequestId }, { $setOnInsert: input }, { upsert: true, returnDocument: 'after' }).lean<EmergencyExecutionRecord>().exec();
  if (!record) throw new Error('Không thể liên kết hồ sơ CERF với blockchain.');
  return record;
}

/** Đọc liên kết bất biến giữa hồ sơ off-chain và Vault. */
export async function findEmergencyExecution(emergencyRequestId: string, session?: ClientSession): Promise<EmergencyExecutionRecord | null> {
  return ExecutionModel.findOne({ emergencyRequestId }).session(session ?? null).lean<EmergencyExecutionRecord>().exec();
}

/** Ghi kết quả đối soát nội bộ; phản hồi cũ không được hạ SUCCESS hoặc thay mã chi đã xác minh. */
export async function updateEmergencyExecution(emergencyRequestId: string, update: Partial<Pick<EmergencyExecutionRecord, 'approvalTransactionHash' | 'payoutStatus' | 'providerTransactionId' | 'finalizedTransactionHash' | 'notifiedDrawKey' | 'evidenceLockId'>>): Promise<void> {
  const isSuccessfulPayout = update.payoutStatus === 'SUCCESS';
  const result = await ExecutionModel.updateOne({ emergencyRequestId,
    ...(update.payoutStatus && !isSuccessfulPayout ? { payoutStatus: { $ne: 'SUCCESS' } } : {}),
    ...(isSuccessfulPayout && update.providerTransactionId ? { providerTransactionId: { $in: [null, update.providerTransactionId] } } : {})
  }, { $set: { ...update, lastCheckedAt: new Date() } }).exec();
  if (isSuccessfulPayout && result.matchedCount !== 1) throw new Error('Khoản chi CERF đã gắn mã ngân hàng khác hoặc không còn tồn tại; cần đối soát.');
}

/** Chỉ một worker được tạo lệnh đầu và phải thắng khóa hủy; claim đã lưu không tự giải phóng khi timeout. */
export async function claimEmergencyPayout(emergencyRequestId: string, session?: ClientSession): Promise<boolean> {
  const result = await ExecutionModel.updateOne({ emergencyRequestId, payoutStartedAt: null, payoutStatus: 'NOT_STARTED', cancellation: null, cancelledTransactionHash: null, finalizedTransactionHash: null, approvalTransactionHash: { $ne: null } }, { $set: { payoutStartedAt: new Date(), payoutStatus: 'PROCESSING' } }, { session }).exec();
  return result.modifiedCount === 1;
}

/** Lưu hash đã gửi trước khi chờ receipt; chỉ gắn đúng mã ngân hàng đã xác minh, không ghi đè lần gửi khác. */
export async function saveEmergencyFinalizationSubmission(emergencyRequestId: string, providerTransactionId: string, transactionHash: string): Promise<boolean> {
  const result = await ExecutionModel.updateOne({ emergencyRequestId, providerTransactionId, payoutStatus: 'SUCCESS',
    finalizedTransactionHash: null, finalizationSubmittedHash: { $in: [null, transactionHash] }
  }, { $set: { finalizationSubmittedHash: transactionHash } }, { runValidators: true }).exec();
  return result.matchedCount === 1;
}

/** Chỉ bỏ đúng hash có receipt revert đã xác minh; timeout/not-found không được giải phóng lần gửi. */
export async function clearFailedEmergencyFinalizationSubmission(emergencyRequestId: string, transactionHash: string): Promise<boolean> {
  const result = await ExecutionModel.updateOne({ emergencyRequestId, finalizedTransactionHash: null, finalizationSubmittedHash: transactionHash },
    { $set: { finalizationSubmittedHash: null } }).exec();
  return result.modifiedCount === 1;
}

/** Giữ ý định hủy trước dispatch; cùng CAS với worker nên không có khoảng trống vừa hủy vừa gửi tiền. */
export async function claimEmergencyCancellation(emergencyRequestId: string, cancellation: EmergencyCancellationIntent): Promise<boolean> {
  const result = await ExecutionModel.updateOne({ emergencyRequestId, payoutStartedAt: null, payoutStatus: 'NOT_STARTED',
    providerTransactionId: null, finalizedTransactionHash: null, cancelledTransactionHash: null,
    approvalTransactionHash: { $ne: null }, cancellation: null
  }, { $set: { cancellation, lastCheckedAt: new Date() } }, { runValidators: true }).exec();
  return result.modifiedCount === 1;
}

/** Chuyển một chiều sang recovery trong cùng khóa hủy; không mở lại quyền dispatch hoặc đổi lý do. */
export async function requestEmergencyCancellationRecovery(emergencyRequestId: string, reasonHash: string): Promise<boolean> {
  const result = await ExecutionModel.updateOne({ emergencyRequestId, 'cancellation.reasonHash': reasonHash,
    'cancellation.recoveryRequestedAt': null, payoutStartedAt: null, payoutStatus: 'NOT_STARTED',
    providerTransactionId: null, finalizedTransactionHash: null, cancelledTransactionHash: null
  }, { $set: { 'cancellation.recoveryRequestedAt': new Date(), lastCheckedAt: new Date() } }).exec();
  return result.modifiedCount === 1;
}

/** Chỉ đóng đúng ý định đã khóa sau receipt; retry cùng hash không làm phát sinh lần hủy khác. */
export async function confirmEmergencyCancellationRecord(emergencyRequestId: string, reasonHash: string, transactionHash: string): Promise<boolean> {
  const result = await ExecutionModel.updateOne({ emergencyRequestId, 'cancellation.reasonHash': reasonHash,
    payoutStartedAt: null, payoutStatus: 'NOT_STARTED', providerTransactionId: null, finalizedTransactionHash: null,
    cancelledTransactionHash: { $in: [null, transactionHash] }
  }, { $set: { cancelledTransactionHash: transactionHash, lastCheckedAt: new Date() } }).exec();
  return result.matchedCount === 1;
}

/** Quét hồ sơ chưa chốt kể cả FAILED; nhãn lỗi từ provider không phải bằng chứng hủy nghĩa vụ trên chain. */
export async function findEmergencyExecutionsForReconciliation(): Promise<EmergencyExecutionRecord[]> {
  return ExecutionModel.find({ approvalTransactionHash: { $ne: null }, finalizedTransactionHash: null, cancelledTransactionHash: null }).sort({ lastCheckedAt: 1, emergencyRequestId: 1 }).limit(25).lean<EmergencyExecutionRecord[]>().exec();
}

/** Quét có giới hạn các hồ sơ chờ bốc/ký để worker gửi email đúng ba người sau event draw đã xác nhận. */
export async function findEmergencyExecutionsAwaitingSignatures(): Promise<EmergencyExecutionRecord[]> {
  return ExecutionModel.find({ approvalTransactionHash: null, finalizedTransactionHash: null }).sort({ lastCheckedAt: 1, emergencyRequestId: 1 }).limit(25).lean<EmergencyExecutionRecord[]>().exec();
}
