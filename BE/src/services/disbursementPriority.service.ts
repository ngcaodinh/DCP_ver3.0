import type { ProjectRecord } from '../models/projectModel';
import { DisbursementMongoModel } from '../models/disbursementModel';
import { findDisbursementFieldVerification } from '../models/disbursementFieldVerificationModel';
import { findPriorityQueueQfRound } from '../models/qfRoundModel';
import { FIRST_BATCH_READINESS_ITEMS, LATER_BATCH_READINESS_ITEMS } from '../constants/disbursementBatchPolicy';
import { calculateMilestoneReadiness } from '../utils/priorityQueue';
import { ApplicationError } from '../utils/applicationError';
import { getProjectTrustAdjustedQfScores } from './qf-ranking.service';
import { DisbursementPriorityQueueStateModel, mutateDisbursementPriorityQueue } from '../models/disbursementPriorityQueueModel';
import type { ClientSession } from 'mongoose';

/** Chấm theo chứng từ đã có; tổ chức không được gửi trực tiếp một điểm readiness tùy ý. */
export async function computeDisbursementReadiness(project: ProjectRecord, batchIndex: number, budgetEvidenceCid?: string): Promise<{ priorityMilestoneReadiness: number; budgetEvidenceCid: string | null }> {
  if (budgetEvidenceCid !== undefined && (typeof budgetEvidenceCid !== 'string' || budgetEvidenceCid.length > 256)) {
    throw new ApplicationError('Tham chiếu dự toán không hợp lệ.', 400, 'VALIDATION_ERROR');
  }
  if (batchIndex === 1) {
    const budgetCid = budgetEvidenceCid?.trim() || null;
    if (budgetCid && !project.evidenceFiles.some(file => file.cid === budgetCid)) throw new ApplicationError('Dự toán phải thuộc hồ sơ đã nộp của dự án.', 400, 'VALIDATION_ERROR');
    const submitted = [...(project.milestonePlan?.length === 3 ? ['PLAN'] : []), ...(budgetCid ? ['BUDGET'] : [])];
    return { priorityMilestoneReadiness: calculateMilestoneReadiness(FIRST_BATCH_READINESS_ITEMS, submitted), budgetEvidenceCid: budgetCid };
  }
  const verification = await findDisbursementFieldVerification(project.projectId, batchIndex);
  if (!verification) throw new ApplicationError('Không tìm thấy biên bản đúng đợt.', 409, 'FIELD_VERIFICATION_REQUIRED');
  const submitted = [...(verification.vatInvoiceCid ? ['VAT_INVOICE'] : []), ...(verification.supplyContractCid ? ['SUPPLY_CONTRACT'] : []), ...(verification.photos.length ? ['FIELD_PHOTOS'] : [])];
  return { priorityMilestoneReadiness: calculateMilestoneReadiness(LATER_BATCH_READINESS_ITEMS, submitted), budgetEvidenceCid: null };
}

/** Dùng chung engine QF có cap của B2 và ghi rõ vòng đã dùng để đối chiếu điểm. */
export async function getPriorityQfScores(projectIds: string[]): Promise<{ roundId: string | null; scores: Map<string, number> }> {
  const round = await findPriorityQueueQfRound();
  return { roundId: round?.roundId ?? null, scores: round ? await getProjectTrustAdjustedQfScores(projectIds, round.roundId) : new Map() };
}

/** Lấy một vòng chung cho cả hàng đợi và hồ sơ sắp thêm, tránh trộn điểm của hai vòng. */
export async function preparePriorityQfRefresh(extraProjectIds: string[] = []): Promise<Awaited<ReturnType<typeof getPriorityQfScores>> & { revision: number }> {
  const state = await DisbursementPriorityQueueStateModel.findById('NORMAL').lean().exec();
  const projectIds: string[] = await DisbursementMongoModel.distinct('projectId', { status: 'PENDING' }).exec();
  return { ...await getPriorityQfScores([...new Set([...projectIds, ...extraProjectIds])]), revision: state?.revision ?? 0 };
}

/** Ghi điểm QF theo batch trong session đã giữ khóa toàn hàng đợi. */
export async function applyPriorityQfRefresh(input: Awaited<ReturnType<typeof preparePriorityQfRefresh>>, session?: ClientSession): Promise<void> {
  const state = await DisbursementPriorityQueueStateModel.findById('NORMAL').session(session ?? null).lean().exec();
  // Wrapper vừa tăng revision một lần; dữ liệu tính ngoài transaction không được đè một hàng đợi đã đổi.
  if (state?.revision !== input.revision + 1) throw new ApplicationError('Hàng đợi đã đổi trong lúc tính QF; cần thử lại.', 409, 'CONFLICT');
  const currentProjectIds: string[] = await DisbursementMongoModel.distinct('projectId', { status: 'PENDING' }).session(session ?? null).exec();
  for (let index = 0; index < currentProjectIds.length; index += 200) {
    await DisbursementMongoModel.bulkWrite(currentProjectIds.slice(index, index + 200).map(projectId => ({ updateMany: {
      filter: { projectId, status: 'PENDING' }, update: { $set: { priorityQfTrust: input.scores.get(projectId) ?? 0, priorityQfRoundId: input.roundId } }
    } })), session ? { session } : {});
  }
}

/** Làm mới QF theo batch trước transaction rồi tính lại toàn hàng đợi cho lịch aging mỗi giờ. */
export async function refreshDisbursementPriorityQueue(): Promise<void> {
  const snapshot = await preparePriorityQfRefresh();
  await mutateDisbursementPriorityQueue(async session => {
    await applyPriorityQfRefresh(snapshot, session);
  });
}
