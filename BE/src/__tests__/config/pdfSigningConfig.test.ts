import { afterEach, describe, expect, it } from 'vitest';
import { getPdfSigningConfig } from '../../config/pdfSigningConfig';

const originalEnvironment = { ...process.env };

/** Khôi phục environment sau mỗi case để config không làm bẩn test song song. */
function restoreEnvironment(): void {
  for (const key of Object.keys(process.env)) if (!(key in originalEnvironment)) delete process.env[key];
  Object.assign(process.env, originalEnvironment);
}

/** Đặt cấu hình DEMO tối thiểu và không dùng bất kỳ chứng thư thật nào. */
function setDemoEnvironment(overrides: Record<string, string> = {}): void {
  Object.assign(process.env, {
    PDF_SIGNING_ENABLED: 'true',
    PDF_SIGNING_MODE: 'DEMO',
    PDF_SIGNING_START_AT: '2026-10-01T00:00:00.000Z',
    DEMO_SIGNING_P12_PATH_DAO: 'C:/secrets/demo-dao.p12',
    DEMO_SIGNING_P12_PATH_ORG: 'C:/secrets/demo-org.p12',
    DEMO_SIGNING_P12_PASSPHRASE: 'test-only',
    ...overrides
  });
}

afterEach(restoreEnvironment);

describe('getPdfSigningConfig', () => {
  it('chế độ DEMO luôn dùng cấu hình PAdES demo và không có đường nâng thành chứng từ thuế', () => {
    setDemoEnvironment();

    expect(getPdfSigningConfig()).toMatchObject({ enabled: true, mode: 'DEMO', batchMax: 50 });
  });

  it('production thiếu thông tin VNPT phải thất bại ngay khi khởi tạo', () => {
    setDemoEnvironment({ PDF_SIGNING_MODE: 'PRODUCTION', VNPT_SMARTCA_BASE_URL: '' });

    expect(() => getPdfSigningConfig()).toThrow('VNPT_SMARTCA_BASE_URL');
  });

  it('production có đủ cấu hình vẫn bị chặn vì chưa có provider ký số và TSA được triển khai', () => {
    setDemoEnvironment({
      PDF_SIGNING_MODE: 'PRODUCTION',
      VNPT_SMARTCA_BASE_URL: 'https://smartca.example.test',
      VNPT_SMARTCA_SP_ID: 'test-service-provider',
      VNPT_SMARTCA_SP_PASSWORD: 'test-password',
      VNPT_SMARTCA_DAO_USER_ID: 'test-dao-user',
      VNPT_SMARTCA_DAO_SERIAL: 'test-serial',
      VNPT_SMARTCA_WEBHOOK_SECRET: 'test-webhook-secret'
    });

    expect(() => getPdfSigningConfig()).toThrow('PRODUCTION_SIGNING_NOT_SUPPORTED');
  });

  it('feature tắt không yêu cầu chứng thư hoặc thông tin VNPT', () => {
    process.env.PDF_SIGNING_ENABLED = 'false';
    process.env.PDF_SIGNING_MODE = 'invalid';
    process.env.PDF_SIGNING_BATCH_MAX = 'invalid';
    delete process.env.DEMO_SIGNING_P12_PATH_DAO;
    delete process.env.VNPT_SMARTCA_SP_ID;

    expect(getPdfSigningConfig()).toMatchObject({ enabled: false });
  });

  it.each(['0', 'invalid', '1.5'])('từ chối batch size không hợp lệ: %s', batchMax => {
    setDemoEnvironment({ PDF_SIGNING_BATCH_MAX: batchMax });

    expect(() => getPdfSigningConfig()).toThrow('PDF_SIGNING_BATCH_MAX');
  });
});
