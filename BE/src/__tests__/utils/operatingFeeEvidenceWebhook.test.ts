import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  canonicalizeOperatingFeeEvidencePayload,
  signOperatingFeeEvidenceWebhook,
  verifyOperatingFeeEvidenceWebhook
} from '../../utils/operatingFeeEvidenceWebhook';

const secret = 'operating-fee-evidence-secret-for-local-tests-32';

describe('HMAC normalized evidence phí', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('canonicalize ổn định thứ tự object và giữ thứ tự array', () => {
    expect(canonicalizeOperatingFeeEvidencePayload({ z: 1, a: { y: 2, x: 3 }, list: [{ b: 1, a: 2 }] }))
      .toBe('{"a":{"x":3,"y":2},"list":[{"a":2,"b":1}],"z":1}');
  });

  it('ký và xác minh payload nguyên vẹn', () => {
    vi.stubEnv('OPERATING_FEE_EVIDENCE_WEBHOOK_SECRET', secret);
    const payload = { evidenceId: 'e-1', amountVnd: '2001', proof: { source: 'adapter' } };
    const signature = signOperatingFeeEvidenceWebhook(payload);
    expect(signature).toMatch(/^[a-f0-9]{64}$/);
    expect(verifyOperatingFeeEvidenceWebhook(payload, signature)).toBe(true);
  });

  it('từ chối payload bị sửa dù giữ chữ ký cũ', () => {
    vi.stubEnv('OPERATING_FEE_EVIDENCE_WEBHOOK_SECRET', secret);
    const signature = signOperatingFeeEvidenceWebhook({ evidenceId: 'e-1' });
    expect(verifyOperatingFeeEvidenceWebhook({ evidenceId: 'e-2' }, signature)).toBe(false);
  });

  it.each(['00', 'z'.repeat(64), ''])('từ chối chữ ký có định dạng %s', signature => {
    vi.stubEnv('OPERATING_FEE_EVIDENCE_WEBHOOK_SECRET', secret);
    expect(verifyOperatingFeeEvidenceWebhook({ evidenceId: 'e-1' }, signature)).toBe(false);
  });

  it('từ chối khi thiếu secret', () => {
    expect(verifyOperatingFeeEvidenceWebhook({ evidenceId: 'e-1' }, '0'.repeat(64))).toBe(false);
  });

  it('không ký khi secret ngắn hoặc thiếu', () => {
    vi.stubEnv('OPERATING_FEE_EVIDENCE_WEBHOOK_SECRET', 'short');
    expect(() => signOperatingFeeEvidenceWebhook({ evidenceId: 'e-1' })).toThrow('secret webhook');
  });
});
