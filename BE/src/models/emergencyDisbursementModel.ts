import mongoose, { Schema, type ClientSession } from 'mongoose';
import { projectChallengeEvidencePhotoSchema, type ProjectChallengeEvidencePhoto } from './projectChallengeModel';
import type { CerfLifeSavingCategory } from '../constants/cerfPolicy';
import { CERF_LIFE_SAVING_CATEGORIES } from '../constants/cerfPolicy';
import type { GdacsDisasterEvidence } from '../services/gdacsDisaster.service';

/** Trạng thái hồ sơ CERF trước và sau khi nhận event thanh toán on-chain/PayOS. */
export type EmergencyDisbursementStatus = 'PENDING_APPROVAL' | 'APPROVED' | 'PAID' | 'POST_AUDIT_SUBMITTED' | 'REJECTED' | 'CANCELLED';

/** Vụ hậu kiểm Luồng 4 gắn với khóa thật; mã hồ sơ CERF cũng là mã vụ để tránh tạo hồ sơ trùng. */
export interface EmergencyPostAuditEscalation {
  openedAt: Date;
  observedBlock: number;
  chainId: number;
  executorAddress: string;
  lockId: string;
}

/** Căn cứ đề nghị ngoại lệ; lỗi nguồn do server ghi nhận, chưa đồng nghĩa đã đủ chữ ký. */
export interface EmergencyGdacsException {
  reason: string;
  disasterFromAt: Date;
  outageObservedAt: Date;
  geofenceHash: string;
  vendorRef: string;
}

