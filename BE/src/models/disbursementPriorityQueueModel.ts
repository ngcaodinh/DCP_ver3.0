import mongoose, { Schema, type ClientSession } from 'mongoose';
import type { DisbursementRecord } from './disbursementModel';
import { calculatePriorityScore } from '../utils/priorityQueue';
import { runMongoTransaction } from '../utils/mongoTransaction';

interface QueueState { _id: string; revision: number }
const stateSchema = new Schema<QueueState>({ _id: { type: String }, revision: { type: Number, default: 0 } }, { collection: 'disbursement_priority_queue_state' });
export const DisbursementPriorityQueueStateModel = mongoose.models?.DisbursementPriorityQueueState
  || mongoose.model<QueueState>('DisbursementPriorityQueueState', stateSchema);

/** Khóa ghi chung chống phantom giữa hai transaction làm thay đổi tập PENDING hoặc mở phiếu. */
export async function lockDisbursementPriorityQueue(session?: ClientSession): Promise<void> {
  await DisbursementPriorityQueueStateModel.updateOne({ _id: 'NORMAL' }, { $inc: { revision: 1 } }, { upsert: true, ...(session ? { session } : {}) }).exec();
}

/** Tính lại toàn bộ mẫu số và ba điểm trong chính transaction thay đổi thành viên hàng đợi. */
export async function recomputeDisbursementPriorityQueue(session?: ClientSession, now = new Date()): Promise<void> {
  const model = mongoose.model<DisbursementRecord>('Disbursement');
  const filter = { status: 'PENDING' };
  const maxima = await model.aggregate<{ maximum: number }>([
    { $match: filter }, { $group: { _id: null, maximum: { $max: '$priorityQfTrust' } } }
  ]).session(session ?? null).exec();
  const maximum = maxima[0]?.maximum ?? 0;
  let afterId: string | null = null;
  for (;;) {
    // Chia trang theo requestId để không hydrate ảnh/ngân hàng hoặc giữ cả hàng đợi trong RAM.
    const rows: Array<Pick<DisbursementRecord, 'requestId' | 'createdAt' | 'priorityQfTrust' | 'priorityMilestoneReadiness'>> = await model.find(
      { ...filter, ...(afterId ? { requestId: { $gt: afterId } } : {}) },
      { _id: 0, requestId: 1, createdAt: 1, priorityQfTrust: 1, priorityMilestoneReadiness: 1 }
    ).sort({ requestId: 1 }).limit(200).session(session ?? null).lean().exec();
    if (!rows.length) break;
    await model.bulkWrite(rows.map(row => ({ updateOne: { filter: { requestId: row.requestId, status: 'PENDING' }, update: { $set: calculatePriorityScore({ qfTrust: row.priorityQfTrust ?? 0, milestoneReadiness: row.priorityMilestoneReadiness ?? 0, pendingAt: row.createdAt }, maximum, now) } } })), session ? { session } : {});
    afterId = rows[rows.length - 1].requestId;
  }
}

/** Gói mutation và điểm hàng đợi trong một transaction; không hạ xuống ghi tuần tự trên standalone. */
export async function mutateDisbursementPriorityQueue<T>(work: (session?: ClientSession) => Promise<T>, session?: ClientSession): Promise<T> {
  /** Giữ khóa cho đến khi cả trạng thái lẫn điểm mới đã được commit. */
  const perform = async (transactionSession?: ClientSession): Promise<T> => {
    await lockDisbursementPriorityQueue(transactionSession);
    const result = await work(transactionSession);
    await recomputeDisbursementPriorityQueue(transactionSession);
    return result;
  };
  return session ? perform(session) : runMongoTransaction(perform, true);
}
