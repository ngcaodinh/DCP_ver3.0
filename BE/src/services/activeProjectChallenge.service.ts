import { commitEvidencePhotoReservations } from './evidencePhotoReservation.service';
import { randomUUID } from 'node:crypto';
import { isAddress } from 'ethers';
import { findUserById } from '../models/authModel';
import { ActiveProjectChallengeModel, createActiveProjectChallenge, type ActiveProjectChallenge } from '../models/activeProjectChallengeModel';
import { initializeAuditorStakeGuard, acquireAuditorOpenCase } from '../models/auditorStakeGuardModel';
import { createExecutorProjectDecision } from '../models/executorProjectDecisionModel';
import { findProjectById, updateProjectIfStatus } from '../repositories/projectRepository';
import { createEvidencePhotoRegistryRecordsFromRepository } from '../repositories/evidencePhotoRegistryRepository';
import { getReadOnlyAuditorStakingContract } from '../config/auditorStakingContract';
import { runMongoTransaction } from '../utils/mongoTransaction';
import { ApplicationError } from '../utils/applicationError';
import { prepareActiveChallengeFreezeDecision } from './executorProjectDecision.service';
import { processCapturedEvidencePhotos, releaseCapturedEvidencePhotoReservations, cleanupCapturedEvidencePhotos, type CapturedEvidencePhotoInput, type StoredEvidencePhoto } from './evidencePhotoCapture.service';
import { enqueueEvidencePostHocLocalization } from './evidencePostHocLocalization.service';
import { assertProjectChallengeQuota } from './projectChallengeQuota.service';

/** Mở khiếu nại ACTIVE và đề xuất đóng băng nguyên tử; không chạy arbitration niêm yết 3/5. */
export async function submitActiveProjectChallenge(auditorUserId: string, input: { projectId: string; reason: string; photos?: CapturedEvidencePhotoInput[]; clientSubmittedAt?: string; serverReceivedAt?: Date }): Promise<{ challengeId: string; arbitrationId: null; projectStatus: 'ACTIVE'; freezeDecisionId: string; freezeStatus: 'AWAITING_SIGNATURES' }> {
  const [project, auditor] = await Promise.all([findProjectById(input.projectId), findUserById(auditorUserId)]);
  if (!auditor || auditor.role !== 'auditor' || auditor.accountStatus !== 'ACTIVE' || auditor.isSybil || !isAddress(auditor.walletAddress || '')) throw new ApplicationError('Auditor không đủ điều kiện khiếu nại.', 403, 'FORBIDDEN');
  if (!project || project.status !== 'ACTIVE' || !/^[1-9]\d*$/.test(project.projectId)) throw new ApplicationError('Dự án không còn ACTIVE trên hệ thống.', 409, 'INVALID_STATUS_TRANSITION');
  if (project.organizationId === auditorUserId) throw new ApplicationError('Không thể khiếu nại dự án của chính mình.', 403, 'FORBIDDEN');
  const now = input.serverReceivedAt || new Date();
  await assertProjectChallengeQuota(auditorUserId, now);
  if (await ActiveProjectChallengeModel.exists({ projectId: project.projectId, active: true })) throw new ApplicationError('Dự án đã có khiếu nại đang được xử lý.', 409, 'DUPLICATE_SUBMISSION');
  const staking = getReadOnlyAuditorStakingContract();
  const [balance, threshold] = await Promise.all([staking.stakedBalance(auditor.walletAddress), staking.minimumStakeThreshold()]);
  if (BigInt(balance) < BigInt(threshold)) throw new ApplicationError('Cọc auditor chưa đạt ngưỡng tối thiểu.', 403, 'FORBIDDEN');
  await initializeAuditorStakeGuard(auditorUserId);
  let photos: StoredEvidencePhoto[] = [];
  let persisted = false;
  try {
    photos = await processCapturedEvidencePhotos({ photos: input.photos || [], module: 'PROJECT_CHALLENGE', ownerUserId: auditorUserId, projectId: project.projectId, clientSubmittedAt: input.clientSubmittedAt || now.toISOString(), serverReceivedAt: now });
    const challengeId = randomUUID();
    const record: ActiveProjectChallenge = { challengeId, projectId: project.projectId, auditorUserId, reason: input.reason.trim(),
      evidencePhotos: photos.map(({ lowAccuracyOverride, ...photo }) => ({ ...photo, isLowAccuracyOverride: lowAccuracyOverride })),
      freezeDecisionId: challengeId, status: 'AWAITING_SIGNATURES', active: true, createdAt: now };
    const decision = await prepareActiveChallengeFreezeDecision(record, await staking.getAddress());
    await runMongoTransaction(async session => {
      if (!await updateProjectIfStatus(project.projectId, 'ACTIVE', { updatedAt: now }, session)) throw new ApplicationError('Dự án vừa đổi trạng thái.', 409, 'CONFLICT');
      if (!await acquireAuditorOpenCase(auditorUserId, `ACTIVE_PROJECT_CHALLENGE:${challengeId}`, session)) throw new ApplicationError('Ví auditor đang có thao tác tài sản.', 409, 'CONFLICT');
      await assertProjectChallengeQuota(auditorUserId, now, session);
      await createActiveProjectChallenge(record, session);
      await createExecutorProjectDecision(decision, session);
      await commitEvidencePhotoReservations(photos, auditorUserId, session);
      await createEvidencePhotoRegistryRecordsFromRepository(photos.map(photo => ({ contentSha256: photo.contentSha256, cid: photo.cid, module: 'PROJECT_CHALLENGE', ownerUserId: auditorUserId, refId: challengeId, createdAt: now })), session);
      await enqueueEvidencePostHocLocalization({ photos, module: 'PROJECT_CHALLENGE', refId: challengeId, projectId: project.projectId }, session);
    }, true);
    persisted = true;
    return { challengeId, arbitrationId: null, projectStatus: 'ACTIVE', freezeDecisionId: challengeId, freezeStatus: 'AWAITING_SIGNATURES' };
  } catch (error) {
    if (persisted) throw error;
    await releaseCapturedEvidencePhotoReservations(photos, auditorUserId);
    await cleanupCapturedEvidencePhotos(photos);
    if ((error as { code?: number }).code === 11000) throw new ApplicationError('Khiếu nại hoặc ảnh chứng cứ vừa được ghi nhận; tải lại hồ sơ.', 409, 'DUPLICATE_SUBMISSION');
    throw error;
  }
}