/** Hồ sơ CERF giữ nguồn thật hoặc ngoại lệ, không đưa tài khoản ngân hàng vào response công khai. */
export interface EmergencyDisbursementRecord {
  emergencyRequestId: string;
  projectId: string;
  createdBy: string;
  vendorId: string;
  amount: number;
  timeCriticalAt: Date;
  timeCriticalBasis: string;
  category: CerfLifeSavingCategory;
  vndmsAttestationId: string;
  vndmsPublicationUrl: string;
  vndmsEvidenceCid: string;
  vndmsAttachedBy: string;
  gdacsEvidence: GdacsDisasterEvidence | null;
  gdacsException?: EmergencyGdacsException | null;
  status: EmergencyDisbursementStatus;
  postAuditDeadline: Date | null;
  paidAt: Date | null;
  postAuditEvidenceCids: string[];
  postAuditPhotos?: ProjectChallengeEvidencePhoto[];
  postAuditNote?: string;
  postAuditEscalation?: EmergencyPostAuditEscalation | null;
  postAuditCheckedAt?: Date | null;
  postAuditClearedAt?: Date | null;
  postAuditNotifiedKey?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const gdacsEvidenceSchema = new Schema<GdacsDisasterEvidence>({
  eventType: { type: String, required: true },
  eventId: { type: String, required: true },
  episodeId: { type: String, required: true },
  alertLevel: { type: String, default: null },
  source: { type: String, default: null },
  fromAt: { type: Date }, toAt: { type: Date }, verifiedAt: { type: Date },
  geometrySha256: { type: String, match: /^[a-f0-9]{64}$/ }
}, { _id: false, strict: 'throw' });

const emergencyDisbursementSchema = new Schema<EmergencyDisbursementRecord>({
  emergencyRequestId: { type: String, required: true, unique: true },
  projectId: { type: String, required: true, index: true },
  createdBy: { type: String, required: true, index: true },
  vendorId: { type: String, required: true, index: true },
  amount: { type: Number, required: true, min: 1 },
  timeCriticalAt: { type: Date, required: true },
  timeCriticalBasis: { type: String, required: true, trim: true },
  category: { type: String, required: true, enum: CERF_LIFE_SAVING_CATEGORIES },
  vndmsAttestationId: { type: String, required: true, unique: true, index: true },
  vndmsPublicationUrl: { type: String, required: true, trim: true },
  vndmsEvidenceCid: { type: String, required: true, trim: true },
  vndmsAttachedBy: { type: String, required: true, trim: true },
  gdacsEvidence: { type: gdacsEvidenceSchema, default: null },
  gdacsException: { type: new Schema<EmergencyGdacsException>({
    reason: { type: String, required: true, minlength: 20, maxlength: 2000 }, disasterFromAt: { type: Date, required: true },
    outageObservedAt: { type: Date, required: true }, geofenceHash: { type: String, required: true }, vendorRef: { type: String, required: true }
  }, { _id: false, strict: 'throw' }), default: null },
  status: { type: String, required: true, enum: ['PENDING_APPROVAL', 'APPROVED', 'PAID', 'POST_AUDIT_SUBMITTED', 'REJECTED', 'CANCELLED'], index: true },
  postAuditDeadline: { type: Date, default: null, index: true },
  paidAt: { type: Date, default: null },
  postAuditEvidenceCids: { type: [String], default: [] },
  postAuditPhotos: { type: [projectChallengeEvidencePhotoSchema], default: [] },
  postAuditNote: { type: String, trim: true, maxlength: 2000, default: '' },
  postAuditEscalation: { type: new Schema<EmergencyPostAuditEscalation>({
    openedAt: { type: Date, required: true }, observedBlock: { type: Number, required: true },
    chainId: { type: Number, required: true }, executorAddress: { type: String, required: true }, lockId: { type: String, required: true }
  }, { _id: false, strict: 'throw' }), default: null },
  postAuditCheckedAt: { type: Date, default: null },
  postAuditClearedAt: { type: Date, default: null },
  postAuditNotifiedKey: { type: String, default: null }
}, { timestamps: true });

emergencyDisbursementSchema.index({ projectId: 1, status: 1, createdAt: -1 });
emergencyDisbursementSchema.index({ createdBy: 1, status: 1, postAuditDeadline: 1 });
emergencyDisbursementSchema.index({ postAuditClearedAt: 1, postAuditCheckedAt: 1, emergencyRequestId: 1, status: 1, postAuditDeadline: 1 });
emergencyDisbursementSchema.index({ 'postAuditPhotos.fieldSessionReservationId': 1 }, { sparse: true });

/** Mỗi hồ sơ chỉ có bằng chứng GDACS thật hoặc đề nghị ngoại lệ, không được thiếu cả hai hay gắn lẫn. */
emergencyDisbursementSchema.pre('validate', function validateDisasterEvidence() {
  if (Boolean(this.gdacsEvidence) === Boolean(this.gdacsException)) this.invalidate('gdacsEvidence', 'Cần đúng một nguồn GDACS hoặc ngoại lệ có căn cứ.');
});

export const EmergencyDisbursementMongoModel = mongoose.models?.EmergencyDisbursement
  || mongoose.model<EmergencyDisbursementRecord>('EmergencyDisbursement', emergencyDisbursementSchema, 'emergency_disbursements');

/** Danh sách có phân trang và projection tối thiểu; tổ chức chỉ được truyền filter của chính mình từ service. */
export async function listEmergencyDisbursements(createdBy: string | null, page: number): Promise<Array<Pick<EmergencyDisbursementRecord, 'emergencyRequestId' | 'projectId' | 'amount' | 'category' | 'status' | 'createdAt' | 'timeCriticalAt'>>> {
  return EmergencyDisbursementMongoModel.find(createdBy ? { createdBy } : {}).select('emergencyRequestId projectId amount category status createdAt timeCriticalAt -_id').sort({ createdAt: -1, emergencyRequestId: 1 }).skip((page - 1) * 25).limit(25).lean().exec();
}

/** Lưu hồ sơ CERF đã qua toàn bộ cổng off-chain, chờ ba chữ ký MetaMask ở contract Vault. */
export async function createEmergencyDisbursement(record: Omit<EmergencyDisbursementRecord, 'createdAt' | 'updatedAt'>): Promise<EmergencyDisbursementRecord> {
  const created = await EmergencyDisbursementMongoModel.create(record);
  return created.toObject() as EmergencyDisbursementRecord;
}

/** Ghi thời điểm chi và hạn hậu kiểm bằng CAS để event/retry PayOS không ghi đè thời điểm thanh toán đầu tiên. */
export async function markEmergencyDisbursementPaid(
  emergencyRequestId: string,
  paidAt: Date,
  postAuditDeadline: Date
): Promise<EmergencyDisbursementRecord | null> {
  const updated = await EmergencyDisbursementMongoModel.findOneAndUpdate(
    { emergencyRequestId, status: { $in: ['PENDING_APPROVAL', 'APPROVED'] }, paidAt: null },
    { $set: { status: 'PAID', paidAt, postAuditDeadline } },
    { returnDocument: 'after' }
  ).exec();
  return updated ? updated.toObject() as EmergencyDisbursementRecord : null;
}

/** Cập nhật nhãn danh sách sau receipt hủy; retry phục hồi nhãn mà không ghi đè hồ sơ đã chi. */
export async function markEmergencyDisbursementCancelled(emergencyRequestId: string): Promise<void> {
  await EmergencyDisbursementMongoModel.updateOne({ emergencyRequestId, status: { $in: ['PENDING_APPROVAL', 'APPROVED'] }, paidAt: null },
    { $set: { status: 'CANCELLED' } }).exec();
}

/** Đọc hồ sơ CERF theo mã opaque để service áp IDOR check trước khi nhận chứng từ hậu kiểm. */
export async function findEmergencyDisbursementById(emergencyRequestId: string): Promise<EmergencyDisbursementRecord | null> {
  const record = await EmergencyDisbursementMongoModel.findOne({ emergencyRequestId }).lean<EmergencyDisbursementRecord>().exec();
  return record || null;
}

/** Kiểm hạn hậu kiểm theo tổ chức để không né nghĩa vụ bằng cách mở CERF cho dự án khác. */
export async function hasOverdueEmergencyPostAudit(createdBy: string, now: Date = new Date()): Promise<boolean> {
  return Boolean(await EmergencyDisbursementMongoModel.exists({ createdBy, status: 'PAID', postAuditDeadline: { $lt: now } }));
}

/** Chốt ảnh và giải trình hậu kiểm cùng transaction registry/job; chỉ tiếp nhận một lần sau PAID. */
export async function submitEmergencyDisbursementPostAudit(
  emergencyRequestId: string,
  evidence: { postAuditEvidenceCids: string[]; postAuditPhotos: ProjectChallengeEvidencePhoto[]; postAuditNote: string },
  session?: ClientSession
): Promise<EmergencyDisbursementRecord | null> {
  const updated = await EmergencyDisbursementMongoModel.findOneAndUpdate(
    { emergencyRequestId, status: 'PAID' },
    { $set: { status: 'POST_AUDIT_SUBMITTED', ...evidence } },
    { returnDocument: 'after', session }
  ).exec();
  return updated ? updated.toObject() as EmergencyDisbursementRecord : null;
}

/** Quét luân phiên tối đa 25 hồ sơ quá hạn chưa xác nhận gỡ khóa, kể cả đã nộp ảnh nhưng chưa được duyệt. */
export async function findEmergencyPostAuditsForEscalation(now: Date): Promise<EmergencyDisbursementRecord[]> {
  return EmergencyDisbursementMongoModel.find({ status: { $in: ['PAID', 'POST_AUDIT_SUBMITTED'] },
    postAuditDeadline: { $lt: now }, postAuditClearedAt: null
  }).sort({ postAuditCheckedAt: 1, emergencyRequestId: 1 }).limit(25).lean<EmergencyDisbursementRecord[]>().exec();
}

/** Ghi lượt kiểm trước RPC để một hồ sơ lỗi không chiếm mãi đầu hàng đợi. */
export async function touchEmergencyPostAuditCheck(emergencyRequestId: string): Promise<void> {
  await EmergencyDisbursementMongoModel.updateOne({ emergencyRequestId }, { $set: { postAuditCheckedAt: new Date() } }).exec();
}

/** Mở vụ hậu kiểm một lần; không đổi nội dung vụ hoặc mở lại khóa đã xác nhận gỡ. */
export async function openEmergencyPostAuditEscalation(emergencyRequestId: string, escalation: EmergencyPostAuditEscalation): Promise<EmergencyDisbursementRecord | null> {
  await EmergencyDisbursementMongoModel.updateOne({ emergencyRequestId, status: { $in: ['PAID', 'POST_AUDIT_SUBMITTED'] },
    postAuditClearedAt: null, postAuditEscalation: null
  }, { $set: { postAuditEscalation: escalation } }).exec();
  return findEmergencyDisbursementById(emergencyRequestId);
}

/** Đóng theo trạng thái khóa tại block đã xác nhận; không sửa khoản chi hoặc trạng thái ảnh đã nộp. */
export async function markEmergencyPostAuditCleared(emergencyRequestId: string, clearedAt: Date): Promise<void> {
  await EmergencyDisbursementMongoModel.updateOne({ emergencyRequestId, postAuditClearedAt: null }, { $set: { postAuditClearedAt: clearedAt } }).exec();
}

/** Chỉ đánh đã thông báo sau khi cả năm notification được lưu; retry giữ khóa của từng người. */
export async function markEmergencyPostAuditNotified(emergencyRequestId: string, notifiedKey: string): Promise<void> {
  await EmergencyDisbursementMongoModel.updateOne({ emergencyRequestId, postAuditClearedAt: null }, { $set: { postAuditNotifiedKey: notifiedKey } }).exec();
}
