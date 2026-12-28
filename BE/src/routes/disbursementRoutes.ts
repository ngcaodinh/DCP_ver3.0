import { Router } from 'express';
import { handleGetOperatingFeeSummary } from '../controllers/operatingFeeSummaryController';
import { handleCreateOperatingFunding, handleListOperatingFunding, handleRecoverOperatingPaymentLink } from '../controllers/operatingFundingController';
import { handleCreateTreasuryCorrection, handleListTreasuryCorrections, handleGetTreasuryCorrection, handlePrepareTreasuryCorrectionSignature,
  handleSubmitTreasuryCorrectionSignature, handleApplyTreasuryCorrection } from '../controllers/treasuryCorrectionController';
import { handleCreateDaoFunding, handleListDaoFunding, handlePrepareDaoFunding, handleConfirmDaoFunding, handleRecoverDaoPaymentLink } from '../controllers/daoFundingController';
import { handleOpenDisbursementQueueException } from '../controllers/disbursementCommitteeController';
import { createAuthenticationMiddleware } from '../middleware/authenticationMiddleware';
import { createFreshRoleAuthorizationMiddleware, createRoleAuthorizationMiddleware } from '../middleware/roleAuthorizationMiddleware';
import { attachRequestMetadata } from '../middleware/ipMetadataMiddleware';
import { createRateLimitMiddleware } from '../middleware/rateLimitMiddleware';
import {
  handleDisbursementTransferWebhook,
  handleDisbursementTransferWebhookHealth,
  handleCreateDisbursementRequest,
  handleGetMyDisbursements,
  handleGetDisbursementDetail,
  handleGetDisbursementsByProject,
  handleGetMaxWithdrawable
} from '../controllers/disbursementController';
import { handleGetExecutivePendingDisbursements, handlePrepareDisbursementVoteSignature, handleRecoverDeadLetterDisbursementExecution, handleVoteOnDisbursement } from '../controllers/disbursementCommitteeController';
import { ADMIN_ROLE, EXECUTIVE_VOTER_ROLES } from '../constants/governanceRoles';
import {
  handleCreateEmergencyDisbursement,
  handleRegisterEmergencyVendor,
  handleRegisterEmergencyVndmsAttestation,
  handleSubmitEmergencyPostAudit
} from '../controllers/emergencyDisbursementController';
import { handleListEmergencyRequests, handleListEmergencyVendors, handleGetEmergencyRequest, handlePrepareEmergencyTransaction, handleConfirmEmergencyTransaction, handlePrepareEmergencySignature, handleSubmitEmergencySignature } from '../controllers/emergencyWorkflowController';
import { handleStartEmergencyCancellation, handlePrepareEmergencyCancellationSignature, handleSubmitEmergencyCancellationSignature } from '../controllers/emergencyWorkflowController';
import { handleStartEmergencyRecovery, handlePrepareEmergencyRecoverySignature, handleSubmitEmergencyRecoverySignature } from '../controllers/emergencyWorkflowController';
import { handlePrepareEmergencyGdacsSignature, handleSubmitEmergencyGdacsSignature } from '../controllers/emergencyWorkflowController';
import { handleListExecutorProjectDecisions, handleCreateExecutorProjectDecision, handleGetExecutorProjectDecision,
  handlePrepareExecutorProjectSignature, handleSubmitExecutorProjectSignature, handlePrepareExecutorProjectTransaction,
  handleConfirmExecutorProjectTransaction } from '../controllers/executorProjectDecisionController';

/**
 * Hàm khởi tạo router cho module disbursement.
 * Mục đích: tạo các endpoint API giải ngân multisig theo chuẩn MVC.
 */
