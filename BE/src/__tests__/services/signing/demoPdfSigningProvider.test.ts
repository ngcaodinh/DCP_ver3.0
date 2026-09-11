import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ getPdfSigningConfig: vi.fn() }));

vi.mock('../../../config/pdfSigningConfig', () => ({ getPdfSigningConfig: mocks.getPdfSigningConfig }));

import { DemoPdfSigningProvider } from '../../../services/signing/demoPdfSigningProvider';

/** Tạo response sidecar JSON tối thiểu để test adapter mà không gọi HTTP thực. */
function createResponse(body: unknown, ok = true): Response {
  return { ok, json: vi.fn().mockResolvedValue(body) } as unknown as Response;
}

describe('DemoPdfSigningProvider', () => {
  beforeEach(() => {
    mocks.getPdfSigningConfig.mockReturnValue({ sidecarUrl: 'http://pdf-signing-sidecar:8080', confirmTimeoutMs: 5_000 });
  });

  afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

  it('chuyển kết quả sidecar thành SigningOutcome và gửi PDF base64 đúng vai trò', async () => {
    const fetchMock = vi.fn().mockResolvedValue(createResponse({ signedPdfBase64: Buffer.from('signed').toString('base64'), certSubject: 'CN=DAO DEMO', signedAt: '2026-09-08T00:00:00.000Z', tsaUsed: false, padesLevel: 'B-B' }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await new DemoPdfSigningProvider().signBatch({ signerKey: 'DAO', signerRole: 'FUND_ISSUER', transactionDesc: 'Ký lô', documents: [{ docId: 'DCP-1', pdf: Buffer.from('unsigned') }] });

    expect(result).toEqual({ results: [expect.objectContaining({ docId: 'DCP-1', signedPdf: Buffer.from('signed'), certSubject: 'CN=DAO DEMO', padesLevel: 'B-B' })], failures: [] });
    expect(fetchMock).toHaveBeenCalledWith('http://pdf-signing-sidecar:8080/sign', expect.objectContaining({ method: 'POST', body: expect.stringContaining('FUND_ISSUER') }));
  });

  it('cô lập lỗi một document để document khác trong lô vẫn nhận kết quả', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(createResponse({ errorCode: 'SIGNING_CREDENTIAL_MISSING' }, false))
      .mockResolvedValueOnce(createResponse({ signedPdfBase64: Buffer.from('signed-2').toString('base64'), certSubject: 'CN=Organization DEMO', signedAt: '2026-09-08T00:00:00.000Z', tsaUsed: false, padesLevel: 'B-B' }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await new DemoPdfSigningProvider().signBatch({ signerKey: 'organization-a', signerRole: 'IMPLEMENTING_ORG', transactionDesc: 'Ký lô', documents: [{ docId: 'DCP-1', pdf: Buffer.from('one') }, { docId: 'DCP-2', pdf: Buffer.from('two') }] });

    expect(result.failures).toEqual([{ docId: 'DCP-1', errorCode: 'SIGNING_CREDENTIAL_MISSING' }]);
    expect(result.results).toEqual([expect.objectContaining({ docId: 'DCP-2', signedPdf: Buffer.from('signed-2') })]);
  });

  it('đọc signer info đúng role và fail-closed khi sidecar trả lỗi', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(createResponse({ subject: 'CN=Organization DEMO', validUntil: '2027-09-08T00:00:00.000Z' }))
      .mockResolvedValueOnce(createResponse({ errorCode: 'SIGNING_CREDENTIAL_MISSING' }, false));
    vi.stubGlobal('fetch', fetchMock);
    const provider = new DemoPdfSigningProvider();

    await expect(provider.getSignerInfo('organization-a')).resolves.toEqual({ subject: 'CN=Organization DEMO', validUntil: new Date('2027-09-08T00:00:00.000Z') });
    await expect(provider.getSignerInfo('DAO')).rejects.toThrow('SIGNING_CREDENTIAL_MISSING');
    expect(fetchMock).toHaveBeenNthCalledWith(1, 'http://pdf-signing-sidecar:8080/signer-info?role=IMPLEMENTING_ORG', { method: 'GET', signal: expect.any(AbortSignal) });
  });
});
