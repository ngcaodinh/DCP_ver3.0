import mongoose from 'mongoose';
import { ApplicationError } from '../utils/applicationError';
import { QF_PROJECT_CAP_BPS } from '../constants/qfCapPolicy';
import {
  createQfRound,
  findOverlappingPublishedQfRound,
  findQfRoundById,
  transitionQfRoundStatus,
  type QfRoundRecord,
  type QfRoundStatus
} from '../models/qfRoundModel';
import { createQfSnapshots, findQfSnapshotsByRoundId, type QfSnapshotRecord } from '../models/qfSnapshotModel';
import {
  aggregateDonationSummariesByProjectIdsInTimeRange,
  findProjectIdsWithIndexedDonationsInTimeRange
} from '../models/donationModel';
import { getProjectTrustAdjustedQfScores } from './qf-ranking.service';
import { settleQfAdvancesForRound } from './qfAdvance.service';
import { lockQfRoundOpeningTransaction } from '../models/qfRoundOpeningLockModel';
import { runMongoTransaction } from '../utils/mongoTransaction';

const BASIS_POINTS_DENOMINATOR = 10_000;

/** Điểm QF của một dự án trước khi phân chia Matching Pool. */
export interface QfProjectScore {
  projectId: string;
  qfTotalScore: number;
}

/** Kết quả phân bổ Matching Pool sau khi áp trần dự án. */
export interface QfAllocationResult {
  matchingByProjectId: Map<string, number>;
  capExcludedByProjectId: Map<string, number>;
  distributedAmount: number;
  undistributedAmount: number;
}

/** Chuẩn hoá và gộp điểm QF, từ chối tổng tràn số trước khi tính tỷ lệ phân bổ. */
function normalizeProjectScores(projectScores: QfProjectScore[]): QfProjectScore[] {
  const scoreByProjectId = new Map<string, number>();
  let totalScore = 0;
  for (const projectScore of projectScores) {
    const projectId = projectScore.projectId.trim();
    if (!projectId || !Number.isFinite(projectScore.qfTotalScore) || projectScore.qfTotalScore < 0) {
      throw new ApplicationError('Điểm QF của dự án không hợp lệ.', 400, 'VALIDATION_ERROR');
    }
    totalScore += projectScore.qfTotalScore;
    if (!Number.isFinite(totalScore)) {
      throw new ApplicationError('Tổng điểm QF vượt miền số hữu hạn.', 400, 'VALIDATION_ERROR');
    }
    scoreByProjectId.set(projectId, (scoreByProjectId.get(projectId) ?? 0) + projectScore.qfTotalScore);
  }
  return [...scoreByProjectId.entries()].map(([projectId, qfTotalScore]) => ({ projectId, qfTotalScore }));
}

