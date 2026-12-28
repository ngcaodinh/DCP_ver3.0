import type { Response } from 'express';
import { z } from 'zod';
import type { AuthenticatedRequest } from '../middleware/authenticationMiddleware';
import { findUserById } from '../models/authModel';
import { listEmergencyDisbursements } from '../models/emergencyDisbursementModel';
import { findEmergencyExecution } from '../models/emergencyExecutionModel';
import { findEmergencySignatures } from '../models/emergencySignatureModel';
import { listEmergencyVendors } from '../models/emergencyVendorModel';
import { getEmergencyChainContext, readEmergencyChainRequest } from '../services/emergencyChain.service';
import { confirmEmergencyFinalization, prepareEmergencyFinalization } from '../services/emergencyPayout.service';
import { prepareEmergencyApproval, prepareEmergencySignature, submitEmergencySignature } from '../services/emergencySigning.service';
import { assertEmergencyChainBinding, computeEmergencyVendorReference, confirmEmergencyTransaction, getAuthorizedEmergencyRecord, prepareEmergencyCreation, prepareEmergencyDraw } from '../services/emergencyWorkflow.service';
import { ApplicationError } from '../utils/applicationError';
import { sendErrorFromUnknown, sendSuccessResponse } from '../utils/apiResponse';
import { findEmergencyCancellationSignatures } from '../models/emergencyCancellationSignatureModel';
import { confirmEmergencyCancellation, prepareEmergencyCancellation, prepareEmergencyCancellationSignature, startEmergencyCancellation, submitEmergencyCancellationSignature } from '../services/emergencyCancellation.service';
import { confirmEmergencyRecovery, getEmergencyRecoveryProgress, prepareEmergencyRecovery, prepareEmergencyRecoverySignature, startEmergencyRecovery, submitEmergencyRecoverySignature } from '../services/emergencyRecovery.service';
import { getEmergencyGdacsProgress, prepareEmergencyGdacsSignature, submitEmergencyGdacsSignature } from '../services/emergencyGdacsException.service';

const idSchema = z.string().uuid();
const pageSchema = z.coerce.number().int().min(1).max(10_000).default(1);
const actionSchema = z.object({ action: z.enum(['CREATE', 'DRAW', 'RESCHEDULE', 'EXPIRE', 'APPROVE', 'FINALIZE', 'CANCEL', 'RECOVER']) }).strict();
const confirmationSchema = z.object({ stage: z.enum(['CREATE', 'APPROVE', 'FINALIZE', 'DRAW', 'RESCHEDULE', 'EXPIRE', 'CANCEL', 'RECOVER']), transactionHash: z.string().regex(/^0x[\da-fA-F]{64}$/) }).strict();
const signatureSchema = z.object({ signingRequestId: z.string().uuid(), signature: z.string().regex(/^0x(?:[\da-fA-F]{2})+$/).max(8194) }).strict();

/** Lấy actor và mã hồ sơ đã chuẩn hóa để không đưa object tùy ý vào truy vấn MongoDB. */
function getWorkflowActor(request: AuthenticatedRequest): { userId: string; emergencyRequestId: string } {
  if (!request.authenticatedUser) throw new ApplicationError('Cần đăng nhập.', 401, 'UNAUTHENTICATED');
  const parsed = idSchema.safeParse(request.params.emergencyRequestId);
  if (!parsed.success) throw new ApplicationError('Mã hồ sơ CERF không hợp lệ.', 400, 'VALIDATION_ERROR');
  return { userId: request.authenticatedUser.userId, emergencyRequestId: parsed.data };
}

/** Trả danh sách riêng cho tổ chức và danh sách giám sát có phân trang cho cán bộ được phép. */
export async function handleListEmergencyRequests(request: AuthenticatedRequest, response: Response): Promise<void> {
  try {
    const user = await findUserById(request.authenticatedUser?.userId || '');
    const page = pageSchema.safeParse(request.query.page);
    if (!user || user.accountStatus !== 'ACTIVE') throw new ApplicationError('Cần đăng nhập.', 401, 'UNAUTHENTICATED');
    if (!page.success) throw new ApplicationError('Trang không hợp lệ.', 400, 'VALIDATION_ERROR');
    const items = await listEmergencyDisbursements(user.role === 'organizations' ? user.id : null, page.data);
    sendSuccessResponse(response, 200, 'Danh sách hồ sơ CERF.', { items, page: page.data, pageSize: 25 });
  } catch (error) { sendErrorFromUnknown(response, error, 'Không thể đọc hồ sơ CERF.'); }
}

