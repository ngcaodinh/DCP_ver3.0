import { randomUUID } from 'crypto';
import { EXECUTIVE_VOTER_ROLES } from '../constants/governanceRoles';
import { findUserById } from '../models/authModel';
import { DisbursementMongoModel, type DisbursementRecord } from '../models/disbursementModel';
import { DisbursementCommitteeVoteMongoModel } from '../models/disbursementCommitteeVoteModel';
import { lockDisbursementPriorityQueue } from '../models/disbursementPriorityQueueModel';
import { DisbursementQueueExceptionModel, DisbursementQueueBypassModel, DisbursementQueueExceptionQuotaModel } from '../models/disbursementQueueExceptionModel';
import { runMongoTransaction } from '../utils/mongoTransaction';
import { ApplicationError } from '../utils/applicationError';

/** Xác định tháng dân sự Việt Nam; mọi instance dùng cùng múi giờ bất kể máy chủ. */
export function getPriorityExceptionMonth(now: Date): string {
  return new Date(now.getTime() + 7 * 60 * 60 * 1000).toISOString().slice(0, 7);
}

/** Mở quyền biểu quyết một lần; thứ tự và quota được quyết định dưới cùng khóa transaction. */
export async function openDisbursementPriorityVote(requestId: string, actorUserId: string, exceptionReason?: string): Promise<void> {
  const actor = await findUserById(actorUserId);
  if (!actor || actor.accountStatus !== 'ACTIVE' || actor.isSybil || !(EXECUTIVE_VOTER_ROLES as readonly string[]).includes(actor.role)) {
    throw new ApplicationError('Chỉ thành viên Ủy ban đang hoạt động được mở phiếu.', 403, 'FORBIDDEN');
  }
  const reason = exceptionReason?.trim();
  if (reason !== undefined && (reason.length < 30 || reason.length > 1000)) throw new ApplicationError('Lý do ngoại lệ phải từ 30 đến 1000 ký tự và sẽ được công khai.', 400, 'VALIDATION_ERROR');
  await runMongoTransaction(async session => {
    await lockDisbursementPriorityQueue(session);
    const now = new Date();
    const committeeCase = await DisbursementCommitteeVoteMongoModel.findOne({ requestId, status: 'PENDING', deadlineAt: { $gt: now }, 'committeeSnapshot.userId': actorUserId }).session(session ?? null).lean().exec();
    if (!committeeCase) throw new ApplicationError('Bạn không thuộc hồ sơ biểu quyết còn hiệu lực.', 403, 'NOT_COMMITTEE_MEMBER');
    const target = await DisbursementMongoModel.findOne({ requestId, status: 'PENDING' }).session(session ?? null).lean<DisbursementRecord>().exec();
    if (!target) throw new ApplicationError('Hồ sơ không còn ở hàng đợi.', 409, 'INVALID_STATUS_TRANSITION');
    if (target.priorityVotingOpenedAt) return;
    const top = await DisbursementMongoModel.findOne({ status: 'PENDING' }).sort({ priorityRank: -1, createdAt: 1, requestId: 1 }).session(session ?? null).lean<DisbursementRecord>().exec();
    if (!top) throw new ApplicationError('Hàng đợi rỗng.', 409, 'INVALID_STATUS_TRANSITION');
    if (top.requestId !== requestId) {
      if (!reason) throw new ApplicationError('Hồ sơ không đứng đầu hàng đợi. Cần mở xử lý ngoại lệ với lý do công khai.', 409, 'PRIORITY_QUEUE_ORDER_REQUIRED');
      const month = getPriorityExceptionMonth(now);
      await DisbursementQueueExceptionQuotaModel.updateOne({ _id: month }, { $setOnInsert: { used: 0 } }, { upsert: true, ...(session ? { session } : {}) }).exec();
      const quota = await DisbursementQueueExceptionQuotaModel.updateOne({ _id: month, used: { $lt: 2 } }, { $inc: { used: 1 } }, session ? { session } : {}).exec();
      if (!quota.modifiedCount) throw new ApplicationError('Đã hết 2 lần ngoại lệ trong tháng. Cần chờ sang tháng tiếp theo.', 409, 'PRIORITY_QUEUE_EXCEPTION_LIMIT');
      const exceptionId = randomUUID();
      const rank = target.priorityRank ?? 0;
      const bypassFilter = { status: 'PENDING', $or: [
        { priorityRank: { $gt: rank } }, { priorityRank: rank, createdAt: { $lt: target.createdAt } },
        { priorityRank: rank, createdAt: target.createdAt, requestId: { $lt: requestId } }
      ] };
      let bypassedCount = 0;
      let cursor: string | null = null;
      for (;;) {
        const bypassed: Array<{ requestId: string; priorityRank?: number }> = await DisbursementMongoModel.find({ ...bypassFilter, ...(cursor ? { requestId: { $gt: cursor } } : {}) }, { _id: 0, requestId: 1, priorityRank: 1 }).sort({ requestId: 1 }).limit(200).session(session ?? null).lean().exec();
        if (!bypassed.length) break;
        await DisbursementQueueBypassModel.insertMany(bypassed.map(item => ({ exceptionId, requestId: item.requestId, priorityRank: item.priorityRank ?? 0 })), session ? { session } : {});
        bypassedCount += bypassed.length;
        cursor = bypassed[bypassed.length - 1].requestId;
      }
      await DisbursementQueueExceptionModel.create([{ exceptionId, requestId, actorUserId, actorRole: actor.role, reason, month, createdAt: now, bypassedCount }], session ? { session } : undefined);
    }
    await DisbursementMongoModel.updateOne({ requestId, status: 'PENDING', priorityVotingOpenedAt: null }, { $set: { priorityVotingOpenedAt: now } }, session ? { session } : {}).exec();
  }, true);
}
