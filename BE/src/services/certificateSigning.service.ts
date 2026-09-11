import crypto from 'crypto';
import { getPdfSigningConfig } from '../config/pdfSigningConfig';
import type { DonationCertificateRecord } from '../models/donationCertificateModel';
import type { SigningBatchRecord } from '../models/signingBatchModel';
import { claimDonationCertificateForSigning, createSigningBatch, findActiveSigningBatches, findActiveSigningBatchBySigner, findClaimedDonationCertificates, findSignableDonationCertificates, findSignableDonationCertificatesByIds, findSigningBatchById, findSigningBatches, findStaleSigningClaims, markDonationCertificateSignerSigned, releaseDonationCertificateSigningClaim, updateSigningBatch } from '../repositories/certificateSigningRepository';
import { enqueueDonationCertificateJob } from '../queues/donationCertificateQueue';
import { renderDonationCertificatePdf } from './donationCertificatePdf.service';
import { isCertificateReleasable } from './signing/certificateRelease.service';
import { createPdfSigningProvider } from './signing/pdfSigningProvider.factory';
import type { SignerRole, SigningDocument, SigningOutcome } from './signing/pdfSigningProvider.types';
import { signedPdfStore, type SignedPdfArtifactMetadata } from './signing/signedPdfStore';

export class CertificateSigningError extends Error {
  public constructor(public readonly code: 'SIGNING_DISABLED' | 'SIGNING_BATCH_IN_PROGRESS' | 'EMPTY_QUEUE' | 'BATCH_TOO_LARGE' | 'CERTIFICATE_NOT_SIGNABLE' | 'SIGNING_CREDENTIAL_MISSING' | 'PRODUCTION_SIGNING_NOT_SUPPORTED', message?: string) { super(message ?? code); }
}

function signerKeyFor(role: SignerRole, organizationId?: string): string {
  if (role === 'FUND_ISSUER') return 'DAO';
  if (!organizationId) throw new CertificateSigningError('SIGNING_CREDENTIAL_MISSING');
  return organizationId;
}

function stageOneKey(certificateId: string): string { return `certificates/${certificateId}.stage1.pdf`; }
function finalKey(certificateId: string): string { return `certificates/${certificateId}.pdf`; }

/** Trả hàng đợi đã áp policy tối đa theo config, không bao giờ lộ certificate của organization khác. */
export async function getCertificateSigningQueue(input: { role: SignerRole; organizationId?: string; limit?: number }): Promise<DonationCertificateRecord[]> {
  const config = getPdfSigningConfig();
  if (!config.enabled) throw new CertificateSigningError('SIGNING_DISABLED');
  return findSignableDonationCertificates(input.role, signerKeyFor(input.role, input.organizationId), Math.min(Math.max(input.limit ?? config.batchMax, 1), config.batchMax));
}

/** Tạo batch và claim CAS trước khi enqueue worker. HTTP handler tuyệt đối không tự ký PDF. */
export async function createCertificateSigningBatch(input: { role: SignerRole; organizationId?: string; certificateIds?: string[]; createdByUserId: string }): Promise<SigningBatchRecord> {
  const config = getPdfSigningConfig();
  if (!config.enabled) throw new CertificateSigningError('SIGNING_DISABLED');
  const signerKey = signerKeyFor(input.role, input.organizationId);
  if (await findActiveSigningBatchBySigner(signerKey)) throw new CertificateSigningError('SIGNING_BATCH_IN_PROGRESS');
  const requestedIds = [...new Set((input.certificateIds ?? []).map(String).map(value => value.trim()).filter(Boolean))];
  if (requestedIds.length > config.batchMax) throw new CertificateSigningError('BATCH_TOO_LARGE');
  const candidates = requestedIds.length
    ? await findSignableDonationCertificatesByIds(input.role, signerKey, requestedIds)
    : await findSignableDonationCertificates(input.role, signerKey, config.batchMax);
  const selected = requestedIds.length ? candidates.filter(record => requestedIds.includes(record.certificateId)) : candidates;
  // Có ID được chỉ định nhưng không thuộc hàng đợi là lỗi quyền/trạng thái, không phải hàng đợi rỗng.
  if (requestedIds.length > 0 && requestedIds.length !== selected.length) throw new CertificateSigningError('CERTIFICATE_NOT_SIGNABLE');
  if (!selected.length) throw new CertificateSigningError('EMPTY_QUEUE');

  const now = new Date();
  const batchId = crypto.randomUUID();
  const claimed: DonationCertificateRecord[] = [];
  try {
    for (const record of selected) {
      const claim = await claimDonationCertificateForSigning({ certificateId: record.certificateId, role: input.role, signerKey, batchId, signedByUserId: input.createdByUserId, attemptedAt: now });
      if (claim) claimed.push(claim);
    }
    if (!claimed.length) throw new CertificateSigningError('CERTIFICATE_NOT_SIGNABLE');
    const batch = await createSigningBatch({ batchId, signerRole: input.role, signerKey, createdByUserId: input.createdByUserId, certificateIds: claimed.map(record => record.certificateId), requestedCount: claimed.length, signedCount: 0, failedCount: 0, status: 'WAITING_CONFIRM', providerMode: config.mode, startedAt: now, confirmDeadlineAt: new Date(now.getTime() + config.confirmTimeoutMs) });
    if (!batch) throw new CertificateSigningError('SIGNING_BATCH_IN_PROGRESS');
    return batch;
  } catch (error) {
    // Claim có trước lease batch nên mọi lỗi tạo batch phải bù trạng thái ngay tại boundary DB.
    await releaseClaimedCertificates(claimed, input.role, batchId, error instanceof CertificateSigningError ? error.code : 'SIGNING_BATCH_CREATE_FAILED');
    throw error;
  }
}