/** Trả chi tiết theo projection, không lộ chữ ký hoặc số tài khoản ngân hàng. */
export async function handleGetEmergencyRequest(request: AuthenticatedRequest, response: Response): Promise<void> {
  try {
    const actor = getWorkflowActor(request);
    const { user, record } = await getAuthorizedEmergencyRecord(actor.userId, actor.emergencyRequestId);
    const [execution, signatures] = await Promise.all([findEmergencyExecution(record.emergencyRequestId), findEmergencySignatures(record.emergencyRequestId)]);
    const [context, vendorRef] = await Promise.all([getEmergencyChainContext(), computeEmergencyVendorReference(record)]);
    let chain = null;
    if (execution) {
      const snapshot = await readEmergencyChainRequest(context, execution.onChainRequestId);
      assertEmergencyChainBinding(context, execution, snapshot, record);
      chain = { chainId: context.chainId, vaultAddress: context.vaultAddress, confirmations: context.confirmations,
        requestId: execution.onChainRequestId, drawnMember: snapshot.drawnMember, drawBlock: snapshot.drawBlock.toString(),
        memberResponseDeadline: snapshot.memberResponseDeadline.toString(), committeeEpoch: snapshot.committeeEpoch.toString(),
        approved: snapshot.approved, executed: snapshot.executed, expired: snapshot.expired,
        rescheduleCount: Number(snapshot.rescheduleCount), creationTransactionHash: execution.creationTransactionHash,
        approvalTransactionHash: execution.approvalTransactionHash, finalizedTransactionHash: execution.finalizedTransactionHash,
        finalizationSubmittedHash: execution.finalizationSubmittedHash ?? null,
        payoutStatus: execution.payoutStatus, payoutStartedAt: execution.payoutStartedAt, evidenceLockId: execution.evidenceLockId ?? null,
        signedRoles: signatures.filter(signature => signature.chainId === context.chainId && signature.vaultAddress.toLowerCase() === context.vaultAddress.toLowerCase() && signature.committeeEpoch === snapshot.committeeEpoch.toString() && signature.drawnMember.toLowerCase() === snapshot.drawnMember.toLowerCase()).map(signature => signature.signerRole) };
    }
    const cancellationSignatures = execution?.cancellation ? await findEmergencyCancellationSignatures(record.emergencyRequestId) : [];
    const recovery = execution?.cancellation?.recoveryRequestedAt ? await getEmergencyRecoveryProgress(context, execution) : null;
    const gdacsProgress = record.gdacsException ? await getEmergencyGdacsProgress(record, context) : null;
    sendSuccessResponse(response, 200, 'Chi tiết hồ sơ CERF.', {
      emergencyRequestId: record.emergencyRequestId, projectId: record.projectId, vendorId: record.vendorId,
      deployment: { chainId: context.chainId, vaultAddress: context.vaultAddress }, vendorRef,
      amount: record.amount, category: record.category, timeCriticalAt: record.timeCriticalAt, timeCriticalBasis: record.timeCriticalBasis,
      status: record.status, gdacsEvidence: record.gdacsEvidence, vndmsPublicationUrl: record.vndmsPublicationUrl,
      gdacsException: record.gdacsException ? { reason: record.gdacsException.reason, disasterFromAt: record.gdacsException.disasterFromAt,
        outageObservedAt: record.gdacsException.outageObservedAt, ...gdacsProgress } : null,
      vndmsEvidenceCid: record.vndmsEvidenceCid, postAuditDeadline: record.postAuditDeadline,
      postAuditEscalation: record.postAuditEscalation ? { openedAt: record.postAuditEscalation.openedAt, lockId: record.postAuditEscalation.lockId } : null,
      postAuditClearedAt: record.postAuditClearedAt || null,
      postAuditNote: record.postAuditNote || '',
      postAuditPhotos: (record.postAuditPhotos || []).map(photo => ({ cid: photo.cid, capturedAt: photo.capturedAt, gps: photo.gps, accuracyMeters: photo.accuracyMeters,
        isLowAccuracyOverride: photo.isLowAccuracyOverride, lowAccuracyReason: photo.lowAccuracyReason, assuranceLevel: photo.assuranceLevel ?? null,
        assuranceConflict: photo.assuranceConflict ?? null, uncertaintyRadiusMeters: photo.uncertaintyRadiusMeters ?? null })),
      cancellation: execution?.cancellation ? { reason: execution.cancellation.reason, reasonHash: execution.cancellation.reasonHash,
        requestedAt: execution.cancellation.requestedAt, transactionHash: execution.cancelledTransactionHash ?? null,
        recovery,
        signedRoles: cancellationSignatures.filter(item => item.reasonHash === execution.cancellation?.reasonHash).map(item => item.signerRole) } : null,
      postAuditEvidenceCids: record.postAuditEvidenceCids, isOwner: record.createdBy === user.id, role: user.role, chain
    });
  } catch (error) { sendErrorFromUnknown(response, error, 'Không thể đọc chi tiết CERF.'); }
}

