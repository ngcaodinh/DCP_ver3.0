import mongoose, { Schema } from 'mongoose';
import type { PdfSigningMode, SignerRole } from '../services/signing/pdfSigningProvider.types';

export type SigningBatchStatus = 'WAITING_CONFIRM' | 'APPLYING' | 'COMPLETED' | 'PARTIAL' | 'FAILED';

export interface SigningBatchRecord {
  batchId: string;
  signerRole: SignerRole;
  signerKey: string;
  /** Khóa lease chỉ tồn tại khi batch còn hoạt động để MongoDB bảo vệ một signer-một batch. */
  activeSignerKey?: string;
  createdByUserId: string;
  certificateIds: string[];
  requestedCount: number;
  signedCount: number;
  failedCount: number;
  status: SigningBatchStatus;
  providerMode: PdfSigningMode;
  vnptTranCode?: string;
  certSubject?: string;
  startedAt: Date;
  confirmDeadlineAt: Date;
  finishedAt?: Date;
  lastErrorCode?: string;
  createdAt: Date;
  updatedAt: Date;
}

/** Dữ liệu cần có trước khi Mongoose tự gắn timestamps cho batch mới. */
export interface CreateSigningBatchInput extends Omit<SigningBatchRecord, 'createdAt' | 'updatedAt'> {}

const signingBatchSchema = new Schema<SigningBatchRecord>({
  batchId: { type: String, required: true, unique: true },
  signerRole: { type: String, required: true, enum: ['FUND_ISSUER', 'IMPLEMENTING_ORG'] },
  signerKey: { type: String, required: true, index: true },
  activeSignerKey: { type: String, required: false, sparse: true },
  createdByUserId: { type: String, required: true },
  certificateIds: { type: [String], required: true },
  requestedCount: { type: Number, required: true },
  signedCount: { type: Number, required: true, default: 0 },
  failedCount: { type: Number, required: true, default: 0 },
  status: { type: String, required: true, enum: ['WAITING_CONFIRM', 'APPLYING', 'COMPLETED', 'PARTIAL', 'FAILED'] },
  providerMode: { type: String, required: true, enum: ['DEMO', 'PRODUCTION'] },
  vnptTranCode: String,
  certSubject: String,
  startedAt: { type: Date, required: true },
  confirmDeadlineAt: { type: Date, required: true },
  finishedAt: Date,
  lastErrorCode: String
}, { timestamps: true, versionKey: false });

// Mỗi batch active giữ lease theo signerKey; batch terminal sẽ unset lease trong repository.
signingBatchSchema.index({ activeSignerKey: 1 }, { unique: true, sparse: true, name: 'uniq_active_signing_batch_by_signer' });
signingBatchSchema.index({ status: 1, confirmDeadlineAt: 1 }, { name: 'signing_batch_timeout' });

export const SigningBatchMongoModel = mongoose.models.SigningBatch || mongoose.model<SigningBatchRecord>('SigningBatch', signingBatchSchema);
