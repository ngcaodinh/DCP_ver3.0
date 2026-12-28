import { createHmac, timingSafeEqual } from 'node:crypto';
import { ApplicationError } from './applicationError';

function webhookSecret(): string {
  const secret = process.env.OPERATING_FEE_EVIDENCE_WEBHOOK_SECRET?.trim();
  if (!secret || secret.length < 32) {
    throw new ApplicationError('Chưa cấu hình secret webhook evidence phí.', 503, 'SIGNING_UNAVAILABLE');
  }
  return secret;
}

function sortCanonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortCanonical);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, item]) => [key, sortCanonical(item)]));
}

/** Chuỗi ký canonical cho adapter trung gian; không phụ thuộc schema riêng của PayOS/ngân hàng. */
export function canonicalizeOperatingFeeEvidencePayload(payload: Record<string, unknown>): string {
  return JSON.stringify(sortCanonical(payload));
}

/** Ký payload normalized ở adapter đã xác minh nguồn; secret không được đưa vào FE. */
export function signOperatingFeeEvidenceWebhook(payload: Record<string, unknown>): string {
  return createHmac('sha256', webhookSecret())
    .update(canonicalizeOperatingFeeEvidencePayload(payload))
    .digest('hex');
}

/** So sánh HMAC constant-time, từ chối chữ ký sai độ dài trước timingSafeEqual. */
export function verifyOperatingFeeEvidenceWebhook(payload: Record<string, unknown>, signature: unknown): boolean {
  if (typeof signature !== 'string' || !/^[a-fA-F0-9]{64}$/.test(signature)) return false;
  let expected: string;
  try { expected = signOperatingFeeEvidenceWebhook(payload); } catch { return false; }
  const actualBuffer = Buffer.from(signature, 'hex');
  const expectedBuffer = Buffer.from(expected, 'hex');
  return actualBuffer.length === expectedBuffer.length && timingSafeEqual(actualBuffer, expectedBuffer);
}
