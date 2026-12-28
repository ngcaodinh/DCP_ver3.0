import { randomUUID } from 'node:crypto';
import type { ClientSession } from 'mongoose';
import { ADVANCE_BASIS_POINTS_DENOMINATOR, ADVANCE_MAX_RATIO_OF_PREVIOUS_MATCHING_BPS } from '../constants/advancePolicy';
import { findLatestSubmissionByOrganizationId } from '../models/organizationKycModel';
import { findProjectByProjectId } from '../models/projectModel';
import { findQfRoundById, lockOpenQfRoundForAdvance, type QfRoundRecord } from '../models/qfRoundModel';
import {
  createQfAdvance,
  findPendingQfAdvancesByRoundId,
  settleQfAdvance,
  sumPendingQfAdvancesByProjectId,
  type QfAdvanceCollateral,
  type QfAdvanceRecord
} from '../models/qfAdvanceModel';
import { releaseQfAdvanceCapacity, reserveQfAdvanceCapacity } from '../models/qfAdvanceCapacityModel';
import type { QfSnapshotRecord } from '../models/qfSnapshotModel';
import { findLatestQfSnapshotByProjectId } from '../models/qfSnapshotModel';
import { ApplicationError } from '../utils/applicationError';
import { runMongoTransaction } from '../utils/mongoTransaction';

/** Chi tiết đối trừ của một khoản tạm ứng với Matching Pool trong Round đã SETTLED. */
export interface QfAdvanceSettlementResult {
  advanceId: string;
  projectId: string;
  settledAmount: number;
  shortfallAmount: number;
}

/** Kiểm lại cửa sổ nhận ứng và hạn bảo lãnh tại thời điểm mutation, kể cả sau await hoặc retry transaction. */
function assertQfAdvanceValidityWindow(round: Pick<QfRoundRecord, 'startAt' | 'endAt'>, collateral: QfAdvanceCollateral, now: Date): void {
  if (!Number.isFinite(round.startAt.getTime()) || !Number.isFinite(round.endAt.getTime()) || round.startAt > now || round.endAt <= now) {
    throw new ApplicationError('Round đã đóng hoặc hết thời gian nhận ứng.', 409, 'CONFLICT');
  }
  if (!Number.isFinite(collateral.expiresAt.getTime()) || collateral.expiresAt <= now) {
    throw new ApplicationError('Bảo lãnh pháp nhân đã hết hiệu lực.', 409, 'CONFLICT');
  }
}

