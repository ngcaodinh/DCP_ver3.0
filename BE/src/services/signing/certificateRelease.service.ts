import type { DonationCertificateRecord } from '../../models/donationCertificateModel';

/** Xác định chứng từ đã đủ điều kiện phát hành ra ngoài, không phụ thuộc đường gọi email hay PDF. */
export function isCertificateReleasable(record: DonationCertificateRecord): boolean {
  const signatures = record.signatures;
  // Migration phải hoàn tất trước deploy; thiếu state ký là dữ liệu không an toàn để phát hành.
  if (!signatures) return false;
  const { fundIssuer, implementingOrg } = signatures;
  return (fundIssuer.status === 'NOT_REQUIRED' && implementingOrg.status === 'NOT_REQUIRED')
    || (fundIssuer.status === 'SIGNED' && implementingOrg.status === 'SIGNED');
}
