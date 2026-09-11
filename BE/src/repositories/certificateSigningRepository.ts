import { DonationCertificateMongoModel, type DonationCertificateRecord, type SigningStatus } from '../models/donationCertificateModel';
import { SigningBatchMongoModel, type CreateSigningBatchInput, type SigningBatchRecord, type SigningBatchStatus } from '../models/signingBatchModel';
import type { SignerRole } from '../services/signing/pdfSigningProvider.types';

type SignerField = 'fundIssuer' | 'implementingOrg';
const ACTIVE_BATCH_STATUSES: SigningBatchStatus[] = ['WAITING_CONFIRM', 'APPLYING'];
const TERMINAL_BATCH_STATUSES: SigningBatchStatus[] = ['COMPLETED', 'PARTIAL', 'FAILED'];
const NON_RETRYABLE_SIGNING_ERRORS = new Set(['BAD_REQUEST', 'SP_CREDENTIAL_INVALID', 'CREDENTIAL_STATUS_INVALID', 'CREDENTIAL_NO_RESULT', 'CREDENTIAL_NO_ENTRY_MATCH_SERIAL', 'CREDENTIAL_NOT_MATCH_IDENTITY', 'SIGNING_CREDENTIAL_MISSING', 'VNPT_PROVIDER_NOT_CONFIGURED', 'PRODUCTION_SIGNING_NOT_SUPPORTED']);

function signerField(role: SignerRole): SignerField { return role === 'FUND_ISSUER' ? 'fundIssuer' : 'implementingOrg'; }

function signableQuery(role: SignerRole, signerKey: string): Record<string, unknown> {
  const field = signerField(role);
  return {
    issuanceStatus: 'ISSUED',
    [`signatures.${field}.status`]: { $in: ['PENDING_SIGNATURE', 'SIGN_FAILED'] },
    ...(role === 'IMPLEMENTING_ORG' ? { implementingOrganizationId: signerKey, 'signatures.fundIssuer.status': 'SIGNED' } : {})
  };
}

/** Đọc hàng đợi đã lọc theo chủ thể ký; organization không thể nhìn chéo dữ liệu của nhau. */
export async function findSignableDonationCertificates(role: SignerRole, signerKey: string, limit: number): Promise<DonationCertificateRecord[]> {
  return DonationCertificateMongoModel.find(signableQuery(role, signerKey)).sort({ issuedAt: 1, certificateId: 1 }).limit(limit).lean<DonationCertificateRecord[]>().exec();
}

/** Đọc chính xác tập ID được chọn để chứng từ hợp lệ ngoài trang đầu vẫn ký được. */
export async function findSignableDonationCertificatesByIds(role: SignerRole, signerKey: string, certificateIds: string[]): Promise<DonationCertificateRecord[]> {
  return DonationCertificateMongoModel.find({ ...signableQuery(role, signerKey), certificateId: { $in: certificateIds } }).lean<DonationCertificateRecord[]>().exec();
}

/** Claim CAS từng chứng từ để hai batch không thể cùng ký một tài liệu. */
export async function claimDonationCertificateForSigning(input: { certificateId: string; role: SignerRole; signerKey: string; batchId: string; signedByUserId: string; attemptedAt: Date }): Promise<DonationCertificateRecord | null> {
  const field = signerField(input.role);
  return DonationCertificateMongoModel.findOneAndUpdate(
    { certificateId: input.certificateId, ...signableQuery(input.role, input.signerKey) },
    {
      $set: {
        [`signatures.${field}.status`]: 'SIGNING',
        [`signatures.${field}.signerKey`]: input.signerKey,
        [`signatures.${field}.batchId`]: input.batchId,
        [`signatures.${field}.signedByUserId`]: input.signedByUserId,
        [`signatures.${field}.lastAttemptAt`]: input.attemptedAt,
        [`signatures.${field}.lastErrorCode`]: undefined
      },
      $inc: { [`signatures.${field}.attemptCount`]: 1 }
    },
    { new: true }
  ).lean<DonationCertificateRecord>().exec();
}

/** Commit SIGNED chỉ sau khi bytes PDF đã nằm trong immutable store. */
export async function markDonationCertificateSignerSigned(input: { certificateId: string; role: SignerRole; batchId: string; signedAt: Date; certSubject: string; tsaUsed: boolean; padesLevel: 'B-B' | 'B-T' | 'B-LT'; providerMode: 'DEMO' | 'PRODUCTION'; finalPdf?: { storageKey: string; sha256: string; fullySignedAt: Date } }): Promise<DonationCertificateRecord | null> {
  const field = signerField(input.role);
  const set: Record<string, unknown> = {
    [`signatures.${field}.status`]: 'SIGNED',
    [`signatures.${field}.signedAt`]: input.signedAt,
    [`signatures.${field}.certSubject`]: input.certSubject,
    [`signatures.${field}.tsaUsed`]: input.tsaUsed,
    [`signatures.${field}.lastErrorCode`]: undefined,
    'signatures.padesLevel': input.padesLevel,
    'signatures.providerMode': input.providerMode
  };
  if (input.finalPdf) Object.assign(set, {
    'signatures.pdfStorageKey': input.finalPdf.storageKey,
    'signatures.pdfSha256': input.finalPdf.sha256,
    'signatures.fullySignedAt': input.finalPdf.fullySignedAt
  });
  return DonationCertificateMongoModel.findOneAndUpdate(
    { certificateId: input.certificateId, [`signatures.${field}.status`]: 'SIGNING', [`signatures.${field}.batchId`]: input.batchId },
    { $set: set },
    { new: true }
  ).lean<DonationCertificateRecord>().exec();
}

