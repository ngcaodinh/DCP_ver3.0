import type { Response } from 'express';
import { z } from 'zod';
import { getPdfSigningConfig } from '../config/pdfSigningConfig';
import type { AuthenticatedRequest } from '../middleware/authenticationMiddleware';
import { enqueueCertificateSigningBatch } from '../queues/certificateSigningQueue';
import { cancelCertificateSigningBatch, CertificateSigningError, createCertificateSigningBatch, getActiveCertificateSigningBatch, getCertificateSigningAudit, getCertificateSigningBatch, getCertificateSigningQueue } from '../services/certificateSigning.service';
import { CertificateSignerAuthorizationError, resolveCertificateSignerScope, type CertificateSignerScope } from '../services/signing/certificateSignerAuthorization.service';
import { createPdfSigningProvider } from '../services/signing/pdfSigningProvider.factory';
import type { SignerRole } from '../services/signing/pdfSigningProvider.types';
import { sendErrorResponse, sendSuccessResponse } from '../utils/apiResponse';

const batchPayload = z.object({ role: z.enum(['FUND_ISSUER', 'IMPLEMENTING_ORG']), certificateIds: z.array(z.string().min(1).max(128)).max(50).optional() });
const queueQuery = z.object({ role: z.enum(['FUND_ISSUER', 'IMPLEMENTING_ORG']), limit: z.coerce.number().int().min(1).max(50).optional() });

/** Kiểm tra role tổng quát trước khi truy vấn credential signer được chỉ định. */
function hasSignerRole(request: AuthenticatedRequest, role: SignerRole): boolean {
  const user = request.authenticatedUser;
  if (!user) return false;
  if (role === 'FUND_ISSUER') return ['admin', 'executive_chair'].includes(user.role);
  return user.role === 'organizations';
}

/** Tách role chung khỏi quyền signer được chỉ định để admin không tự suy ra quyền ký DAO. */
async function resolveRole(request: AuthenticatedRequest, role: SignerRole): Promise<CertificateSignerScope | null> {
  if (!request.authenticatedUser || !hasSignerRole(request, role)) return null;
  return resolveCertificateSignerScope({ role, userId: request.authenticatedUser.userId });
}

/** Chuẩn hóa lỗi signing thành response không tiết lộ chi tiết hạ tầng. */
function sendSigningError(response: Response, error: unknown): void {
  if (error instanceof CertificateSigningError || error instanceof CertificateSignerAuthorizationError) {
    const status = error.code === 'BATCH_TOO_LARGE' || error.code === 'CERTIFICATE_NOT_SIGNABLE' ? 400 : 409;
    sendErrorResponse(response, status, 'Không thể tạo lô ký chứng từ.', error.code);
    return;
  }
  sendErrorResponse(response, 500, 'Không thể xử lý yêu cầu ký chứng từ.', 'INTERNAL_ERROR');
}

/** Trả queue chỉ sau khi xác nhận caller là signer hiện hành của đúng chủ thể. */
export async function handleGetCertificateSigningQueue(request: AuthenticatedRequest, response: Response): Promise<void> {
  const parsed = queueQuery.safeParse(request.query);
  if (!parsed.success) { sendErrorResponse(response, 400, 'Tham số hàng đợi không hợp lệ.', 'VALIDATION_ERROR'); return; }
  try {
    const scope = await resolveRole(request, parsed.data.role);
    if (!scope) { sendErrorResponse(response, 403, 'Bạn không có quyền xem hàng đợi ký này.', 'FORBIDDEN'); return; }
    const certificates = await getCertificateSigningQueue({ role: parsed.data.role, organizationId: scope.organizationId, limit: parsed.data.limit });
    sendSuccessResponse(response, 200, '', { certificates: certificates.map(certificate => ({ certificateId: certificate.certificateId, donorName: certificate.snapshot?.donorName ?? null, projectName: certificate.snapshot?.projectName ?? null, amountRaw: certificate.snapshot?.amountRaw ?? null, issuedAt: certificate.issuedAt ?? null, signingStatus: parsed.data.role === 'FUND_ISSUER' ? certificate.signatures.fundIssuer.status : certificate.signatures.implementingOrg.status, attemptCount: parsed.data.role === 'FUND_ISSUER' ? certificate.signatures.fundIssuer.attemptCount : certificate.signatures.implementingOrg.attemptCount, lastErrorCode: parsed.data.role === 'FUND_ISSUER' ? certificate.signatures.fundIssuer.lastErrorCode ?? null : certificate.signatures.implementingOrg.lastErrorCode ?? null })) });
  } catch (error) { sendSigningError(response, error); }
}