/** Worker thực thi batch. Mỗi certificate commit độc lập, nên một lỗi storage không làm mất cả lô. */
export async function processCertificateSigningBatch(batchId: string): Promise<SigningBatchRecord | null> {
  const batch = await findSigningBatchById(batchId);
  if (!batch || !['WAITING_CONFIRM', 'APPLYING'].includes(batch.status)) return batch;
  const now = new Date();
  if (batch.confirmDeadlineAt.getTime() <= now.getTime()) return failBatchAndRelease(batch, 'CONFIRM_TIMEOUT');
  await updateSigningBatch(batch.batchId, { status: 'APPLYING' });
  const claimed = await findClaimedDonationCertificates(batch);
  if (!claimed.length) return updateSigningBatch(batch.batchId, { status: 'FAILED', failedCount: batch.requestedCount, finishedAt: new Date(), lastErrorCode: 'CLAIM_LOST' });
  let provider;
  try { provider = createPdfSigningProvider(); } catch (error) { return failBatchAndRelease(batch, error instanceof Error ? error.message : 'SIGNING_PROVIDER_UNAVAILABLE'); }
  const documents: SigningDocument[] = [];
  const inputPdfById = new Map<string, Buffer>();
  const recoveredResults: SigningOutcome[] = [];
  const preparationFailures = new Map<string, string>();
  for (const certificate of claimed) {
    try {
      const pdf = await loadPdfForSigning(batch.signerRole, certificate);
      inputPdfById.set(certificate.certificateId, pdf);
      const recovered = await findRecoverableSigningArtifact(batch, certificate, pdf);
      if (recovered) recoveredResults.push(recovered);
      else documents.push({ docId: certificate.certificateId, pdf });
    }
    catch (error) { preparationFailures.set(certificate.certificateId, error instanceof Error ? error.message : 'PDF_PREPARATION_FAILED'); }
  }
  let outcomes: Awaited<ReturnType<typeof provider.signBatch>> = { results: [], failures: [] };
  if (documents.length) {
    try { outcomes = await provider.signBatch({ signerKey: batch.signerKey, signerRole: batch.signerRole, documents, transactionDesc: `Ký ${documents.length} chứng từ đóng góp DCP` }); }
    catch (error) { outcomes = { results: [], failures: documents.map(document => ({ docId: document.docId, errorCode: error instanceof Error ? error.message : 'SIGNING_FAILED' })) }; }
  }
  const resultById = new Map([...recoveredResults, ...outcomes.results].map(result => [result.docId, result]));
  const failureById = new Map(outcomes.failures.map(failure => [failure.docId, failure.errorCode]));
  let signedCount = 0;
  let failedCount = 0;
  for (const certificate of claimed) {
    const outcome = resultById.get(certificate.certificateId);
    try {
      if (!outcome) throw new Error(preparationFailures.get(certificate.certificateId) ?? failureById.get(certificate.certificateId) ?? 'MISSING_SIGNING_RESULT');
      const inputPdf = inputPdfById.get(certificate.certificateId);
      if (!inputPdf) throw new Error('SIGNING_INPUT_MISSING');
      const updated = await persistSignedCertificate(batch, certificate, inputPdf, outcome);
      if (!updated) throw new Error('SIGNING_STATE_CONFLICT');
      signedCount += 1;
      if (isCertificateReleasable(updated)) await enqueueDonationCertificateJob({ kind: 'SEND_ISSUED_EMAIL', certificateId: updated.certificateId, attemptNumber: 1 }, 0);
    } catch (error) {
      failedCount += 1;
      await releaseDonationCertificateSigningClaim({ certificateId: certificate.certificateId, role: batch.signerRole, batchId: batch.batchId, errorCode: error instanceof Error ? error.message : 'SIGNING_FAILED' });
    }
  }
  const status = failedCount === 0 ? 'COMPLETED' : signedCount > 0 ? 'PARTIAL' : 'FAILED';
  return updateSigningBatch(batch.batchId, { status, signedCount, failedCount, finishedAt: new Date(), lastErrorCode: failedCount ? 'PARTIAL_SIGNING_FAILURE' : undefined });
}

