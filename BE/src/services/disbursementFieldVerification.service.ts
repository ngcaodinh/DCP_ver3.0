import { commitEvidencePhotoReservations } from './evidencePhotoReservation.service';
import { findUserById } from '../models/authModel';
import { DisbursementMongoModel, getCompletedDisbursementSummaryByProjectId } from '../models/disbursementModel';
import { DisbursementFieldVerificationMongoModel, createDisbursementFieldVerification, findDisbursementFieldVerification } from '../models/disbursementFieldVerificationModel';
import { createEvidencePhotoRegistryRecordsFromRepository } from '../repositories/evidencePhotoRegistryRepository';
import { findProjectById } from '../repositories/projectRepository';
import { ApplicationError } from '../utils/applicationError';
import { runMongoTransaction } from '../utils/mongoTransaction';
import { cleanupCapturedEvidencePhotos, processCapturedEvidencePhotos, releaseCapturedEvidencePhotoReservations, type CapturedEvidencePhotoInput, type StoredEvidencePhoto } from './evidencePhotoCapture.service';
import { enqueueEvidencePostHocLocalization } from './evidencePostHocLocalization.service';
import { getLogger } from '../config/logger';

export interface SubmitDisbursementFieldVerification {
  projectId: string;
  batchIndex: number;
  note: string;
  vatInvoiceCid?: string;
  supplyContractCid?: string;
  photos: CapturedEvidencePhotoInput[];
  clientSubmittedAt: string;
}

/** Lấy đợt còn thiếu biên bản theo batch để danh sách auditor không phát sinh N+1. */
export async function getPendingFieldVerificationBatches(projectIds: string[]): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  if (!projectIds.length) return result;
  const completed = await DisbursementMongoModel.aggregate<{ _id: string; count: number }>([
    { $match: { projectId: { $in: projectIds }, status: 'COMPLETED' } },
    { $group: { _id: '$projectId', count: { $sum: 1 } } }
  ]).exec();
  if (!completed.length) return result;
  const verifications = await DisbursementFieldVerificationMongoModel.find({ $or: completed.map(row => ({ projectId: row._id, batchIndex: row.count + 1 })) },
    { _id: 0, projectId: 1, batchIndex: 1 }).lean<Array<{ projectId: string; batchIndex: number }>>().exec();
  const existing = new Set(verifications.map(item => `${item.projectId}:${item.batchIndex}`));
  for (const row of completed) if (!existing.has(`${row._id}:${row.count + 1}`)) result.set(row._id, row.count + 1);
  return result;
}

/** Nộp biên bản bất biến đúng đợt tiếp theo bằng pipeline camera/GPS hiện có. */
export async function submitDisbursementFieldVerification(auditorUserId: string, payload: SubmitDisbursementFieldVerification): Promise<{ verificationId: string }> {
  const auditor = await findUserById(auditorUserId);
  if (!auditor || auditor.accountStatus !== 'ACTIVE' || auditor.role !== 'auditor' || auditor.isSybil) {
    throw new ApplicationError('Chỉ Kiểm toán viên đang hoạt động được nộp biên bản.', 403, 'FORBIDDEN');
  }
  const project = await findProjectById(payload.projectId);
  if (!project) throw new ApplicationError('Không tìm thấy dự án.', 404, 'NOT_FOUND');
  if (project.status !== 'ACTIVE') throw new ApplicationError('Dự án phải đang hoạt động.', 409, 'INVALID_STATUS_TRANSITION');
  if (project.organizationId === auditorUserId) throw new ApplicationError('Không được tự xác minh dự án của mình.', 403, 'FORBIDDEN');
  const summary = await getCompletedDisbursementSummaryByProjectId(payload.projectId);
  if (payload.batchIndex < 2 || payload.batchIndex !== summary.completedCount + 1) {
    throw new ApplicationError('Chỉ được xác minh đợt tiếp theo sau đợt đã hoàn thành.', 409, 'INVALID_STATUS_TRANSITION');
  }
  if (await findDisbursementFieldVerification(payload.projectId, payload.batchIndex)) {
    throw new ApplicationError('Đợt này đã có biên bản thực địa.', 409, 'FIELD_VERIFICATION_ALREADY_EXISTS');
  }
  const serverReceivedAt = new Date();
  let photos: StoredEvidencePhoto[] = [];
  let committed = false;
  try {
    photos = await processCapturedEvidencePhotos({ photos: payload.photos, module: 'DISBURSEMENT_FIELD_VERIFICATION', ownerUserId: auditorUserId, projectId: payload.projectId, clientSubmittedAt: payload.clientSubmittedAt, serverReceivedAt });
    const result = await runMongoTransaction(async session => {
      const verification = await createDisbursementFieldVerification({
        projectId: payload.projectId, batchIndex: payload.batchIndex, auditorUserId, note: payload.note,
        vatInvoiceCid: payload.vatInvoiceCid || null, supplyContractCid: payload.supplyContractCid || null,
        photos: photos.map(({ lowAccuracyOverride, ...photo }) => ({ ...photo, isLowAccuracyOverride: lowAccuracyOverride })),
        submittedAt: serverReceivedAt
      }, session);
      await commitEvidencePhotoReservations(photos, auditorUserId, session);
      await createEvidencePhotoRegistryRecordsFromRepository(photos.map(photo => ({
        contentSha256: photo.contentSha256, cid: photo.cid, module: 'DISBURSEMENT_FIELD_VERIFICATION',
        ownerUserId: auditorUserId, refId: verification.verificationId, createdAt: serverReceivedAt
      })), session);
      return { verificationId: verification.verificationId };
    }, true);
    committed = true;
    // Lỗi enqueue sau commit không được xóa ảnh đã được biên bản tham chiếu.
    void enqueueEvidencePostHocLocalization({ photos, module: 'DISBURSEMENT_FIELD_VERIFICATION', refId: result.verificationId, projectId: payload.projectId })
      .catch(() => getLogger().error('Không thể xếp hậu kiểm biên bản theo đợt.', { verificationId: result.verificationId }));
    return result;
  } catch (error) {
    if (!committed) {
      await releaseCapturedEvidencePhotoReservations(photos, auditorUserId);
      await cleanupCapturedEvidencePhotos(photos);
    }
    const duplicate = error as { code?: number; keyPattern?: Record<string, unknown> };
    if (duplicate.code === 11000) {
      if (duplicate.keyPattern?.contentSha256 || duplicate.keyPattern?.cid) throw new ApplicationError('Ảnh đã được dùng cho hồ sơ khác.', 409, 'DUPLICATE_EVIDENCE_PHOTO');
      throw new ApplicationError('Đợt này đã có biên bản thực địa.', 409, 'FIELD_VERIFICATION_ALREADY_EXISTS');
    }
    throw error;
  }
}
