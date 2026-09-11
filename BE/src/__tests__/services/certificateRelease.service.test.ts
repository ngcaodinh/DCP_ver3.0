import { describe, expect, it } from 'vitest';
import type { DonationCertificateRecord } from '../../models/donationCertificateModel';
import { isCertificateReleasable } from '../../services/signing/certificateRelease.service';

/** Tạo record tối thiểu cho phép kiểm tra duy nhất bất biến phát hành chứng từ. */
function createCertificate(signatures: DonationCertificateRecord['signatures'] | undefined): DonationCertificateRecord {
  return { signatures } as DonationCertificateRecord;
}

describe('isCertificateReleasable', () => {
  it('fail-closed khi record thiếu signatures do migration chưa hoàn tất', () => {
    expect(isCertificateReleasable(createCertificate(undefined))).toBe(false);
  });

  it('cho phép chứng từ legacy sau migration khi cả hai bên NOT_REQUIRED', () => {
    expect(isCertificateReleasable(createCertificate({
      fundIssuer: { status: 'NOT_REQUIRED', attemptCount: 0 },
      implementingOrg: { status: 'NOT_REQUIRED', attemptCount: 0 }
    }))).toBe(true);
  });

  it('chỉ cho phép chứng từ cần ký khi cả hai chủ thể đã SIGNED', () => {
    expect(isCertificateReleasable(createCertificate({
      fundIssuer: { status: 'SIGNED', attemptCount: 1 },
      implementingOrg: { status: 'PENDING_SIGNATURE', attemptCount: 0 }
    }))).toBe(false);
    expect(isCertificateReleasable(createCertificate({
      fundIssuer: { status: 'SIGNED', attemptCount: 1 },
      implementingOrg: { status: 'SIGNED', attemptCount: 1 }
    }))).toBe(true);
  });
});
