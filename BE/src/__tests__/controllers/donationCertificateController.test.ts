import type { Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findDonationCertificateById: vi.fn(),
  renderDonationCertificatePdf: vi.fn(),
  getSignedPdf: vi.fn()
}));

vi.mock('../../repositories/donationCertificateRepository', () => ({ findDonationCertificateById: mocks.findDonationCertificateById }));
vi.mock('../../services/donationCertificatePublic.service', () => ({ CERTIFICATE_ID_PATTERN: /^DCP-\d{4}-[A-F0-9]{32}$/, getPublicDonationCertificate: vi.fn() }));
vi.mock('../../services/donationCertificatePdf.service', () => ({ DonationCertificatePdfError: class DonationCertificatePdfError extends Error {}, renderDonationCertificatePdf: mocks.renderDonationCertificatePdf }));
vi.mock('../../services/signing/signedPdfStore', () => ({ signedPdfStore: { get: mocks.getSignedPdf } }));

import { handleDownloadDonationCertificatePdf } from '../../controllers/donationCertificateController';

/** Tạo Response tối thiểu để xác nhận status và body của controller mà không cần hạ tầng HTTP. */
function createResponse(): { response: Response; status: ReturnType<typeof vi.fn>; json: ReturnType<typeof vi.fn> } {
  const json = vi.fn();
  const status = vi.fn(() => ({ json }));
  return { response: { status } as unknown as Response, status, json };
}

describe('handleDownloadDonationCertificatePdf', () => {
  beforeEach(() => vi.clearAllMocks());

  it('trả 409 CERTIFICATE_NOT_FULLY_SIGNED khi chứng từ chưa đủ hai chữ ký', async () => {
    mocks.findDonationCertificateById.mockResolvedValue({
      signatures: {
        fundIssuer: { status: 'SIGNED', attemptCount: 1 },
        implementingOrg: { status: 'PENDING_SIGNATURE', attemptCount: 0 }
      }
    });
    const { response, status, json } = createResponse();

    await handleDownloadDonationCertificatePdf(
      { params: { certificateId: 'DCP-2026-0123456789ABCDEF0123456789ABCDEF' } } as unknown as Request,
      response
    );

    expect(status).toHaveBeenCalledWith(409);
    expect(json).toHaveBeenCalledWith(expect.objectContaining({ errorCode: 'CERTIFICATE_NOT_FULLY_SIGNED' }));
    expect(mocks.renderDonationCertificatePdf).not.toHaveBeenCalled();
  });
});
