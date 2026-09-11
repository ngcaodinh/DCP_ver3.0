export type PdfSigningMode = 'DEMO' | 'PRODUCTION';
export type PadesLevel = 'B-B' | 'B-T' | 'B-LT';
export type SignerRole = 'FUND_ISSUER' | 'IMPLEMENTING_ORG';

export interface SigningDocument { docId: string; pdf: Buffer; }
export interface SigningOutcome { docId: string; signedPdf: Buffer; certSubject: string; signedAt: Date; tsaUsed: boolean; padesLevel: PadesLevel; }
export interface SigningFailure { docId: string; errorCode: string; }
export interface PdfSigningProvider {
  readonly mode: PdfSigningMode;
  getSignerInfo(signerKey: string): Promise<{ subject: string; validUntil: Date | null }>;
  signBatch(input: { signerKey: string; signerRole: SignerRole; documents: SigningDocument[]; transactionDesc: string }): Promise<{ results: SigningOutcome[]; failures: SigningFailure[] }>;
}
