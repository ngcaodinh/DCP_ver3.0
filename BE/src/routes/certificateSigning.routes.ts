import { Router } from 'express';
import { handleCreateCertificateSigningBatch, handleGetCertificateSigningAudit, handleGetCertificateSigningBatch, handleGetCertificateSigningConfig, handleGetCertificateSigningQueue } from '../controllers/certificateSigningController';
import { createAuthenticationMiddleware } from '../middleware/authenticationMiddleware';
import { createFreshRoleAuthorizationMiddleware } from '../middleware/roleAuthorizationMiddleware';
import { createRateLimitMiddleware } from '../middleware/rateLimitMiddleware';

/** APIs chung của cổng ký DAO và cổng ký organization. Handler còn kiểm tra role-vs-requested signer role. */
export function createCertificateSigningRoutes(): Router {
  const router = Router();
  const authentication = createAuthenticationMiddleware();
  const signerAuthorization = createFreshRoleAuthorizationMiddleware(['admin', 'executive_chair', 'organizations']);
  const readLimit = createRateLimitMiddleware(60, 60_000, { bucketName: 'certificate-signing:read' });
  const createLimit = createRateLimitMiddleware(10, 60_000, { bucketName: 'certificate-signing:create' });
  router.use(authentication, signerAuthorization);
  router.get('/queue', readLimit, handleGetCertificateSigningQueue);
  router.post('/batches', createLimit, handleCreateCertificateSigningBatch);
  router.get('/batches/:batchId', readLimit, handleGetCertificateSigningBatch);
  router.get('/audit', readLimit, handleGetCertificateSigningAudit);
  router.get('/config', readLimit, handleGetCertificateSigningConfig);
  return router;
}
