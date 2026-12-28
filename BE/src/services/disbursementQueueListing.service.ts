import { z } from 'zod';
import { DisbursementMongoModel, type DisbursementRecord } from '../models/disbursementModel';
import { DisbursementCommitteeVoteMongoModel, type DisbursementCommitteeVoteRecord } from '../models/disbursementCommitteeVoteModel';
import { DisbursementPriorityQueueStateModel } from '../models/disbursementPriorityQueueModel';
import { ApplicationError } from '../utils/applicationError';

const cursorSchema = z.object({ rank: z.number().min(0).max(1), createdAt: z.string().datetime(), requestId: z.string().min(1).max(200), revision: z.number().int().nonnegative() }).strict();
export interface PriorityCommitteeRow { disbursement: DisbursementRecord; committeeCase: DisbursementCommitteeVoteRecord }

/** Phân trang theo điểm trước khi giới hạn kết quả; cursor cũ phải tải lại khi hàng đợi đổi. */
export async function listPriorityCommitteeCases(committeeUserId: string, cursor: string | null, limitCount: number): Promise<{ items: PriorityCommitteeRow[]; nextCursor: string | null }> {
  const limit = Number.isInteger(limitCount) ? Math.min(50, Math.max(1, limitCount)) : 20;
  let after: z.infer<typeof cursorSchema> | null = null;
  if (cursor) {
    try {
      if (cursor.length > 2000) throw new Error('cursor too long');
      after = cursorSchema.parse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
    } catch { throw new ApplicationError('Cursor hàng đợi không hợp lệ. Hãy tải lại từ đầu.', 400, 'VALIDATION_ERROR'); }
  }
  const state = await DisbursementPriorityQueueStateModel.findById('NORMAL').lean().exec();
  const revision = state?.revision ?? 0;
  if (after && after.revision !== revision) throw new ApplicationError('Thứ tự hàng đợi đã thay đổi. Hãy tải lại từ đầu.', 409, 'CONFLICT');
  const rows = await DisbursementMongoModel.aggregate<PriorityCommitteeRow>([
    { $match: { status: 'PENDING', ...(after ? { $or: [
      { priorityRank: { $lt: after.rank } }, { priorityRank: after.rank, createdAt: { $gt: new Date(after.createdAt) } },
      { priorityRank: after.rank, createdAt: new Date(after.createdAt), requestId: { $gt: after.requestId } }
    ] } : {}) } },
    { $sort: { priorityRank: -1, createdAt: 1, requestId: 1 } },
    { $lookup: { from: DisbursementCommitteeVoteMongoModel.collection.name, localField: 'requestId', foreignField: 'requestId', as: 'committeeCase', pipeline: [
      { $match: { status: 'PENDING', deadlineAt: { $gt: new Date() }, 'committeeSnapshot.userId': committeeUserId } }
    ] } },
    { $unwind: '$committeeCase' }, { $limit: limit + 1 },
    { $set: { disbursement: '$$ROOT' } }, { $unset: 'disbursement.committeeCase' },
    { $project: { _id: 0, disbursement: 1, committeeCase: 1 } }
  ]).exec();
  const latest = await DisbursementPriorityQueueStateModel.findById('NORMAL').lean().exec();
  if ((latest?.revision ?? 0) !== revision) throw new ApplicationError('Hàng đợi đang cập nhật. Vui lòng tải lại.', 409, 'CONFLICT');
  const items = rows.slice(0, limit);
  const last = items[items.length - 1]?.disbursement;
  return { items, nextCursor: rows.length > limit && last ? Buffer.from(JSON.stringify({ rank: last.priorityRank ?? 0, createdAt: last.createdAt.toISOString(), requestId: last.requestId, revision })).toString('base64url') : null };
}