async function loadPdfForSigning(role: SignerRole, certificate: DonationCertificateRecord): Promise<Buffer> {
  if (role === 'FUND_ISSUER') return renderDonationCertificatePdf(certificate);
  const stageOne = await signedPdfStore.get(stageOneKey(certificate.certificateId));
  if (!stageOne) throw new Error('STAGE1_PDF_UNAVAILABLE');
  return stageOne;
}

/** Tìm artifact của attempt trước bằng input revision để crash sau put chỉ cần commit DB, không ký lại bytes mới. */
async function findRecoverableSigningArtifact(batch: SigningBatchRecord, certificate: DonationCertificateRecord, inputPdf: Buffer): Promise<SigningOutcome | null> {
  const key = batch.signerRole === 'IMPLEMENTING_ORG' ? finalKey(certificate.certificateId) : stageOneKey(certificate.certificateId);
  const artifact = await signedPdfStore.getArtifact(key);
  if (!artifact?.metadata || !isArtifactForSigningInput(artifact.metadata, batch, certificate.certificateId, inputPdf)) return null;
  return { docId: certificate.certificateId, signedPdf: artifact.pdf, certSubject: artifact.metadata.certSubject, signedAt: artifact.metadata.signedAt, tsaUsed: artifact.metadata.tsaUsed, padesLevel: artifact.metadata.padesLevel };
}

/** Lưu artifact bất biến và chỉ đổi trạng thái SIGNED sau khi metadata chứng minh đúng input revision. */
async function persistSignedCertificate(batch: SigningBatchRecord, certificate: DonationCertificateRecord, inputPdf: Buffer, outcome: SigningOutcome): Promise<DonationCertificateRecord | null> {
  const isFinal = batch.signerRole === 'IMPLEMENTING_ORG';
  const key = isFinal ? finalKey(certificate.certificateId) : stageOneKey(certificate.certificateId);
  const metadata = createArtifactMetadata(batch, certificate.certificateId, inputPdf, outcome);
  let artifactPdf = outcome.signedPdf;
  let artifactMetadata = metadata;
  try { await signedPdfStore.put(key, outcome.signedPdf, metadata); }
  catch (error) {
    // Crash-safe idempotency: immutable artifact của cùng input revision được dùng để hoàn tất commit.
    const existing = await signedPdfStore.getArtifact(key);
    if (!existing?.metadata || !isArtifactForSigningInput(existing.metadata, batch, certificate.certificateId, inputPdf)) throw error;
    artifactPdf = existing.pdf;
    artifactMetadata = existing.metadata;
  }
  const finalPdf = isFinal ? { storageKey: key, sha256: crypto.createHash('sha256').update(artifactPdf).digest('hex'), fullySignedAt: artifactMetadata.signedAt } : undefined;
  return markDonationCertificateSignerSigned({ certificateId: certificate.certificateId, role: batch.signerRole, batchId: batch.batchId, signedAt: artifactMetadata.signedAt, certSubject: artifactMetadata.certSubject, tsaUsed: artifactMetadata.tsaUsed, padesLevel: artifactMetadata.padesLevel, providerMode: batch.providerMode, finalPdf });
}

/** Tạo metadata ràng buộc artifact với certificate, vai trò và bytes đầu vào trước lúc ký. */
function createArtifactMetadata(batch: SigningBatchRecord, certificateId: string, inputPdf: Buffer, outcome: SigningOutcome): SignedPdfArtifactMetadata {
  return { certificateId, signerRole: batch.signerRole, inputSha256: crypto.createHash('sha256').update(inputPdf).digest('hex'), certSubject: outcome.certSubject, signedAt: outcome.signedAt, tsaUsed: outcome.tsaUsed, padesLevel: outcome.padesLevel };
}