/** Liệt kê vendor để tổ chức chọn pháp nhân đã xác minh, không tự nhập người nhận. */
export async function handleListEmergencyVendors(request: AuthenticatedRequest, response: Response): Promise<void> {
  try {
    const page = pageSchema.safeParse(request.query.page);
    if (!page.success) throw new ApplicationError('Trang không hợp lệ.', 400, 'VALIDATION_ERROR');
    sendSuccessResponse(response, 200, 'Danh sách nhà cung cấp.', { items: await listEmergencyVendors(page.data), page: page.data, pageSize: 25 });
  } catch (error) { sendErrorFromUnknown(response, error, 'Không thể đọc danh sách vendor.'); }
}

/** Dựng giao dịch cho MetaMask sau các cổng nghiệp vụ và quyền on-chain tương ứng. */
export async function handlePrepareEmergencyTransaction(request: AuthenticatedRequest, response: Response): Promise<void> {
  try {
    const actor = getWorkflowActor(request);
    const parsed = actionSchema.safeParse(request.body);
    if (!parsed.success) throw new ApplicationError('Thao tác không hợp lệ.', 400, 'VALIDATION_ERROR');
    const action = parsed.data.action;
    const transaction = action === 'CREATE' ? await prepareEmergencyCreation(actor.userId, actor.emergencyRequestId)
      : action === 'APPROVE' ? await prepareEmergencyApproval(actor.userId, actor.emergencyRequestId)
      : action === 'FINALIZE' ? await prepareEmergencyFinalization(actor.userId, actor.emergencyRequestId)
      : action === 'CANCEL' ? await prepareEmergencyCancellation(actor.userId, actor.emergencyRequestId)
      : action === 'RECOVER' ? await prepareEmergencyRecovery(actor.userId, actor.emergencyRequestId)
      : await prepareEmergencyDraw(actor.userId, actor.emergencyRequestId, action);
    sendSuccessResponse(response, 200, 'Giao dịch sẵn sàng để kiểm tra trong MetaMask.', transaction);
  } catch (error) { sendErrorFromUnknown(response, error, 'Không thể chuẩn bị giao dịch CERF.'); }
}

