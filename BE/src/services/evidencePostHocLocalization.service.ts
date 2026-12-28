import { ASSURANCE_SEVERITY, determineAssuranceLevel, EVIDENCE_ASSURANCE_POLICY, type AssuranceLevel } from '../constants/evidenceAssurancePolicy';
import type { ConstraintBundle, PositioningSource } from '../constants/evidenceCapturePolicy';
import { AuditorFieldReportMongoModel } from '../models/auditorFieldReportModel';
import { AuditorListingVerificationMongoModel } from '../models/auditorListingVerificationModel';
import { DisbursementMongoModel } from '../models/disbursementModel';
import { DisbursementFieldVerificationMongoModel } from '../models/disbursementFieldVerificationModel';
import {
  claimNextEvidencePostHocLocalization,
  recoverStaleEvidencePostHocLocalizations,
  requeuePostHocLocalizationForClosedSession,
  waitForEvidencePostHocLocalizationSession,
  updateEvidencePostHocLocalization,
  upsertEvidencePostHocLocalization,
  type EvidencePostHocLocalizationRecord
} from '../models/evidencePostHocLocalizationModel';
import type { EvidencePhotoModule } from '../models/evidencePhotoRegistryModel';
import { FieldSessionMongoModel } from '../models/fieldSessionModel';
import { findGeofenceByProjectId } from '../models/projectGeofenceModel';
import { ProjectChallengeMongoModel } from '../models/projectChallengeModel';
import { ActiveProjectChallengeModel } from '../models/activeProjectChallengeModel';
import { EmergencyDisbursementMongoModel } from '../models/emergencyDisbursementModel';
import { buildReachabilityEllipse } from './reachabilityConstraint.service';
import type { StoredEvidencePhoto } from './evidencePhotoCapture.service';
import { recordAdminAuditLog } from './audit-log.service';
import type { ClientSession } from 'mongoose';

type LocalizableEvidencePhoto = {
  contentSha256: string;
  capturedAt: Date;
  accuracyMeters: number | null;
  positioningSource?: PositioningSource;
  fieldSessionId?: string | null;
  constraintBundle?: ConstraintBundle;
  isLowAccuracyOverride?: boolean;
  lowAccuracyOverride?: boolean;
  isClockSkewDegraded?: boolean;
  isGeolocationTimestampDegraded?: boolean;
};

/** Ghi hàng chờ ảnh L0/L1; dùng cùng session để hồ sơ và job không bị tách rời khi tiến trình dừng. */
export async function enqueueEvidencePostHocLocalization(input: {
  photos: StoredEvidencePhoto[];
  module: EvidencePhotoModule;
  refId: string;
  projectId: string;
}, session?: ClientSession): Promise<void> {
  const records = input.photos
    .filter(photo => photo.assuranceLevel === 'L0' || photo.assuranceLevel === 'L1')
    .map(photo => ({
      photoContentSha256: photo.contentSha256,
      module: input.module,
      refId: input.refId,
      projectId: input.projectId,
      fieldSessionId: photo.fieldSessionId || null,
      initialAssuranceLevel: photo.assuranceLevel,
      status: photo.fieldSessionId ? 'PENDING' as const : 'NO_IMPROVEMENT' as const
    }));
  if (session) {
    // MongoDB không hỗ trợ các thao tác song song trên cùng transaction.
    for (const record of records) await upsertEvidencePostHocLocalization(record, session);
  } else {
    await Promise.all(records.map(record => upsertEvidencePostHocLocalization(record)));
  }
}

/** Chạy một batch hậu kiểm nhỏ; chỉ phiên đã đóng mới được giải lại với tiêu điểm GNSS phía sau. */
export async function runEvidencePostHocLocalizationBatch(maxItems = 20): Promise<{ processed: number; resolved: number }> {
  await recoverStaleEvidencePostHocLocalizations();
  let processed = 0;
  let resolved = 0;
  for (let index = 0; index < maxItems; index += 1) {
    const job = await claimNextEvidencePostHocLocalization();
    if (!job) break;
    processed += 1;
    if (await processEvidencePostHocLocalization(job)) resolved += 1;
  }
  return { processed, resolved };
}

