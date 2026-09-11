import { getPdfSigningConfig } from '../../config/pdfSigningConfig';
import type { PdfSigningProvider, SigningDocument, SigningOutcome, SignerRole } from './pdfSigningProvider.types';

type SidecarResponse = {
  signedPdfBase64?: string;
  certSubject?: string;
  signedAt?: string;
  padesLevel?: SigningOutcome['padesLevel'];
  tsaUsed?: boolean;
  errorCode?: string;
};

/** Gọi PDFBox sidecar để ghi incremental revision, tuyệt đối không dùng pdf-lib để resave PDF đã ký. */
export class DemoPdfSigningProvider implements PdfSigningProvider {
  public readonly mode = 'DEMO' as const;

  public async getSignerInfo(signerKey: string): Promise<{ subject: string; validUntil: Date | null }> {
    const role = signerKey === 'DAO' ? 'FUND_ISSUER' : 'IMPLEMENTING_ORG';
    const { response, body } = await this.callJson(`/signer-info?role=${role}`, { method: 'GET' }, Date.now() + getPdfSigningConfig().confirmTimeoutMs);
    if (!response.ok || !body.certSubject && !body.subject) throw new Error(body.errorCode || 'SIGNING_CREDENTIAL_MISSING');
    const validUntil = typeof body.validUntil === 'string' ? new Date(body.validUntil) : null;
    return { subject: String(body.subject ?? body.certSubject), validUntil: validUntil && !Number.isNaN(validUntil.getTime()) ? validUntil : null };
  }

  public async signBatch(input: { signerKey: string; signerRole: SignerRole; documents: SigningDocument[]; transactionDesc: string }): Promise<{ results: SigningOutcome[]; failures: { docId: string; errorCode: string }[] }> {
    const results: SigningOutcome[] = [];
    const failures: Array<{ docId: string; errorCode: string }> = [];
    const deadlineAt = Date.now() + getPdfSigningConfig().confirmTimeoutMs;
    // Sidecar preserves each previous signature. It is invoked serially so an organization's second signature uses the exact DAO bytes.
    for (const document of input.documents) {
      try {
        const { response, body } = await this.callJson('/sign', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ signerRole: input.signerRole, documentBase64: document.pdf.toString('base64'), reason: input.transactionDesc })
        }, deadlineAt);
        if (!response.ok || !body.signedPdfBase64 || !body.certSubject || !body.signedAt) throw new Error(body.errorCode || 'SIGNING_FAILED');
        const signedAt = new Date(body.signedAt);
        if (Number.isNaN(signedAt.getTime())) throw new Error('INVALID_SIGNING_TIMESTAMP');
        results.push({ docId: document.docId, signedPdf: Buffer.from(body.signedPdfBase64, 'base64'), certSubject: body.certSubject, signedAt, tsaUsed: Boolean(body.tsaUsed), padesLevel: body.padesLevel === 'B-T' || body.padesLevel === 'B-LT' ? body.padesLevel : 'B-B' });
      } catch (error) {
        failures.push({ docId: document.docId, errorCode: error instanceof Error ? error.message : 'SIGNING_FAILED' });
      }
    }
    return { results, failures };
  }

  /** Giới hạn toàn bộ fetch và đọc body theo deadline chung của batch để một body treo không nhân timeout theo số PDF. */
  private async callJson(path: string, init: RequestInit, deadlineAt: number): Promise<{ response: Response; body: SidecarResponse & { subject?: string; validUntil?: string } }> {
    const config = getPdfSigningConfig();
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) throw new Error('CONFIRM_TIMEOUT');
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), remainingMs);
    try {
      const response = await fetch(`${config.sidecarUrl}${path}`, { ...init, signal: controller.signal });
      return { response, body: await this.readJson(response) };
    } catch {
      throw new Error(Date.now() >= deadlineAt ? 'CONFIRM_TIMEOUT' : 'PDF_SIGNING_SIDECAR_UNAVAILABLE');
    } finally {
      clearTimeout(timeout);
    }
  }

  private async readJson(response: Response): Promise<SidecarResponse & { subject?: string; validUntil?: string }> {
    try { return await response.json() as SidecarResponse & { subject?: string; validUntil?: string }; } catch { return {}; }
  }
}