/** Xác minh artifact không thể bị dùng để hoàn tất chữ ký cho certificate, role hoặc revision khác. */
function isArtifactForSigningInput(metadata: SignedPdfArtifactMetadata, batch: SigningBatchRecord, certificateId: string, inputPdf: Buffer): boolean {
  return metadata.certificateId === certificateId && metadata.signerRole === batch.signerRole && metadata.inputSha256 === crypto.createHash('sha256').update(inputPdf).digest('hex');
}

/** Hoàn nguyên toàn bộ claim đã có khi handoff batch thất bại trước khi worker nhận việc. */
async function releaseClaimedCertificates(certificates: DonationCertificateRecord[], role: SignerRole, batchId: string, errorCode: string): Promise<void> {
  await Promise.all(certificates.map(certificate => releaseDonationCertificateSigningClaim({ certificateId: certificate.certificateId, role, batchId, errorCode })));
}

async function failBatchAndRelease(batch: SigningBatchRecord, errorCode: string): Promise<SigningBatchRecord | null> {
  for (const certificateId of batch.certificateIds) await releaseDonationCertificateSigningClaim({ certificateId, role: batch.signerRole, batchId: batch.batchId, errorCode });
  return updateSigningBatch(batch.batchId, { status: 'FAILED', signedCount: 0, failedCount: batch.requestedCount, finishedAt: new Date(), lastErrorCode: errorCode });
}

export async function getCertificateSigningBatch(batchId: string): Promise<SigningBatchRecord | null> { return findSigningBatchById(batchId); }
export async function getCertificateSigningAudit(signerKey: string, limit: number): Promise<SigningBatchRecord[]> { return findSigningBatches(signerKey, Math.min(Math.max(limit, 1), 50)); }
/** Trả batch active của signer để portal khôi phục polling sau khi người dùng reload trang. */
export async function getActiveCertificateSigningBatch(signerKey: string): Promise<SigningBatchRecord | null> { return findActiveSigningBatchBySigner(signerKey); }

/** Khôi phục claim/batch sau crash hoặc Redis mất job; chỉ quét bounded để không gây tải Mongo đột biến. */
export async function reconcileCertificateSigningBatches(staleBefore: Date, limit = 100): Promise<SigningBatchRecord[]> {
  const now = new Date();
  const [activeBatches, staleClaims] = await Promise.all([findActiveSigningBatches(limit), findStaleSigningClaims(staleBefore, limit)]);
  const activeById = new Map(activeBatches.map(batch => [batch.batchId, batch]));
  const expiredBatchIds = new Set(activeBatches.filter(batch => batch.confirmDeadlineAt.getTime() <= now.getTime()).map(batch => batch.batchId));
  for (const batchId of expiredBatchIds) {
    const batch = activeById.get(batchId);
    if (batch) await failBatchAndRelease(batch, 'CONFIRM_TIMEOUT');
  }
  for (const certificate of staleClaims) {
    for (const role of ['FUND_ISSUER', 'IMPLEMENTING_ORG'] as const) {
      const signer = role === 'FUND_ISSUER' ? certificate.signatures.fundIssuer : certificate.signatures.implementingOrg;
      if (signer.status !== 'SIGNING' || !signer.batchId || !signer.lastAttemptAt || signer.lastAttemptAt.getTime() > staleBefore.getTime()) continue;
      const batch = activeById.get(signer.batchId);
      if (!batch || expiredBatchIds.has(batch.batchId)) await releaseDonationCertificateSigningClaim({ certificateId: certificate.certificateId, role, batchId: signer.batchId, errorCode: 'SIGNING_RECOVERY_TIMEOUT' });
    }
  }
  return activeBatches.filter(batch => !expiredBatchIds.has(batch.batchId));
}

/** Hoàn nguyên batch vừa tạo khi hạ tầng queue chưa nhận job, tránh để chứng từ kẹt SIGNING vô thời hạn. */
export async function cancelCertificateSigningBatch(batchId: string, errorCode = 'SIGNING_QUEUE_UNAVAILABLE'): Promise<SigningBatchRecord | null> {
  const batch = await findSigningBatchById(batchId);
  if (!batch || !['WAITING_CONFIRM', 'APPLYING'].includes(batch.status)) return batch;
  return failBatchAndRelease(batch, errorCode);
}
