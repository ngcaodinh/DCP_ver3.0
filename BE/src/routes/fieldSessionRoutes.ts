import { Router } from 'express';
import { handleAppendFieldSessionTrackPoints, handleCloseFieldSession, handleOpenFieldSession } from '../controllers/fieldSessionController';
import { createAuthenticationMiddleware } from '../middleware/authenticationMiddleware';
import { createFreshRoleAuthorizationMiddleware } from '../middleware/roleAuthorizationMiddleware';
import { createRateLimitMiddleware } from '../middleware/rateLimitMiddleware';

/** Khởi tạo route phiên thực địa với xác thực và rate limit riêng cho lưu track nền. */
export function createFieldSessionRoutes(): Router {
  const router = Router();
  const authenticationMiddleware = createAuthenticationMiddleware();
  const fieldOperatorMiddleware = createFreshRoleAuthorizationMiddleware(['auditor', 'organizations']);
  router.post('/', authenticationMiddleware, fieldOperatorMiddleware, createRateLimitMiddleware(10, 60 * 60 * 1000, { bucketName: 'field-session:open' }), handleOpenFieldSession);
  router.post('/:fieldSessionId/track-points', authenticationMiddleware, fieldOperatorMiddleware, createRateLimitMiddleware(120, 60 * 1000, { bucketName: 'field-session:track' }), handleAppendFieldSessionTrackPoints);
  router.post('/:fieldSessionId/close', authenticationMiddleware, fieldOperatorMiddleware, createRateLimitMiddleware(20, 60 * 60 * 1000, { bucketName: 'field-session:close' }), handleCloseFieldSession);
  return router;
}