/** Xác nhận receipt từ đúng Vault; không cho client đánh dấu APPROVED hoặc PAID trực tiếp. */
export async function handleConfirmEmergencyTransaction(request: AuthenticatedRequest, response: Response): Promise<void> {
  try {
    const actor = getWorkflowActor(request);
    const parsed = confirmationSchema.safeParse(request.body);
    if (!parsed.success) throw new ApplicationError('Thông tin giao dịch không hợp lệ.', 400, 'VALIDATION_ERROR');
    if (parsed.data.stage === 'FINALIZE') await confirmEmergencyFinalization(actor.userId, actor.emergencyRequestId, parsed.data.transactionHash);
    else if (parsed.data.stage === 'CANCEL') await confirmEmergencyCancellation(actor.userId, actor.emergencyRequestId, parsed.data.transactionHash);
    else if (parsed.data.stage === 'RECOVER') await confirmEmergencyRecovery(actor.userId, actor.emergencyRequestId, parsed.data.transactionHash);
    else await confirmEmergencyTransaction(actor.userId, actor.emergencyRequestId, parsed.data.transactionHash, parsed.data.stage);
    sendSuccessResponse(response, 200, 'Đã xác nhận giao dịch CERF.', {});
  } catch (error) { sendErrorFromUnknown(response, error, 'Không thể xác nhận giao dịch CERF.'); }
}

/** Mở khóa hủy trước dispatch bằng lý do đã kiểm tra; service kiểm quyền FINALIZER trên chuỗi. */
export async function handleStartEmergencyCancellation(request: AuthenticatedRequest, response: Response): Promise<void> {
  try {
    const actor = getWorkflowActor(request);
    const parsed = z.object({ reason: z.string().trim().min(20).max(1000) }).strict().safeParse(request.body);
    if (!parsed.success) throw new ApplicationError('Lý do hủy cần từ 20 đến 1.000 ký tự.', 400, 'VALIDATION_ERROR');
    await startEmergencyCancellation(actor.userId, actor.emergencyRequestId, parsed.data.reason);
    sendSuccessResponse(response, 200, 'Đã giữ khoản chi để ký hủy.', {});
  } catch (error) { sendErrorFromUnknown(response, error, 'Không thể mở yêu cầu hủy.'); }
}

/** Cấp challenge hủy riêng, chỉ đúng ba ví gốc mới được ký. */
export async function handlePrepareEmergencyCancellationSignature(request: AuthenticatedRequest, response: Response): Promise<void> {
  try {
    const actor = getWorkflowActor(request);
    sendSuccessResponse(response, 200, 'Payload hủy CERF.', await prepareEmergencyCancellationSignature(actor.userId, actor.emergencyRequestId));
  } catch (error) { sendErrorFromUnknown(response, error, 'Không thể chuẩn bị chữ ký hủy.'); }
}

/** Nhận chữ ký hủy độc lập và tiêu thụ challenge đúng một lần. */
export async function handleSubmitEmergencyCancellationSignature(request: AuthenticatedRequest, response: Response): Promise<void> {
  try {
    const actor = getWorkflowActor(request);
    const parsed = signatureSchema.safeParse(request.body);
    if (!parsed.success) throw new ApplicationError('Chữ ký không hợp lệ.', 400, 'VALIDATION_ERROR');
    await submitEmergencyCancellationSignature(actor.userId, actor.emergencyRequestId, parsed.data.signingRequestId, parsed.data.signature);
    sendSuccessResponse(response, 200, 'Đã ghi nhận chữ ký hủy.', {});
  } catch (error) { sendErrorFromUnknown(response, error, 'Không thể ghi nhận chữ ký hủy.'); }
}

/** Mở recovery khi thiếu ví ký gốc; backend giữ nguyên khóa và lý do hủy. */
export async function handleStartEmergencyRecovery(request: AuthenticatedRequest, response: Response): Promise<void> {
  try {
    const actor = getWorkflowActor(request);
    if (!z.object({}).strict().safeParse(request.body).success) throw new ApplicationError('Không nhận nội dung thay đổi lý do hoặc trạng thái chi.', 400, 'VALIDATION_ERROR');
    await startEmergencyRecovery(actor.userId, actor.emergencyRequestId);
    sendSuccessResponse(response, 200, 'Đã chuyển sang recovery 5/5 và Regulatory.', {});
  } catch (error) { sendErrorFromUnknown(response, error, 'Không thể mở recovery.'); }
}

