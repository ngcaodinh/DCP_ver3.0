import type { Request, Response } from 'express';
import { z } from 'zod';
import { recordVerifiedOperatingFeeEvidence } from '../services/operatingFeeEvidence.service';
import { verifyOperatingFeeEvidenceWebhook } from '../utils/operatingFeeEvidenceWebhook';
import { ApplicationError } from '../utils/applicationError';
import { sendErrorFromUnknown, sendSuccessResponse } from '../utils/apiResponse';

const evidencePayloadSchema = z.object({
  evidenceId: z.string().min(1).max(200),
  disbursementRequestId: z.string().min(1).max(200),
  providerTransferId: z.string().min(1).max(200),
  sourceReference: z.string().min(1).max(200),
  event: z.enum(['FEE_SETTLED', 'FEE_REFUNDED']),
  approvedAmountVnd: z.string(), actualFeeVnd: z.string(), refundVnd: z.string(),
  evidenceHash: z.string().min(1).max(200),
  occurredAt: z.string().datetime({ offset: true }),
  proof: z.object({ data: z.record(z.unknown()), signature: z.string().min(1) }).strict(),
  organizationOwnerId: z.string().min(1).max(200),
  organizationTreasuryAccountHash: z.string().min(1).max(200),
  systemTreasuryAccountHash: z.string().min(1).max(200)
}).strict();

/** GET health không tiết lộ secret hoặc trạng thái nguồn tiền. */
export function handleOperatingFeeEvidenceHealth(_request: Request, response: Response): void {
  response.status(200).json({ enabled: process.env.ENABLE_OPERATING_FEE_LEDGER === 'true' });
}

/** Nhận normalized evidence đã ký từ adapter, không nhận raw webhook PayOS/ngân hàng. */
export async function handleOperatingFeeEvidenceWebhook(request: Request, response: Response): Promise<void> {
  try {
    if (process.env.ENABLE_OPERATING_FEE_LEDGER !== 'true') {
      throw new ApplicationError('Sổ phí chưa được bật sau nghiệm thu adapter.', 503, 'SIGNING_UNAVAILABLE');
    }
    const envelope = z.object({ data: z.record(z.unknown()), signature: z.string() }).strict().safeParse(request.body);
    if (!envelope.success || !verifyOperatingFeeEvidenceWebhook(envelope.data.data, envelope.data.signature)) {
      throw new ApplicationError('Chữ ký evidence phí không hợp lệ.', 403, 'INVALID_SIGNATURE');
    }
    const parsed = evidencePayloadSchema.safeParse(envelope.data.data);
    if (!parsed.success) throw new ApplicationError('Normalized evidence phí không hợp lệ.', 400, 'VALIDATION_ERROR');
    const result = await recordVerifiedOperatingFeeEvidence({ ...parsed.data, occurredAt: new Date(parsed.data.occurredAt) });
    sendSuccessResponse(response, 200, 'Đã ghi nhận evidence phí đã xác minh.', result);
  } catch (error) { sendErrorFromUnknown(response, error, 'Chưa ghi nhận được evidence phí.'); }
}