/** Giải lại một ảnh với elip hai tiêu điểm rồi cập nhật đúng phần tử mảng theo content hash. */
async function processEvidencePostHocLocalization(job: EvidencePostHocLocalizationRecord): Promise<boolean> {
  try {
    const session = job.fieldSessionId ? await FieldSessionMongoModel.findOne({ fieldSessionId: job.fieldSessionId }).lean().exec() : null;
    if (!session || session.status !== 'CLOSED') {
      await waitForEvidencePostHocLocalizationSession(job.photoContentSha256);
      // Close có thể xảy ra ngay sau lần đọc ACTIVE; kiểm tra lại để không bỏ lỡ wake-up duy nhất của session.
      const latestSession = job.fieldSessionId
        ? await FieldSessionMongoModel.findOne({ fieldSessionId: job.fieldSessionId }).lean().exec()
        : null;
      if (latestSession?.status === 'CLOSED' && job.fieldSessionId) {
        await requeuePostHocLocalizationForClosedSession(job.fieldSessionId);
      }
      return false;
    }
    const photo = await findLocalizableEvidencePhoto(job);
    if (!photo) {
      await updateEvidencePostHocLocalization(job.photoContentSha256, { status: 'FAILED', resolvedAssuranceLevel: null, lastError: 'Không tìm thấy ảnh nghiệp vụ tham chiếu.' });
      return false;
    }
    const reachability = await buildReachabilityEllipse({ sessionId: session.fieldSessionId, capturedAtMs: photo.capturedAt.getTime() });
    if (!reachability) {
      await updateEvidencePostHocLocalization(job.photoContentSha256, { status: 'NO_IMPROVEMENT', resolvedAssuranceLevel: null, lastError: 'Phiên chưa có đủ mốc GNSS tốt để dựng elip.' });
      return false;
    }
    const constraintBundle = [...(photo.constraintBundle || []).filter(constraint => constraint.kind !== 'REACHABILITY_ELLIPSE'), reachability];
    const positioningSource = photo.positioningSource || (photo.accuracyMeters === null ? 'NONE' : 'FUSED_UNKNOWN');
    const assurance = determineAssuranceLevel({
      constraintBundle,
      positioningSource,
      geofence: await findGeofenceByProjectId(job.projectId),
      isLowAccuracyOverride: Boolean(photo.isLowAccuracyOverride || photo.lowAccuracyOverride),
      fieldSessionId: job.fieldSessionId,
      accuracyMeters: photo.accuracyMeters,
      isClockSkewDegraded: Boolean(photo.isClockSkewDegraded),
      isGeolocationTimestampDegraded: Boolean(photo.isGeolocationTimestampDegraded)
    });
    const improved = isPostHocPromotion(job.initialAssuranceLevel, assurance.assuranceLevel);
    const shouldPersist = improved || Boolean(assurance.conflict);
    if (shouldPersist && !await updateLocalizedEvidencePhoto(job, constraintBundle, assurance.assuranceLevel, assurance.conflict, assurance.uncertaintyRadiusMeters)) {
      await updateEvidencePostHocLocalization(job.photoContentSha256, { status: 'FAILED', resolvedAssuranceLevel: null, lastError: 'Không tìm thấy ảnh để cập nhật hậu kiểm.' });
      return false;
    }
    await updateEvidencePostHocLocalization(job.photoContentSha256, {
      status: improved ? 'RESOLVED' : 'NO_IMPROVEMENT',
      resolvedAssuranceLevel: improved ? assurance.assuranceLevel : null,
      lastError: assurance.conflict
    });
    if (improved && assurance.assuranceLevel) await recordPostHocResolutionAudit(job, assurance.assuranceLevel);
    return improved;
  } catch (error) {
    const isExhausted = job.attemptCount >= EVIDENCE_ASSURANCE_POLICY.postHocMaximumAttempts;
    await updateEvidencePostHocLocalization(job.photoContentSha256, {
      status: isExhausted ? 'EXHAUSTED' : 'PENDING',
      resolvedAssuranceLevel: null,
      lastError: error instanceof Error ? error.message.slice(0, 1_000) : 'Lỗi hậu kiểm không xác định.'
    });
    return false;
  }
}

/** Chỉ coi L2 trở lên và cao hơn mức ban đầu là kết quả hậu kiểm thành công; L0/L1 không được ghi đè nhiễu. */
function isPostHocPromotion(initialAssuranceLevel: AssuranceLevel | null, resolvedAssuranceLevel: AssuranceLevel | null): boolean {
  return Boolean(
    resolvedAssuranceLevel
    && ASSURANCE_SEVERITY[resolvedAssuranceLevel] >= ASSURANCE_SEVERITY.L2
    && ASSURANCE_SEVERITY[resolvedAssuranceLevel] > ASSURANCE_SEVERITY[initialAssuranceLevel || 'L0']
  );
}

