import { Router } from 'express';
import { attachRequestMetadata } from '../../middleware/ipMetadataMiddleware';
import { createRateLimitMiddleware } from '../../middleware/rateLimitMiddleware';
import { handleOperatingFeeEvidenceHealth, handleOperatingFeeEvidenceWebhook } from '../../controllers/operatingFeeEvidenceController';

/** Router cho adapter evidence normalized; không dùng chung với webhook PayOS raw. */
export function createOperatingFeeEvidenceRoutes(): Router {
  const router = Router();
  const rateLimit = createRateLimitMiddleware(60, 60 * 1000, { bucketName: 'operating-fee-evidence-webhook' });
  router.get('/', attachRequestMetadata(), rateLimit, handleOperatingFeeEvidenceHealth);
  router.post('/', attachRequestMetadata(), rateLimit, handleOperatingFeeEvidenceWebhook);
  return router;
}
