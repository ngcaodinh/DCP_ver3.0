import { commitEvidencePhotoReservations } from './evidencePhotoReservation.service';
import type { z } from 'zod';
import { findUserById } from '../models/authModel';
import { findEmergencyDisbursementById, submitEmergencyDisbursementPostAudit, type EmergencyDisbursementRecord } from '../models/emergencyDisbursementModel';
import { createEvidencePhotoRegistryRecordsFromRepository } from '../repositories/evidencePhotoRegistryRepository';
import { ApplicationError } from '../utils/applicationError';
import { runMongoTransaction } from '../utils/mongoTransaction';
import { emergencyPostAuditSchema } from '../validators/emergencyPostAuditValidator';
import { processCapturedEvidencePhotos, releaseCapturedEvidencePhotoReservations, cleanupCapturedEvidencePhotos, type StoredEvidencePhoto } from './evidencePhotoCapture.service';
import { enqueueEvidencePostHocLocalization } from './evidencePostHocLocalization.service';

/** Tiếp nhận hậu kiểm của đúng tổ chức, giữ ảnh L0–L4 và không tự mở khóa hoặc thay đổi tiền đã chi. */
export async function submitEmergencyPostAuditEvidence(payload: z.input<typeof emergencyPostAuditSchema> & { emergencyRequestId: string; organizationUserId: string }): Promise<EmergencyDisbursementRecord> {
  const { emergencyRequestId, organizationUserId, ...body } = payload;
  const parsed = emergencyPostAuditSchema.safeParse(body);
  if (!parsed.success) throw new ApplicationError('Cần ảnh camera và giải trình hậu kiểm từ 20 đến 2.000 ký tự.', 400, 'VALIDATION_ERROR');
  const [record, user] = await Promise.all([findEmergencyDisbursementById(emergencyRequestId), findUserById(organizationUserId)]);
  if (!user || user.role !== 'organizations' || user.accountStatus !== 'ACTIVE' || user.isSybil) throw new ApplicationError('Tài khoản tổ chức không còn đủ quyền nộp hậu kiểm.', 403, 'FORBIDDEN');
  if (!record) throw new ApplicationError('Không tìm thấy hồ sơ CERF.', 404, 'NOT_FOUND');
  if (record.createdBy !== organizationUserId) throw new ApplicationError('Không có quyền nộp hậu kiểm cho hồ sơ CERF này.', 403, 'FORBIDDEN');
  if (record.status !== 'PAID') throw new ApplicationError('Hồ sơ chưa được chi hoặc đã nộp hậu kiểm.', 409, 'CONFLICT');
  const now = new Date();
  let photos: StoredEvidencePhoto[] = [];
  try {
    photos = await processCapturedEvidencePhotos({ photos: parsed.data.photos, module: 'CERF_POST_AUDIT', ownerUserId: organizationUserId, projectId: record.projectId, clientSubmittedAt: parsed.data.clientSubmittedAt, serverReceivedAt: now });
    return await runMongoTransaction(async session => {
      const updated = await submitEmergencyDisbursementPostAudit(emergencyRequestId, {
        postAuditEvidenceCids: [...new Set([...photos.map(photo => photo.cid), ...parsed.data.evidenceCids])],
        postAuditPhotos: photos.map(({ lowAccuracyOverride, ...photo }) => ({ ...photo, isLowAccuracyOverride: lowAccuracyOverride })),
        postAuditNote: parsed.data.note
      }, session);
      if (!updated) throw new ApplicationError('Hậu kiểm đã được ghi nhận hoặc trạng thái hồ sơ vừa thay đổi.', 409, 'CONFLICT');
      // Registry và job phải cùng commit với hồ sơ; lỗi ở bất kỳ bước nào đều rollback trước cleanup.
      await commitEvidencePhotoReservations(photos, organizationUserId, session);
      await createEvidencePhotoRegistryRecordsFromRepository(photos.map(photo => ({ contentSha256: photo.contentSha256, cid: photo.cid, module: 'CERF_POST_AUDIT', ownerUserId: organizationUserId, refId: emergencyRequestId, createdAt: now })), session);
      await enqueueEvidencePostHocLocalization({ photos, module: 'CERF_POST_AUDIT', refId: emergencyRequestId, projectId: record.projectId }, session);
      return updated;
    }, true);
  } catch (error) {
    await releaseCapturedEvidencePhotoReservations(photos, organizationUserId);
    await cleanupCapturedEvidencePhotos(photos);
    if ((error as { code?: number }).code === 11000) throw new ApplicationError('Ảnh đã được dùng trong hồ sơ khác; kiểm tra lại chứng từ.', 409, 'DUPLICATE_SUBMISSION');
    throw error;
  }
}
