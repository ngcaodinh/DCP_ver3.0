import { getPdfSigningConfig } from '../../config/pdfSigningConfig';
import { findLatestSubmissionByOrganizationId } from '../../models/organizationKycModel';
import type { SignerRole } from './pdfSigningProvider.types';

export class CertificateSignerAuthorizationError extends Error {
  public constructor(public readonly code: 'SIGNING_CREDENTIAL_MISSING') { super(code); }
}

export interface CertificateSignerScope {
  signerKey: string;
  organizationId?: string;
}

/** Xác nhận tài khoản đăng nhập đúng người được chỉ định trong credential trước khi đọc hay claim queue. */
export async function resolveCertificateSignerScope(input: { role: SignerRole; userId: string }): Promise<CertificateSignerScope> {
  if (input.role === 'FUND_ISSUER') {
    const daoSignerUserId = getPdfSigningConfig().daoSignerUserId;
    if (!daoSignerUserId || daoSignerUserId !== input.userId) throw new CertificateSignerAuthorizationError('SIGNING_CREDENTIAL_MISSING');
    return { signerKey: 'DAO' };
  }

  const submission = await findLatestSubmissionByOrganizationId(input.userId);
  const credential = submission?.status === 'APPROVED' ? submission.signingCredential : null;
  if (!credential || credential.signerUserId !== input.userId || credential.validUntil.getTime() <= Date.now()) {
    throw new CertificateSignerAuthorizationError('SIGNING_CREDENTIAL_MISSING');
  }
  return { signerKey: input.userId, organizationId: input.userId };
}