/** Tạo batch rồi handoff queue; mọi failure trước handoff hoàn nguyên claim trước khi trả response. */
export async function handleCreateCertificateSigningBatch(request: AuthenticatedRequest, response: Response): Promise<void> {
  const parsed = batchPayload.safeParse(request.body);
  if (!parsed.success) { sendErrorResponse(response, 400, 'Payload tạo lô ký không hợp lệ.', 'VALIDATION_ERROR'); return; }
  try {
    const scope = await resolveRole(request, parsed.data.role);
    if (!scope || !request.authenticatedUser) { sendErrorResponse(response, 403, 'Bạn không có quyền tạo lô ký này.', 'FORBIDDEN'); return; }
    const batch = await createCertificateSigningBatch({ role: parsed.data.role, organizationId: scope.organizationId, certificateIds: parsed.data.certificateIds, createdByUserId: request.authenticatedUser.userId });
    try {
      if (!await enqueueCertificateSigningBatch(batch.batchId)) throw new Error('SIGNING_QUEUE_UNAVAILABLE');
    } catch {
      await cancelCertificateSigningBatch(batch.batchId);
      sendErrorResponse(response, 503, 'Hàng đợi ký số chưa sẵn sàng.', 'SIGNING_QUEUE_UNAVAILABLE');
      return;
    }
    sendSuccessResponse(response, 202, '', { batchId: batch.batchId, status: batch.status, requestedCount: batch.requestedCount, confirmDeadlineAt: batch.confirmDeadlineAt });
  } catch (error) { sendSigningError(response, error); }
}

/** Trả batch khi caller vẫn là signer được chỉ định của đúng signerKey. */
export async function handleGetCertificateSigningBatch(request: AuthenticatedRequest, response: Response): Promise<void> {
  const batch = await getCertificateSigningBatch(String(request.params.batchId ?? ''));
  if (!batch) { sendErrorResponse(response, 404, 'Không tìm thấy lô ký.', 'NOT_FOUND'); return; }
  try {
    const scope = await resolveRole(request, batch.signerRole);
    if (!scope || scope.signerKey !== batch.signerKey) { sendErrorResponse(response, 403, 'Bạn không có quyền xem lô ký này.', 'FORBIDDEN'); return; }
    sendSuccessResponse(response, 200, '', batch);
  } catch (error) { sendSigningError(response, error); }
}

/** Trả audit theo signerKey đã được resolver xác nhận, không nhận key từ client. */
export async function handleGetCertificateSigningAudit(request: AuthenticatedRequest, response: Response): Promise<void> {
  const role = request.query.role === 'IMPLEMENTING_ORG' ? 'IMPLEMENTING_ORG' : request.query.role === 'FUND_ISSUER' ? 'FUND_ISSUER' : null;
  if (!role) { sendErrorResponse(response, 400, 'role không hợp lệ.', 'VALIDATION_ERROR'); return; }
  try {
    const scope = await resolveRole(request, role);
    if (!scope) { sendErrorResponse(response, 403, 'Bạn không có quyền xem nhật ký này.', 'FORBIDDEN'); return; }
    sendSuccessResponse(response, 200, '', { batches: await getCertificateSigningAudit(scope.signerKey, Math.min(Math.max(Number(request.query.limit) || 50, 1), 50)) });
  } catch (error) { sendSigningError(response, error); }
}

/** Trả config public-to-signer; feature off là trạng thái hợp lệ và không khởi tạo sidecar. */
export async function handleGetCertificateSigningConfig(request: AuthenticatedRequest, response: Response): Promise<void> {
  const role = request.query.role === 'IMPLEMENTING_ORG' ? 'IMPLEMENTING_ORG' : request.query.role === 'FUND_ISSUER' ? 'FUND_ISSUER' : null;
  if (!role) { sendErrorResponse(response, 400, 'role không hợp lệ.', 'VALIDATION_ERROR'); return; }
  try {
    if (!hasSignerRole(request, role)) { sendErrorResponse(response, 403, 'Bạn không có quyền xem cấu hình ký.', 'FORBIDDEN'); return; }
    const config = getPdfSigningConfig();
    if (!config.enabled) { sendSuccessResponse(response, 200, '', { enabled: false, mode: config.mode, padesLevel: null, signer: null }); return; }
    const scope = await resolveRole(request, role);
    if (!scope) { sendErrorResponse(response, 403, 'Bạn không có quyền xem cấu hình ký.', 'FORBIDDEN'); return; }
    const [provider, activeBatch] = [createPdfSigningProvider(), await getActiveCertificateSigningBatch(scope.signerKey)];
    const signerInfo = await provider.getSignerInfo(scope.signerKey);
    sendSuccessResponse(response, 200, '', { enabled: config.enabled, mode: config.mode, padesLevel: config.mode === 'DEMO' ? 'B-B' : 'B-T', batchMax: config.batchMax, activeBatchId: activeBatch?.batchId ?? null, signer: signerInfo });
  } catch (error) { sendSigningError(response, error); }
}