/** Phân bổ nguyên DCT theo QF, lặp đến ổn định khi các dự án liên tiếp chạm trần 10% pool. */
export function allocateQfMatchingPool(
  matchingPoolAmount: number,
  projectScores: QfProjectScore[]
): QfAllocationResult {
  if (!Number.isSafeInteger(matchingPoolAmount) || matchingPoolAmount < 0) {
    throw new ApplicationError('Matching Pool phải là số nguyên không âm.', 400, 'VALIDATION_ERROR');
  }

  const normalizedProjectScores = normalizeProjectScores(projectScores);
  const matchingByProjectId = new Map(normalizedProjectScores.map(item => [item.projectId, 0]));
  const capExcludedByProjectId = new Map(normalizedProjectScores.map(item => [item.projectId, 0]));
  // Nhân basis point bằng BigInt để trần không bị làm tròn tăng một DCT ở pool lớn.
  const capAmount = Number(BigInt(matchingPoolAmount) * BigInt(QF_PROJECT_CAP_BPS) / BigInt(BASIS_POINTS_DENOMINATOR));
  const totalScore = normalizedProjectScores.reduce((sum, item) => sum + item.qfTotalScore, 0);
  if (!Number.isFinite(totalScore)) {
    throw new ApplicationError('Tổng điểm QF vượt miền số hữu hạn.', 400, 'VALIDATION_ERROR');
  }

  if (matchingPoolAmount === 0 || totalScore === 0 || capAmount === 0) {
    return {
      matchingByProjectId,
      capExcludedByProjectId,
      distributedAmount: 0,
      undistributedAmount: matchingPoolAmount
    };
  }

  const initialUncappedAllocationByProjectId = new Map(
    normalizedProjectScores.map(item => [
      item.projectId,
      matchingPoolAmount * (item.qfTotalScore / totalScore)
    ])
  );
  let remainingAmount = matchingPoolAmount;
  let eligibleProjects = normalizedProjectScores.filter(item => item.qfTotalScore > 0);
  const maximumAllocationRounds = eligibleProjects.length + 1;

  for (let allocationRound = 0; allocationRound < maximumAllocationRounds; allocationRound++) {
    if (!eligibleProjects.length || remainingAmount === 0) break;
    const eligibleScore = eligibleProjects.reduce((sum, item) => sum + item.qfTotalScore, 0);
    const cappedProjects = eligibleProjects.filter(item => remainingAmount * (item.qfTotalScore / eligibleScore) > capAmount);

    if (!cappedProjects.length) {
      for (const project of eligibleProjects) {
        matchingByProjectId.set(project.projectId, Math.floor(remainingAmount * (project.qfTotalScore / eligibleScore)));
      }
      remainingAmount = 0;
      break;
    }

    for (const project of cappedProjects) {
      matchingByProjectId.set(project.projectId, capAmount);
      remainingAmount -= capAmount;
    }
    eligibleProjects = eligibleProjects.filter(project => !cappedProjects.some(capped => capped.projectId === project.projectId));
  }

  if (eligibleProjects.length && remainingAmount > 0) {
    throw new Error('Phân bổ Matching Pool vượt số vòng an toàn.');
  }

  for (const projectScore of normalizedProjectScores) {
    const uncappedAmount = initialUncappedAllocationByProjectId.get(projectScore.projectId) ?? 0;
    const allocatedAmount = matchingByProjectId.get(projectScore.projectId) ?? 0;
    capExcludedByProjectId.set(projectScore.projectId, Math.max(0, Math.floor(uncappedAmount) - allocatedAmount));
  }

  // Chốt bằng tổng nguyên chính xác; lỗi làm tròn tỷ lệ không được ghi snapshot vượt ngân sách.
  const distributedAmountExact = [...matchingByProjectId.values()].reduce((sum, amount) => sum + BigInt(amount), 0n);
  if (distributedAmountExact > BigInt(matchingPoolAmount)) {
    throw new Error('Phân bổ Matching Pool vượt ngân sách sau làm tròn.');
  }
  const distributedAmount = Number(distributedAmountExact);
  return {
    matchingByProjectId,
    capExcludedByProjectId,
    distributedAmount,
    undistributedAmount: matchingPoolAmount - distributedAmount
  };
}

/** Mở Round atomically sau khi loại mọi cửa sổ đã công bố có thể nhận trùng donation. */
export async function openQfRound(roundId: string): Promise<QfRoundRecord> {
  return runMongoTransaction(async session => {
    await lockQfRoundOpeningTransaction(session);
    const round = await findQfRoundById(roundId, session);
    if (!round) throw new ApplicationError('Không tìm thấy QF Round.', 404, 'NOT_FOUND');
    if (round.status !== 'DRAFT') throw new ApplicationError('Chỉ Round DRAFT mới được mở.', 409, 'INVALID_STATUS_TRANSITION');
    const overlappingRound = await findOverlappingPublishedQfRound(round.startAt, round.endAt, round.roundId, session);
    if (overlappingRound) {
      throw new ApplicationError('QF Round trùng cửa sổ của một vòng đã công bố.', 409, 'CONFLICT');
    }
    const openedRound = await transitionQfRoundStatus(roundId, 'DRAFT', 'OPEN', session);
    if (!openedRound) throw new ApplicationError('Round đã được thay đổi bởi thao tác khác.', 409, 'CONFLICT');
    return openedRound;
  }, true);
}