export function createDisbursementRoutes(): Router {
  const router = Router();
  const authenticationMiddleware = createAuthenticationMiddleware();
  const transferWebhookRateLimit = createRateLimitMiddleware(60, 60 * 1000, {
    bucketName: 'disbursement-transfer-webhook'
  });
  const executivePendingRateLimit = createRateLimitMiddleware(120, 60 * 1000, { bucketName: 'executive-disbursement-pending' });
  const executiveSigningPayloadRateLimit = createRateLimitMiddleware(30, 60 * 1000, { bucketName: 'executive-disbursement-signing-payload' });
  const executiveVoteRateLimit = createRateLimitMiddleware(30, 60 * 1000, { bucketName: 'executive-disbursement-vote' });
  const executiveRecoveryRateLimit = createRateLimitMiddleware(10, 60 * 1000, { bucketName: 'executive-disbursement-recovery' });
  const emergencyCreateRateLimit = createRateLimitMiddleware(10, 60 * 1000, { bucketName: 'disbursement:emergency:create' });
  const emergencyVendorRateLimit = createRateLimitMiddleware(10, 60 * 1000, { bucketName: 'disbursement:emergency:vendor' });
  const emergencyVndmsAttestationRateLimit = createRateLimitMiddleware(10, 60 * 1000, { bucketName: 'disbursement:emergency:vndms-attestation' });
  const emergencyPostAuditRateLimit = createRateLimitMiddleware(10, 60 * 1000, { bucketName: 'disbursement:emergency:post-audit' });
  const emergencyReadRateLimit = createRateLimitMiddleware(120, 60 * 1000, { bucketName: 'disbursement:emergency:read' });
  const emergencyWriteRateLimit = createRateLimitMiddleware(30, 60 * 1000, { bucketName: 'disbursement:emergency:workflow' });
  const emergencyRoles = createFreshRoleAuthorizationMiddleware(['organizations', ADMIN_ROLE, ...EXECUTIVE_VOTER_ROLES, 'regulatory']);
  const projectDecisionOperators = createFreshRoleAuthorizationMiddleware([ADMIN_ROLE, ...EXECUTIVE_VOTER_ROLES, 'regulatory']);
  const daoFundingOperator = createFreshRoleAuthorizationMiddleware([ADMIN_ROLE]);
  const operatingFundingOperator = createFreshRoleAuthorizationMiddleware([ADMIN_ROLE, 'organizations']);
  router.get('/operating-fees/:requestId', authenticationMiddleware, operatingFundingOperator, emergencyReadRateLimit, handleGetOperatingFeeSummary);
  router.get('/operating-funding', authenticationMiddleware, operatingFundingOperator, emergencyReadRateLimit, handleListOperatingFunding);
  router.post('/operating-funding', authenticationMiddleware, operatingFundingOperator, emergencyCreateRateLimit, handleCreateOperatingFunding);
  router.post('/operating-funding/:fundingId/payment-link', authenticationMiddleware, operatingFundingOperator, emergencyWriteRateLimit, handleRecoverOperatingPaymentLink);
  const treasurySigners = createFreshRoleAuthorizationMiddleware([...EXECUTIVE_VOTER_ROLES, 'regulatory']);
  router.get('/treasury-corrections', authenticationMiddleware, projectDecisionOperators, emergencyReadRateLimit, handleListTreasuryCorrections);
  router.post('/treasury-corrections', authenticationMiddleware, daoFundingOperator, emergencyCreateRateLimit, handleCreateTreasuryCorrection);
  router.get('/treasury-corrections/:correctionId', authenticationMiddleware, projectDecisionOperators, emergencyWriteRateLimit, handleGetTreasuryCorrection);
  router.post('/treasury-corrections/:correctionId/signing-payload', authenticationMiddleware, treasurySigners, emergencyWriteRateLimit, handlePrepareTreasuryCorrectionSignature);
  router.post('/treasury-corrections/:correctionId/signatures', authenticationMiddleware, treasurySigners, emergencyWriteRateLimit, handleSubmitTreasuryCorrectionSignature);
  router.post('/treasury-corrections/:correctionId/apply', authenticationMiddleware, daoFundingOperator, emergencyWriteRateLimit, handleApplyTreasuryCorrection);
  router.get('/emergency-funding', authenticationMiddleware, daoFundingOperator, emergencyReadRateLimit, handleListDaoFunding);
  router.post('/emergency-funding', authenticationMiddleware, daoFundingOperator, emergencyCreateRateLimit, handleCreateDaoFunding);
  router.post('/emergency-funding/:fundingId/transaction', authenticationMiddleware, daoFundingOperator, emergencyWriteRateLimit, handlePrepareDaoFunding);
  router.post('/emergency-funding/:fundingId/confirm', authenticationMiddleware, daoFundingOperator, emergencyWriteRateLimit, handleConfirmDaoFunding);
  router.post('/emergency-funding/:fundingId/payment-link', authenticationMiddleware, daoFundingOperator, emergencyWriteRateLimit, handleRecoverDaoPaymentLink);
  router.post('/emergency/:emergencyRequestId/gdacs-exception/signing-payload', authenticationMiddleware, createFreshRoleAuthorizationMiddleware([...EXECUTIVE_VOTER_ROLES]), emergencyWriteRateLimit, handlePrepareEmergencyGdacsSignature);
  router.post('/emergency/:emergencyRequestId/gdacs-exception/signatures', authenticationMiddleware, createFreshRoleAuthorizationMiddleware([...EXECUTIVE_VOTER_ROLES]), emergencyWriteRateLimit, handleSubmitEmergencyGdacsSignature);
  router.post('/emergency/:emergencyRequestId/cancellation', authenticationMiddleware, createFreshRoleAuthorizationMiddleware([ADMIN_ROLE]), emergencyWriteRateLimit, handleStartEmergencyCancellation);
  router.post('/emergency/:emergencyRequestId/cancellation/signing-payload', authenticationMiddleware, emergencyRoles, emergencyWriteRateLimit, handlePrepareEmergencyCancellationSignature);
  router.post('/emergency/:emergencyRequestId/cancellation/signatures', authenticationMiddleware, emergencyRoles, emergencyWriteRateLimit, handleSubmitEmergencyCancellationSignature);
  router.post('/emergency/:emergencyRequestId/recovery', authenticationMiddleware, createFreshRoleAuthorizationMiddleware([ADMIN_ROLE]), emergencyWriteRateLimit, handleStartEmergencyRecovery);
  router.post('/emergency/:emergencyRequestId/recovery/signing-payload', authenticationMiddleware, emergencyRoles, emergencyWriteRateLimit, handlePrepareEmergencyRecoverySignature);
  router.post('/emergency/:emergencyRequestId/recovery/signatures', authenticationMiddleware, emergencyRoles, emergencyWriteRateLimit, handleSubmitEmergencyRecoverySignature);
  router.get('/project-decisions', authenticationMiddleware, emergencyRoles, emergencyReadRateLimit, handleListExecutorProjectDecisions);
  router.post('/project-decisions', authenticationMiddleware, projectDecisionOperators, emergencyWriteRateLimit, handleCreateExecutorProjectDecision);
  router.get('/project-decisions/:decisionId', authenticationMiddleware, emergencyRoles, emergencyReadRateLimit, handleGetExecutorProjectDecision);
  router.post('/project-decisions/:decisionId/signing-payload', authenticationMiddleware, createFreshRoleAuthorizationMiddleware([...EXECUTIVE_VOTER_ROLES]), executiveSigningPayloadRateLimit, handlePrepareExecutorProjectSignature);
  router.post('/project-decisions/:decisionId/signature', authenticationMiddleware, createFreshRoleAuthorizationMiddleware([...EXECUTIVE_VOTER_ROLES]), executiveVoteRateLimit, handleSubmitExecutorProjectSignature);
  router.post('/project-decisions/:decisionId/transaction', authenticationMiddleware, projectDecisionOperators, emergencyWriteRateLimit, handlePrepareExecutorProjectTransaction);
  router.post('/project-decisions/:decisionId/confirm', authenticationMiddleware, projectDecisionOperators, emergencyWriteRateLimit, handleConfirmExecutorProjectTransaction);

  /**
   * GET/POST /api/disbursement/webhook
   * Endpoint webhook FR8 cho callback transfer từ PayOS.
   * Quyen: cong khai (chi danh cho he thong PayOS callback).
   */
  router.get('/webhook', attachRequestMetadata(), transferWebhookRateLimit, handleDisbursementTransferWebhookHealth);
  router.post('/webhook', attachRequestMetadata(), transferWebhookRateLimit, handleDisbursementTransferWebhook);

  /**
   * POST /api/disbursement/create
   * Tao yeu cau rut tien (UC7.1).
   * Quyen: organizations (da KYC + Bank Account APPROVED).
   */
  router.post(
    '/create',
    authenticationMiddleware,
    createRoleAuthorizationMiddleware(['organizations']),
    handleCreateDisbursementRequest
  );

  /**
   * GET /api/disbursement/me
   * Lay danh sach yeu cau cua to chuc.
   * Quyen: organizations.
   */
  router.get(
    '/me',
    authenticationMiddleware,
    createRoleAuthorizationMiddleware(['organizations']),
    handleGetMyDisbursements
  );

  /** Các route vote phải đứng trước /:requestId để Express không hiểu executive là requestId. */
  router.get('/executive/pending', authenticationMiddleware, createFreshRoleAuthorizationMiddleware([...EXECUTIVE_VOTER_ROLES]), executivePendingRateLimit, handleGetExecutivePendingDisbursements);
  router.post('/executive/:requestId/signing-payload', authenticationMiddleware, createFreshRoleAuthorizationMiddleware([...EXECUTIVE_VOTER_ROLES]), executiveSigningPayloadRateLimit, handlePrepareDisbursementVoteSignature);
  router.post('/executive/:requestId/vote', authenticationMiddleware, createFreshRoleAuthorizationMiddleware([...EXECUTIVE_VOTER_ROLES]), executiveVoteRateLimit, handleVoteOnDisbursement);
  router.post('/executive/:requestId/queue-exception', authenticationMiddleware, createFreshRoleAuthorizationMiddleware([...EXECUTIVE_VOTER_ROLES]), executiveVoteRateLimit, handleOpenDisbursementQueueException);
  router.post('/admin/executive/:requestId/recover-execution', authenticationMiddleware, createFreshRoleAuthorizationMiddleware([ADMIN_ROLE]), executiveRecoveryRateLimit, handleRecoverDeadLetterDisbursementExecution);

  /** GET số dư khả dụng phải đứng trước dynamic :requestId. */
  router.get(
    '/max-withdrawable/:projectId',
    authenticationMiddleware,
    createRoleAuthorizationMiddleware(['organizations']),
    handleGetMaxWithdrawable
  );

  /**
   * GET /api/disbursement/project/:projectId
   * Lay lich su giai ngan theo du an.
   * Quyen: cong khai (khong can dang nhap).
   */
  router.get(
    '/project/:projectId',
    handleGetDisbursementsByProject
  );
  router.post(
    '/emergency/vendors',
    authenticationMiddleware,
    createFreshRoleAuthorizationMiddleware([ADMIN_ROLE, 'regulatory']),
    emergencyVendorRateLimit,
    handleRegisterEmergencyVendor
  );
  router.get('/emergency/vendors', authenticationMiddleware, emergencyRoles, emergencyReadRateLimit, handleListEmergencyVendors);
  router.get('/emergency', authenticationMiddleware, emergencyRoles, emergencyReadRateLimit, handleListEmergencyRequests);
  router.get('/emergency/:emergencyRequestId', authenticationMiddleware, emergencyRoles, emergencyReadRateLimit, handleGetEmergencyRequest);
  router.post('/emergency/:emergencyRequestId/transaction', authenticationMiddleware, emergencyRoles, emergencyWriteRateLimit, handlePrepareEmergencyTransaction);
  router.post('/emergency/:emergencyRequestId/confirm', authenticationMiddleware, emergencyRoles, emergencyWriteRateLimit, handleConfirmEmergencyTransaction);
  router.post('/emergency/:emergencyRequestId/signing-payload', authenticationMiddleware, emergencyRoles, emergencyWriteRateLimit, handlePrepareEmergencySignature);
  router.post('/emergency/:emergencyRequestId/signatures', authenticationMiddleware, emergencyRoles, emergencyWriteRateLimit, handleSubmitEmergencySignature);
  router.post(
    '/emergency/vndms-attestations',
    authenticationMiddleware,
    createFreshRoleAuthorizationMiddleware(['regulatory']),
    emergencyVndmsAttestationRateLimit,
    handleRegisterEmergencyVndmsAttestation
  );
  router.post(
    '/emergency',
    authenticationMiddleware,
    createFreshRoleAuthorizationMiddleware(['organizations']),
    emergencyCreateRateLimit,
    handleCreateEmergencyDisbursement
  );
  router.post(
    '/emergency/:emergencyRequestId/post-audit',
    authenticationMiddleware,
    createFreshRoleAuthorizationMiddleware(['organizations']),
    emergencyPostAuditRateLimit,
    handleSubmitEmergencyPostAudit
  );
  /**
   * GET /api/disbursement/:requestId
   * Lay chi tiet yeu cau.
   * Quyen: organizations hoặc Ủy ban trong snapshot.
   */
  router.get(
    '/:requestId',
    authenticationMiddleware,
    createFreshRoleAuthorizationMiddleware(['organizations', ...EXECUTIVE_VOTER_ROLES]),
    handleGetDisbursementDetail
  );
  return router;
}