/** Hoàn nguyên claim lỗi; lỗi hạ tầng vẫn quay lại queue để operator có thể ký lại sau khi phục hồi. */
export async function releaseDonationCertificateSigningClaim(input: { certificateId: string; role: SignerRole; batchId: string; errorCode: string }): Promise<DonationCertificateRecord | null> {
  const field = signerField(input.role);
  const record = await DonationCertificateMongoModel.findOne({ certificateId: input.certificateId, [`signatures.${field}.status`]: 'SIGNING', [`signatures.${field}.batchId`]: input.batchId }).lean<DonationCertificateRecord>().exec();
  if (!record) return null;
  const nextStatus: SigningStatus = NON_RETRYABLE_SIGNING_ERRORS.has(input.errorCode) ? 'SIGN_FAILED' : 'PENDING_SIGNATURE';
  return DonationCertificateMongoModel.findOneAndUpdate(
    { certificateId: input.certificateId, [`signatures.${field}.status`]: 'SIGNING', [`signatures.${field}.batchId`]: input.batchId },
    { $set: { [`signatures.${field}.status`]: nextStatus, [`signatures.${field}.lastErrorCode`]: input.errorCode } },
    { new: true }
  ).lean<DonationCertificateRecord>().exec();
}

/** Tạo batch và lease signer nguyên tử; null biểu thị request khác đã giữ lease trước. */
export async function createSigningBatch(record: CreateSigningBatchInput): Promise<SigningBatchRecord | null> {
  try {
    const created = await SigningBatchMongoModel.create({ ...record, activeSignerKey: record.signerKey });
    return created.toObject() as SigningBatchRecord;
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 11_000) return null;
    throw error;
  }
}

export async function findSigningBatchById(batchId: string): Promise<SigningBatchRecord | null> {
  return SigningBatchMongoModel.findOne({ batchId }).lean<SigningBatchRecord>().exec();
}

export async function findActiveSigningBatchBySigner(signerKey: string): Promise<SigningBatchRecord | null> {
  return SigningBatchMongoModel.findOne({ activeSignerKey: signerKey, status: { $in: ACTIVE_BATCH_STATUSES } }).lean<SigningBatchRecord>().exec();
}

/** Cập nhật batch và giải phóng lease signer ngay khi batch đạt trạng thái terminal. */
export async function updateSigningBatch(batchId: string, patch: Partial<Pick<SigningBatchRecord, 'status' | 'signedCount' | 'failedCount' | 'finishedAt' | 'lastErrorCode' | 'certSubject' | 'vnptTranCode'>>): Promise<SigningBatchRecord | null> {
  const update: { $set: typeof patch; $unset?: Record<string, 1> } = { $set: patch };
  if (patch.status && TERMINAL_BATCH_STATUSES.includes(patch.status)) update.$unset = { activeSignerKey: 1 };
  return SigningBatchMongoModel.findOneAndUpdate({ batchId }, update, { new: true }).lean<SigningBatchRecord>().exec();
}

/** Đọc các certificate còn claim sau thời hạn để worker reconciliation hoàn nguyên an toàn. */
export async function findStaleSigningClaims(before: Date, limit: number): Promise<DonationCertificateRecord[]> {
  return DonationCertificateMongoModel.find({
    $or: [
      { 'signatures.fundIssuer.status': 'SIGNING', 'signatures.fundIssuer.lastAttemptAt': { $lte: before } },
      { 'signatures.implementingOrg.status': 'SIGNING', 'signatures.implementingOrg.lastAttemptAt': { $lte: before } }
    ]
  }).sort({ issuedAt: 1, certificateId: 1 }).limit(limit).lean<DonationCertificateRecord[]>().exec();
}

/** Đọc batch active để worker khôi phục job Redis bị mất sau khi process restart. */
export async function findActiveSigningBatches(limit: number): Promise<SigningBatchRecord[]> {
  return SigningBatchMongoModel.find({ status: { $in: ACTIVE_BATCH_STATUSES } }).sort({ startedAt: 1, batchId: 1 }).limit(limit).lean<SigningBatchRecord[]>().exec();
}

/** Đọc chứng từ đang thuộc batch để service không truy vấn trực tiếp model và giữ CAS tại repository. */
export async function findClaimedDonationCertificates(batch: SigningBatchRecord): Promise<DonationCertificateRecord[]> {
  const field = signerField(batch.signerRole);
  return DonationCertificateMongoModel.find({ certificateId: { $in: batch.certificateIds }, issuanceStatus: 'ISSUED', [`signatures.${field}.status`]: 'SIGNING', [`signatures.${field}.batchId`]: batch.batchId }).lean<DonationCertificateRecord[]>().exec();
}

export async function findSigningBatches(signerKey: string, limit: number): Promise<SigningBatchRecord[]> {
  return SigningBatchMongoModel.find({ signerKey }).sort({ startedAt: -1, batchId: -1 }).limit(limit).lean<SigningBatchRecord[]>().exec();
}