/** Tạo khoản tạm ứng sau khi kiểm tra lịch sử matching, pháp nhân thụ hưởng và bảo lãnh còn hiệu lực. */
export async function createQfAdvanceRequest(payload: {
  projectId: string;
  roundId: string;
  beneficiaryLegalEntityId: string;
  amount: number;
  collateral: QfAdvanceCollateral;
}): Promise<QfAdvanceRecord> {
  if (!Number.isSafeInteger(payload.amount) || payload.amount <= 0) {
    throw new ApplicationError('Số tiền tạm ứng phải là số nguyên dương.', 400, 'VALIDATION_ERROR');
  }
  const now = new Date();
  if (!Number.isFinite(payload.collateral.expiresAt.getTime()) || payload.collateral.expiresAt <= now
    || !Number.isSafeInteger(payload.collateral.guaranteedAmount) || payload.collateral.guaranteedAmount < payload.amount) {
    throw new ApplicationError('Bảo lãnh pháp nhân không còn hiệu lực hoặc không đủ giá trị.', 409, 'CONFLICT');
  }
  if (payload.collateral.guarantorLegalEntityId === payload.beneficiaryLegalEntityId) {
    throw new ApplicationError('Pháp nhân bảo lãnh phải độc lập với bên thụ hưởng.', 409, 'CONFLICT');
  }

  const [project, round, beneficiaryKyc, guarantorKyc] = await Promise.all([
    findProjectByProjectId(payload.projectId),
    findQfRoundById(payload.roundId),
    findLatestSubmissionByOrganizationId(payload.beneficiaryLegalEntityId),
    findLatestSubmissionByOrganizationId(payload.collateral.guarantorLegalEntityId)
  ]);
  if (!project) throw new ApplicationError('Không tìm thấy dự án.', 404, 'PROJECT_NOT_FOUND');
  if (project.organizationId !== payload.beneficiaryLegalEntityId || project.status !== 'ACTIVE') {
    throw new ApplicationError('Khoản ứng phải thuộc pháp nhân chủ dự án đang hoạt động.', 409, 'CONFLICT');
  }
  if (!round || round.status !== 'OPEN') throw new ApplicationError('Chỉ Round đang OPEN trong thời gian nhận ứng mới nhận khoản tạm ứng.', 409, 'CONFLICT');
  assertQfAdvanceValidityWindow(round, payload.collateral, new Date());
  if (!beneficiaryKyc || beneficiaryKyc.status !== 'APPROVED') {
    throw new ApplicationError('Pháp nhân thụ hưởng chưa có hồ sơ KYC được duyệt.', 409, 'CONFLICT');
  }
  if (!guarantorKyc || guarantorKyc.status !== 'APPROVED') {
    throw new ApplicationError('Pháp nhân bảo lãnh chưa có hồ sơ KYC được duyệt.', 409, 'CONFLICT');
  }
  const previousSnapshot = await findLatestQfSnapshotByProjectId(payload.projectId, round.startAt);
  if (!previousSnapshot) {
    throw new ApplicationError('Dự án chưa có Matching Round đã SETTLED nên không được tạm ứng.', 409, 'CONFLICT');
  }
  if (!Number.isSafeInteger(previousSnapshot.qfMatching) || previousSnapshot.qfMatching < 0) {
    throw new ApplicationError('Snapshot matching lịch sử không hợp lệ.', 409, 'CONFLICT');
  }
  const maximumAdvanceAmount = Number(BigInt(previousSnapshot.qfMatching)
    * BigInt(ADVANCE_MAX_RATIO_OF_PREVIOUS_MATCHING_BPS) / BigInt(ADVANCE_BASIS_POINTS_DENOMINATOR));
  return runMongoTransaction(async session => {
    const transactionAt = new Date();
    assertQfAdvanceValidityWindow(round, payload.collateral, transactionAt);
    if (!await lockOpenQfRoundForAdvance(payload.roundId, transactionAt, session)) {
      throw new ApplicationError('Round đã đóng hoặc hết thời gian nhận ứng.', 409, 'CONFLICT');
    }
    const pendingAdvanceAmount = await sumPendingQfAdvancesByProjectId(payload.projectId, session);
    const capacityReserved = await reserveQfAdvanceCapacity(payload.projectId, payload.amount, maximumAdvanceAmount, pendingAdvanceAmount, session);
    if (!capacityReserved) {
      throw new ApplicationError('Tổng khoản tạm ứng vượt 50% matching thực nhận ở Round trước.', 409, 'CONFLICT');
    }
    // Reservation có thể chờ DB; hết hạn thì ném lỗi để rollback cả capacity và revision Round.
    const recordedAt = new Date();
    assertQfAdvanceValidityWindow(round, payload.collateral, recordedAt);
    return await createQfAdvance({
      advanceId: randomUUID(),
      projectId: payload.projectId,
      roundId: payload.roundId,
      beneficiaryLegalEntityId: payload.beneficiaryLegalEntityId,
      amount: payload.amount,
      disbursedAt: recordedAt,
      collateral: payload.collateral,
      settlementStatus: 'PENDING_SETTLEMENT',
      settledAmount: 0,
      settledAt: null
    }, session);
  }, true);
}

/** Đối trừ matching trước khi tiền về dự án, ưu tiên khoản ứng giải ngân sớm hơn trong cùng dự án. */
export async function settleQfAdvancesForRound(
  roundId: string,
  snapshots: QfSnapshotRecord[],
  session?: ClientSession
): Promise<QfAdvanceSettlementResult[]> {
  const pendingAdvances = await findPendingQfAdvancesByRoundId(roundId, session);
  const remainingMatchingByProjectId = new Map(snapshots.map(snapshot => [snapshot.projectId, snapshot.qfMatching]));
  const settledAt = new Date();
  const results: QfAdvanceSettlementResult[] = [];

  for (const advance of pendingAdvances) {
    const matchingAvailable = remainingMatchingByProjectId.get(advance.projectId) ?? 0;
    const settledAmount = Math.min(advance.amount, matchingAvailable);
    const shortfallAmount = advance.amount - settledAmount;
    const settlementStatus = shortfallAmount === 0 ? 'SETTLED' : 'GUARANTOR_CLAIM_REQUIRED';
    const settledAdvance = await settleQfAdvance(advance.advanceId, settledAmount, settlementStatus, settledAt, session);
    if (!settledAdvance) throw new Error(`Không thể đối trừ khoản tạm ứng ${advance.advanceId}.`);
    await releaseQfAdvanceCapacity(advance.projectId, advance.amount, session);
    remainingMatchingByProjectId.set(advance.projectId, matchingAvailable - settledAmount);
    results.push({ advanceId: advance.advanceId, projectId: advance.projectId, settledAmount, shortfallAmount });
  }
  return results;
}
