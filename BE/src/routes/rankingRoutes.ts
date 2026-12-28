import { Router } from 'express';
import { handleGetCurrentRankingSnapshot, handleGetRankingV2, handleRecalculateRankingSnapshot } from '../controllers/rankingController';
import { handleGetTrustAdjustedRankings } from '../controllers/qfRankingController';
import {
  handleCreateQfRound,
  handleListQfRounds,
  handleGetQfRoundSnapshots,
  handleSettleQfRound,
  handleTransitionQfRound
} from '../controllers/qfMatchingController';
import { handleCreateQfAdvance, handleListQfAdvances } from '../controllers/qfAdvanceController';
import { createAuthenticationMiddleware, createOptionalAuthenticationMiddleware } from '../middleware/authenticationMiddleware';
import { attachRequestMetadata } from '../middleware/ipMetadataMiddleware';
import { createRateLimitMiddleware } from '../middleware/rateLimitMiddleware';
import { createFreshRoleAuthorizationMiddleware } from '../middleware/roleAuthorizationMiddleware';

/** Hàm khởi tạo route cho module ranking. Mục đích: gom API recalculate và API đọc bảng xếp hạng QF. */
export function createRankingRoutes(): Router {
  const router = Router();
  const authenticationMiddleware = createAuthenticationMiddleware();
  const optionalAuthenticationMiddleware = createOptionalAuthenticationMiddleware();
  const rankingAdminAuthorizationMiddleware = createFreshRoleAuthorizationMiddleware(['admin', 'regulatory']);
  const recalculateRateLimit = createRateLimitMiddleware(10, 60 * 1000, { bucketName: 'ranking:recalculate' });
  const getRankingRateLimit = createRateLimitMiddleware(120, 60 * 1000, { bucketName: 'ranking:get' });
  const getRankingV2RateLimit = createRateLimitMiddleware(120, 60 * 1000, { bucketName: 'ranking:get:v2' });
  const trustAdjustedRateLimit = createRateLimitMiddleware(120, 60 * 1000, { bucketName: 'ranking:trust-adjusted' });
  const qfRoundMutationRateLimit = createRateLimitMiddleware(20, 60 * 1000, { bucketName: 'ranking:qf-round:mutation' });
  const qfRoundPublicRateLimit = createRateLimitMiddleware(120, 60 * 1000, { bucketName: 'ranking:qf-round:public' });

  router.get('/', attachRequestMetadata(), getRankingRateLimit, handleGetCurrentRankingSnapshot);
  router.get('/v2', attachRequestMetadata(), getRankingV2RateLimit, handleGetRankingV2);
  router.get(
    '/trust-adjusted',
    attachRequestMetadata(),
    trustAdjustedRateLimit,
    optionalAuthenticationMiddleware,
    handleGetTrustAdjustedRankings
  );
  router.get('/qf-rounds/:roundId/snapshots', qfRoundPublicRateLimit, handleGetQfRoundSnapshots);
  router.get('/qf-rounds', qfRoundPublicRateLimit, handleListQfRounds);
  router.post(
    '/qf-rounds',
    authenticationMiddleware,
    rankingAdminAuthorizationMiddleware,
    qfRoundMutationRateLimit,
    handleCreateQfRound
  );
  router.patch(
    '/qf-rounds/:roundId/status',
    authenticationMiddleware,
    rankingAdminAuthorizationMiddleware,
    qfRoundMutationRateLimit,
    handleTransitionQfRound
  );
  router.post(
    '/qf-rounds/:roundId/settle',
    authenticationMiddleware,
    rankingAdminAuthorizationMiddleware,
    qfRoundMutationRateLimit,
    handleSettleQfRound
  );
  router.post(
    '/qf-advances',
    authenticationMiddleware,
    rankingAdminAuthorizationMiddleware,
    qfRoundMutationRateLimit,
    handleCreateQfAdvance
  );
  router.get('/qf-advances', authenticationMiddleware, rankingAdminAuthorizationMiddleware, getRankingRateLimit, handleListQfAdvances);
  router.post(
    '/recalculate',
    attachRequestMetadata(),
    authenticationMiddleware,
    rankingAdminAuthorizationMiddleware,
    recalculateRateLimit,
    handleRecalculateRankingSnapshot
  );

  return router;
}
