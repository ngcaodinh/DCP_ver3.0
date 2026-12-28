import mongoose, { Schema, type ClientSession } from 'mongoose';

export type OperatingFeeReservationStatus = 'HELD' | 'SETTLED' | 'RELEASED';
export type OperatingFeeReservationOwnerKind = 'ORGANIZATION' | 'SYSTEM';

export interface OperatingFeeReservationRecord {
  reservationId: string;
  disbursementRequestId: string;
  ownerKind: OperatingFeeReservationOwnerKind;
  ownerId: string;
  treasuryAccountHash: string;
  reservedVnd: string;
  settledVnd: string;
  status: OperatingFeeReservationStatus;
  capEvidenceReference: string;
  capEvidenceHash: string;
  settlementEvidenceId: string | null;
  releaseEvidenceReference: string | null;
  releaseEvidenceHash: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface OperatingFeeReservationLockRecord {
  scopeKey: string;
  treasuryAccountHash: string;
  revision: number;
  updatedAt: Date;
}

const reservationSchema = new Schema<OperatingFeeReservationRecord>({
  reservationId: { type: String, required: true, unique: true, immutable: true },
  disbursementRequestId: { type: String, required: true, immutable: true },
  ownerKind: { type: String, required: true, enum: ['ORGANIZATION', 'SYSTEM'], immutable: true },
  ownerId: { type: String, required: true, immutable: true },
  treasuryAccountHash: { type: String, required: true, immutable: true },
  reservedVnd: { type: String, required: true, immutable: true },
  settledVnd: { type: String, required: true, default: '0' },
  status: { type: String, required: true, enum: ['HELD', 'SETTLED', 'RELEASED'] },
  capEvidenceReference: { type: String, required: true, immutable: true },
  capEvidenceHash: { type: String, required: true, immutable: true },
  // Chỉ service được gắn chứng từ khi chuyển HELD bằng CAS; immutable sẽ loại bỏ lần ghi đầu.
  settlementEvidenceId: { type: String, default: null },
  releaseEvidenceReference: { type: String, default: null },
  releaseEvidenceHash: { type: String, default: null },
  createdAt: { type: Date, required: true, immutable: true },
  updatedAt: { type: Date, required: true }
}, { collection: 'operating_fee_reservations', strict: 'throw' });
reservationSchema.index({ disbursementRequestId: 1, ownerKind: 1 }, { unique: true });
reservationSchema.index({ treasuryAccountHash: 1, status: 1, updatedAt: 1 });
// Phân trang số dư theo tài khoản không cần sắp xếp lại toàn bộ lịch sử mỗi trang.
reservationSchema.index({ treasuryAccountHash: 1, _id: 1 });
reservationSchema.index({ capEvidenceReference: 1 }, { unique: true });

const lockSchema = new Schema<OperatingFeeReservationLockRecord>({
  scopeKey: { type: String, required: true, unique: true, immutable: true },
  treasuryAccountHash: { type: String, required: true, immutable: true },
  revision: { type: Number, required: true, min: 0 },
  updatedAt: { type: Date, required: true }
}, { collection: 'operating_fee_reservation_locks', strict: 'throw' });

export const OperatingFeeReservationModel = mongoose.models.OperatingFeeReservation
  || mongoose.model<OperatingFeeReservationRecord>('OperatingFeeReservation', reservationSchema);
export const OperatingFeeReservationLockModel = mongoose.models.OperatingFeeReservationLock
  || mongoose.model<OperatingFeeReservationLockRecord>('OperatingFeeReservationLock', lockSchema);

/** Đọc reservation theo request/owner trong cùng transaction để kiểm tra retry an toàn. */
export async function findOperatingFeeReservation(
  disbursementRequestId: string,
  ownerKind: OperatingFeeReservationOwnerKind,
  session?: ClientSession
): Promise<OperatingFeeReservationRecord | null> {
  const query = OperatingFeeReservationModel.findOne({ disbursementRequestId, ownerKind });
  if (session) query.session(session);
  return query.lean<OperatingFeeReservationRecord>().exec();
}
