import crypto from 'crypto';
import type { Request, Response } from 'express';
import { findDonationCertificateById } from '../repositories/donationCertificateRepository';
import { CERTIFICATE_ID_PATTERN, getPublicDonationCertificate } from '../services/donationCertificatePublic.service';
import { DonationCertificatePdfError, renderDonationCertificatePdf } from '../services/donationCertificatePdf.service';
import { isCertificateReleasable } from '../services/signing/certificateRelease.service';
import { signedPdfStore } from '../services/signing/signedPdfStore';

/** Trả JSON verify công khai với cache no-store để không phát lại trạng thái blockchain cũ. */
export async function handleGetDonationCertificate(request: Request, response: Response): Promise<void> {
  const certificate = await getPublicDonationCertificate(String(request.params.certificateId ?? ''));
  response.setHeader('Cache-Control', 'no-store');
  if (!certificate) { response.status(404).json({ success: false, message: 'Không tìm thấy chứng nhận', errorCode: 'NOT_FOUND' }); return; }
  response.status(200).json({ success: true, message: '', data: certificate, correlationId: null });
}

/** Tải PDF immutable đã kiểm hash; chỉ legacy NOT_REQUIRED mới được render lại từ snapshot. */
export async function handleDownloadDonationCertificatePdf(request: Request, response: Response): Promise<void> {
  const certificateId = String(request.params.certificateId ?? '');
  if (!CERTIFICATE_ID_PATTERN.test(certificateId)) { response.status(404).json({ success: false, message: 'Không tìm thấy chứng nhận', errorCode: 'NOT_FOUND' }); return; }
  const certificate = await findDonationCertificateById(certificateId);
  if (!certificate) { response.status(404).json({ success: false, message: 'Không tìm thấy chứng nhận', errorCode: 'NOT_FOUND' }); return; }
  if (!isCertificateReleasable(certificate)) { response.status(409).json({ success: false, message: 'Chứng nhận đang chờ đủ chữ ký số.', errorCode: 'CERTIFICATE_NOT_FULLY_SIGNED' }); return; }
  try {
    const signatures = certificate.signatures;
    const isLegacyCertificate = signatures?.fundIssuer.status === 'NOT_REQUIRED' && signatures.implementingOrg.status === 'NOT_REQUIRED';
    if (!signatures) { response.status(409).json({ success: false, message: 'Bản chứng từ đã ký chưa sẵn sàng.', errorCode: 'SIGNED_PDF_UNAVAILABLE' }); return; }
    const pdf = isLegacyCertificate
      ? await renderDonationCertificatePdf(certificate)
      : signatures.pdfStorageKey && signatures.pdfSha256 ? await signedPdfStore.get(signatures.pdfStorageKey) : null;
    if (!pdf || (!isLegacyCertificate && crypto.createHash('sha256').update(pdf).digest('hex') !== signatures.pdfSha256)) {
      response.status(409).json({ success: false, message: 'Bản chứng từ đã ký chưa sẵn sàng.', errorCode: 'SIGNED_PDF_UNAVAILABLE' });
      return;
    }
    response.status(200).setHeader('Content-Type', 'application/pdf').setHeader('Content-Disposition', `attachment; filename="DCP-Certificate-${certificateId}.pdf"`).setHeader('X-Content-Type-Options', 'nosniff').setHeader('Cache-Control', 'no-store').send(pdf);
  } catch (error) {
    if (error instanceof DonationCertificatePdfError) { response.status(409).json({ success: false, message: 'Chứng nhận chưa được phát hành', errorCode: error.message }); return; }
    throw error;
  }
}