/** Cấp payload recovery theo năm ghế hiện tại và Regulatory độc lập. */
export async function handlePrepareEmergencyRecoverySignature(request: AuthenticatedRequest, response: Response): Promise<void> {
  try {
    const actor = getWorkflowActor(request);
    sendSuccessResponse(response, 200, 'Payload recovery CERF.', await prepareEmergencyRecoverySignature(actor.userId, actor.emergencyRequestId));
  } catch (error) { sendErrorFromUnknown(response, error, 'Không thể chuẩn bị chữ ký recovery.'); }
}

/** Ghi chữ ký recovery vào challenge riêng, không chấp nhận chữ ký hủy thường. */
export async function handleSubmitEmergencyRecoverySignature(request: AuthenticatedRequest, response: Response): Promise<void> {
  try {
    const actor = getWorkflowActor(request);
    const parsed = signatureSchema.safeParse(request.body);
    if (!parsed.success) throw new ApplicationError('Chữ ký recovery không hợp lệ.', 400, 'VALIDATION_ERROR');
    await submitEmergencyRecoverySignature(actor.userId, actor.emergencyRequestId, parsed.data.signingRequestId, parsed.data.signature);
    sendSuccessResponse(response, 200, 'Đã ghi nhận chữ ký recovery.', {});
  } catch (error) { sendErrorFromUnknown(response, error, 'Không thể ghi nhận chữ ký recovery.'); }
}

/** Cấp challenge ngoại lệ GDACS tách khỏi chữ ký chi, chỉ cho Chair/Member hiện hành. */
export async function handlePrepareEmergencyGdacsSignature(request: AuthenticatedRequest, response: Response): Promise<void> {
  try {
    const actor = getWorkflowActor(request);
    sendSuccessResponse(response, 200, 'Payload ngoại lệ GDACS.', await prepareEmergencyGdacsSignature(actor.userId, actor.emergencyRequestId));
  } catch (error) { sendErrorFromUnknown(response, error, 'Không thể chuẩn bị ngoại lệ GDACS.'); }
}

/** Nhận và xác minh chữ ký ngoại lệ, không cho browser khai đã đủ quorum. */
export async function handleSubmitEmergencyGdacsSignature(request: AuthenticatedRequest, response: Response): Promise<void> {
  try {
    const actor = getWorkflowActor(request);
    const parsed = signatureSchema.safeParse(request.body);
    if (!parsed.success) throw new ApplicationError('Chữ ký ngoại lệ không hợp lệ.', 400, 'VALIDATION_ERROR');
    await submitEmergencyGdacsSignature(actor.userId, actor.emergencyRequestId, parsed.data.signingRequestId, parsed.data.signature);
    sendSuccessResponse(response, 200, 'Đã ghi nhận chữ ký ngoại lệ GDACS.', {});
  } catch (error) { sendErrorFromUnknown(response, error, 'Không thể ghi nhận ngoại lệ GDACS.'); }
}

/** Phát hành challenge do server kiểm soát để chỉ đúng ví đủ điều kiện nhận payload ký. */
export async function handlePrepareEmergencySignature(request: AuthenticatedRequest, response: Response): Promise<void> {
  try {
    const actor = getWorkflowActor(request);
    sendSuccessResponse(response, 200, 'Payload phê duyệt CERF.', await prepareEmergencySignature(actor.userId, actor.emergencyRequestId));
  } catch (error) { sendErrorFromUnknown(response, error, 'Không thể chuẩn bị chữ ký CERF.'); }
}

/** Nhận chữ ký độc lập và tiêu thụ challenge một lần. */
export async function handleSubmitEmergencySignature(request: AuthenticatedRequest, response: Response): Promise<void> {
  try {
    const actor = getWorkflowActor(request);
    const parsed = signatureSchema.safeParse(request.body);
    if (!parsed.success) throw new ApplicationError('Chữ ký không hợp lệ.', 400, 'VALIDATION_ERROR');
    await submitEmergencySignature(actor.userId, actor.emergencyRequestId, parsed.data.signingRequestId, parsed.data.signature);
    sendSuccessResponse(response, 200, 'Đã ghi nhận chữ ký CERF.', {});
  } catch (error) { sendErrorFromUnknown(response, error, 'Không thể ghi nhận chữ ký CERF.'); }
}
