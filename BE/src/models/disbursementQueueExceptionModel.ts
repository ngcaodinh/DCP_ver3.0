import mongoose, { Schema } from 'mongoose';

export interface DisbursementQueueExceptionRecord {
  exceptionId: string;
  requestId: string;
  actorUserId: string;
  actorRole: string;
  reason: string;
  month: string;
  createdAt: Date;
  bypassedCount: number;
}
const exceptionSchema = new Schema<DisbursementQueueExceptionRecord>({
  exceptionId: { type: String, required: true, unique: true }, requestId: { type: String, required: true, unique: true },
  actorUserId: { type: String, required: true }, actorRole: { type: String, required: true }, reason: { type: String, required: true, maxlength: 1000 },
  month: { type: String, required: true }, createdAt: { type: Date, required: true }, bypassedCount: { type: Number, required: true, min: 1 }
}, { collection: 'disbursement_queue_exceptions', strict: 'throw' });
exceptionSchema.index({ createdAt: -1, exceptionId: 1 });

/** Ngoại lệ đã công bố chỉ được thêm mới; endpoint không có đường chỉnh sửa lý do. */
function rejectExceptionMutation(): never { throw new Error('Bản ghi ngoại lệ hàng đợi là bất biến.'); }
exceptionSchema.pre('updateOne', rejectExceptionMutation);
exceptionSchema.pre('updateMany', rejectExceptionMutation);
exceptionSchema.pre('findOneAndUpdate', rejectExceptionMutation);
export const DisbursementQueueExceptionModel = mongoose.models?.DisbursementQueueException
  || mongoose.model<DisbursementQueueExceptionRecord>('DisbursementQueueException', exceptionSchema);

const bypassSchema = new Schema({ exceptionId: { type: String, required: true }, requestId: { type: String, required: true }, priorityRank: { type: Number, required: true } }, { collection: 'disbursement_queue_bypasses', strict: 'throw' });
bypassSchema.index({ exceptionId: 1, requestId: 1 }, { unique: true });
bypassSchema.pre('updateOne', rejectExceptionMutation);
bypassSchema.pre('updateMany', rejectExceptionMutation);
bypassSchema.pre('findOneAndUpdate', rejectExceptionMutation);
export const DisbursementQueueBypassModel = mongoose.models?.DisbursementQueueBypass || mongoose.model('DisbursementQueueBypass', bypassSchema);

const quotaSchema = new Schema({ _id: { type: String }, used: { type: Number, default: 0, min: 0, max: 2 } }, { collection: 'disbursement_queue_exception_quotas' });
export const DisbursementQueueExceptionQuotaModel = mongoose.models?.DisbursementQueueExceptionQuota || mongoose.model('DisbursementQueueExceptionQuota', quotaSchema);
