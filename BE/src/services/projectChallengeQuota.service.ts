import type { ClientSession } from 'mongoose';
import { ActiveProjectChallengeModel } from '../models/activeProjectChallengeModel';
import { countProjectChallengesByUserSinceFromRepository } from '../repositories/projectChallengeRepository';
import { PROJECT_CHALLENGE_DAILY_LIMIT } from '../constants/projectListingPolicy';
import { ApplicationError } from '../utils/applicationError';

/** Kiểm tổng quota hai luồng; caller phải ghi guard auditor trong cùng transaction trước khi kiểm lần cuối. */
export async function assertProjectChallengeQuota(auditorUserId: string, now: Date, session?: ClientSession): Promise<void> {
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  // Không chạy song song các truy vấn dùng chung session MongoDB.
  const listingCount = await countProjectChallengesByUserSinceFromRepository(auditorUserId, dayStart, session);
  const activeCount = await ActiveProjectChallengeModel.countDocuments({ auditorUserId, createdAt: { $gte: dayStart } }).session(session || null).exec();
  if (listingCount + activeCount >= PROJECT_CHALLENGE_DAILY_LIMIT) throw new ApplicationError('Đã đạt hạn mức khiếu nại trong ngày.', 429, 'RATE_LIMIT_EXCEEDED');
}