/** Đọc ảnh từ đúng aggregate để worker không phải tin metadata client hoặc registry ngoài transaction. */
async function findLocalizableEvidencePhoto(job: EvidencePostHocLocalizationRecord): Promise<LocalizableEvidencePhoto | null> {
  if (job.module === 'CERF_POST_AUDIT') {
    const record = await EmergencyDisbursementMongoModel.findOne({ emergencyRequestId: job.refId }).lean().exec();
    return record?.postAuditPhotos?.find((photo: LocalizableEvidencePhoto) => photo.contentSha256 === job.photoContentSha256) || null;
  }
  if (job.module === 'DISBURSEMENT_FIELD_VERIFICATION') {
    const record = await DisbursementFieldVerificationMongoModel.findOne({ verificationId: job.refId }).lean().exec();
    return record?.photos.find((photo: LocalizableEvidencePhoto) => photo.contentSha256 === job.photoContentSha256) || null;
  }
  if (job.module === 'PROJECT_CHALLENGE') {
    const record = await ProjectChallengeMongoModel.findOne({ challengeId: job.refId }).lean().exec()
      ?? await ActiveProjectChallengeModel.findOne({ challengeId: job.refId }).lean().exec();
    return record?.evidencePhotos.find((photo: LocalizableEvidencePhoto) => photo.contentSha256 === job.photoContentSha256) || null;
  }
  if (job.module === 'AUDITOR_FIELD_REPORT') {
    const record = await AuditorFieldReportMongoModel.findOne({ reportId: job.refId }).lean().exec();
    return record?.photos.find((photo: LocalizableEvidencePhoto) => photo.contentSha256 === job.photoContentSha256) || null;
  }
  if (job.module === 'LISTING_VERIFICATION') {
    const record = await AuditorListingVerificationMongoModel.findOne({ verificationId: job.refId }).lean().exec();
    return record?.photos.find((photo: LocalizableEvidencePhoto) => photo.contentSha256 === job.photoContentSha256) || null;
  }
  const record = await DisbursementMongoModel.findOne({ requestId: job.refId }).lean().exec();
  return record?.evidencePhotos?.find((photo: LocalizableEvidencePhoto) => photo.contentSha256 === job.photoContentSha256) || null;
}

/** Ghi audit SYSTEM idempotent khi worker nâng mức assurance của ảnh bằng dữ liệu phiên hậu kiểm. */
async function recordPostHocResolutionAudit(job: EvidencePostHocLocalizationRecord, resolvedAssuranceLevel: AssuranceLevel): Promise<void> {
  await recordAdminAuditLog({
    actionId: `evidence-posthoc:${job.photoContentSha256}:${resolvedAssuranceLevel}`,
    actorType: 'SYSTEM',
    adminId: null,
    adminRole: null,
    actionType: 'EVIDENCE_POSTHOC_LOCALIZATION_RESOLVED',
    targetId: job.photoContentSha256,
    targetType: 'EVIDENCE_POSTHOC_LOCALIZATION',
    context: {
      projectId: job.projectId,
      module: job.module,
      initialAssuranceLevel: job.initialAssuranceLevel,
      resolvedAssuranceLevel,
      attemptCount: job.attemptCount
    }
  });
}

/** Cập nhật atomically một ảnh nhúng theo hash để không ghi đè các ảnh còn lại hoặc dữ liệu nghiệp vụ song song. */
async function updateLocalizedEvidencePhoto(job: EvidencePostHocLocalizationRecord, constraintBundle: ConstraintBundle, assuranceLevel: AssuranceLevel | null, assuranceConflict: 'CONSTRAINT_CONFLICT' | null, uncertaintyRadiusMeters: number): Promise<boolean> {
  const arrayPath = job.module === 'CERF_POST_AUDIT' ? 'postAuditPhotos' : ['AUDITOR_FIELD_REPORT', 'LISTING_VERIFICATION', 'DISBURSEMENT_FIELD_VERIFICATION'].includes(job.module) ? 'photos' : 'evidencePhotos';
  const fieldPrefix = `${arrayPath}.$[photo]`;
  const update = { $set: {
    [`${fieldPrefix}.constraintBundle`]: constraintBundle,
    [`${fieldPrefix}.assuranceLevel`]: assuranceLevel,
    [`${fieldPrefix}.assuranceConflict`]: assuranceConflict,
    [`${fieldPrefix}.uncertaintyRadiusMeters`]: uncertaintyRadiusMeters
  } };
  const options = { arrayFilters: [{ 'photo.contentSha256': job.photoContentSha256 }] };
  if (job.module === 'CERF_POST_AUDIT') return (await EmergencyDisbursementMongoModel.updateOne({ emergencyRequestId: job.refId }, update, options).exec()).matchedCount === 1;
  if (job.module === 'PROJECT_CHALLENGE') {
    const listing = await ProjectChallengeMongoModel.updateOne({ challengeId: job.refId }, update, options).exec();
    if (listing.matchedCount === 1) return true;
    return (await ActiveProjectChallengeModel.updateOne({ challengeId: job.refId }, update, options).exec()).matchedCount === 1;
  }
  const result = job.module === 'DISBURSEMENT_FIELD_VERIFICATION'
    ? await DisbursementFieldVerificationMongoModel.updateOne({ verificationId: job.refId }, update, options).exec()
    : job.module === 'AUDITOR_FIELD_REPORT'
      ? await AuditorFieldReportMongoModel.updateOne({ reportId: job.refId }, update, options).exec()
      : job.module === 'LISTING_VERIFICATION'
        ? await AuditorListingVerificationMongoModel.updateOne({ verificationId: job.refId }, update, options).exec()
        : await DisbursementMongoModel.updateOne({ requestId: job.refId }, update, options).exec();
  return result.matchedCount === 1;
}