/** Đóng Round OPEN để cố định tập donation trước khi phân bổ Matching Pool. */
export async function closeQfRound(roundId: string): Promise<QfRoundRecord> {
  const round = await findQfRoundById(roundId);
  if (!round || round.status !== 'OPEN') throw new ApplicationError('Chỉ Round OPEN mới được đóng.', 409, 'INVALID_STATUS_TRANSITION');
  if (round.endAt > new Date()) throw new ApplicationError('Chỉ đóng Round sau khi kết thúc cửa sổ đóng góp.', 409, 'CONFLICT');
  const closedRound = await transitionQfRoundStatus(roundId, 'OPEN', 'CLOSED');
  if (!closedRound) throw new ApplicationError('Chỉ Round OPEN mới được đóng.', 409, 'INVALID_STATUS_TRANSITION');
  return closedRound;
}

/** Tạo Round DRAFT với trường trạng thái chuẩn trước khi người quản trị mở quỹ đối ứng. */
export async function createDraftQfRound(payload: {
  roundId: string;
  name: string;
  startAt: Date;
  endAt: Date;
  matchingPoolAmount: number;
}): Promise<QfRoundRecord> {
  return createQfRound({ ...payload, status: 'DRAFT' });
}

/** Chốt snapshot bất biến và chuyển Round CLOSED sang SETTLED trong cùng transaction MongoDB. */
export async function settleQfRound(roundId: string): Promise<{ round: QfRoundRecord; snapshots: QfSnapshotRecord[]; allocation: QfAllocationResult }> {
  const round = await findQfRoundById(roundId);
  if (!round) throw new ApplicationError('Không tìm thấy QF Round.', 404, 'NOT_FOUND');
  if (round.status !== 'CLOSED') throw new ApplicationError('Chỉ Round CLOSED mới được chốt matching.', 409, 'INVALID_STATUS_TRANSITION');

  const projectIds = await findProjectIdsWithIndexedDonationsInTimeRange(round.startAt, round.endAt);
  const [qfScoresByProjectId, donationSummaryByProjectId] = await Promise.all([
    getProjectTrustAdjustedQfScores(projectIds, round.roundId),
    aggregateDonationSummariesByProjectIdsInTimeRange(projectIds, round.startAt, round.endAt)
  ]);
  const allocation = allocateQfMatchingPool(round.matchingPoolAmount, projectIds.map(projectId => ({
    projectId,
    qfTotalScore: qfScoresByProjectId.get(projectId) ?? 0
  })));
  const calculatedAt = new Date();
  const snapshots = projectIds.map(projectId => ({
    snapshotId: `qf:${round.roundId}:${projectId}`,
    projectId,
    roundId: round.roundId,
    totalDonation: donationSummaryByProjectId.get(projectId)?.totalAmount ?? 0,
    qfMatching: allocation.matchingByProjectId.get(projectId) ?? 0,
    qfTotalScore: qfScoresByProjectId.get(projectId) ?? 0,
    capExcludedAmount: allocation.capExcludedByProjectId.get(projectId) ?? 0,
    calculatedAt,
    createdAt: calculatedAt
  }));

  const session = await mongoose.startSession();
  try {
    let settledRound: QfRoundRecord | null = null;
    await session.withTransaction(async () => {
      settledRound = await transitionQfRoundStatus(round.roundId, 'CLOSED', 'SETTLED', session);
      if (!settledRound) throw new ApplicationError('Round đã được chốt bởi thao tác khác.', 409, 'CONFLICT');
      await createQfSnapshots(snapshots, session);
      await settleQfAdvancesForRound(round.roundId, snapshots, session);
    });
    if (!settledRound) throw new ApplicationError('Không thể chốt QF Round.', 409, 'CONFLICT');
    return { round: settledRound, snapshots, allocation };
  } finally {
    await session.endSession();
  }
}

/** Đọc snapshot một Round đã chốt; dữ liệu dùng cho minh bạch và đối trừ khoản tạm ứng. */
export async function getQfRoundSnapshots(roundId: string): Promise<QfSnapshotRecord[]> {
  return findQfSnapshotsByRoundId(roundId);
}

/** Kiểm tra trạng thái đích được phép để controller không mở đường SETTLED đảo ngược. */
export function isAllowedManualQfRoundTransition(status: QfRoundStatus): status is 'OPEN' | 'CLOSED' {
  return status === 'OPEN' || status === 'CLOSED';
}
