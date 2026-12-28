import { Router } from 'express';
import { createFreshRoleAuthorizationMiddleware } from '../middleware/roleAuthorizationMiddleware';
import { handleSubmitDisbursementFieldVerification } from '../controllers/disbursementFieldVerificationController';
import { createAuthenticationMiddleware } from '../middleware/authenticationMiddleware';
import {
  createRoleAuthorizationMiddleware
} from '../middleware/roleAuthorizationMiddleware';
import { createRateLimitMiddleware } from '../middleware/rateLimitMiddleware';
import {
  handleGetGeofence,
  handleUpsertGeofence
} from '../controllers/oracleController';
import {
  handleClaimQrAnchorWindow,
  handleIssueQrAnchorWindow
} from '../controllers/qrAnchorWindowController';
import { createSbtTriggerRoutes } from './sbt-trigger.routes';

/** Hàm khởi tạo route oracle — xác minh EXIF GPS + quản lý geofence. */
export function createOracleRoutes(): Router {
  const router = Router();

  const authMiddleware = createAuthenticationMiddleware();
  router.post('/disbursement-field-verification', authMiddleware, createFreshRoleAuthorizationMiddleware(['auditor']),
    createRateLimitMiddleware(10, 60 * 60 * 1000, { bucketName: 'auditor:disbursement-field-verification' }), handleSubmitDisbursementFieldVerification);
  const orgMiddleware = createRoleAuthorizationMiddleware(['organizations']);
  const qrAnchorScanRoleMiddleware = createRoleAuthorizationMiddleware(['organizations', 'auditor']);
  const geofenceReadRoleMiddleware = createRoleAuthorizationMiddleware(['organizations', 'auditor', 'admin', 'regulatory']);

  // Chỉ còn geofence vì xác minh/ghi đè GPS đã ngừng sử dụng từ 2026-08-27.
  const geofenceReadRateLimit = createRateLimitMiddleware(120, 60 * 1000, { bucketName: 'oracle:geofence-read' });
  const geofenceWriteRateLimit = createRateLimitMiddleware(20, 60 * 1000, { bucketName: 'oracle:geofence-write' });
  const qrAnchorIssueRateLimit = createRateLimitMiddleware(20, 60 * 1000, { bucketName: 'oracle:qr-anchor-issue' });
  const qrAnchorScanRateLimit = createRateLimitMiddleware(30, 60 * 1000, { bucketName: 'oracle:qr-anchor-scan' });

  // Geofence read — org + admin + regulatory đều có thể xem
  router.get(
    '/geofence/:projectId',
    authMiddleware,
    geofenceReadRoleMiddleware,
    geofenceReadRateLimit,
    handleGetGeofence
  );

  // Geofence write — chỉ tổ chức mới được vẽ polygon (B5)
  router.post(
    '/geofence/:projectId',
    authMiddleware,
    orgMiddleware,
    geofenceWriteRateLimit,
    handleUpsertGeofence
  );

  // QR do tổ chức phát hành; token trong payload chỉ hợp lệ một lần và tối đa trong cửa sổ server.
  router.post(
    '/qr-anchors/:projectId/field-sessions/:fieldSessionId',
    authMiddleware,
    orgMiddleware,
    qrAnchorIssueRateLimit,
    handleIssueQrAnchorWindow
  );

  // Auditor hoặc tổ chức mở session có thể quét, còn service ràng buộc đúng chủ field session.
  router.post(
    '/qr-anchors/:qrAnchorWindowId/scan',
    authMiddleware,
    qrAnchorScanRoleMiddleware,
    qrAnchorScanRateLimit,
    handleClaimQrAnchorWindow
  );

  // SBT trigger — Oracle trigger mint SBT sau khi verify thành công (C3)
  // Route được mount trong createOracleRoutes nên full path là /api/oracle/sbt-trigger
  router.use(createSbtTriggerRoutes());

  return router;
}
