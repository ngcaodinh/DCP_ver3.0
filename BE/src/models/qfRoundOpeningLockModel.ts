import mongoose, { Schema, type ClientSession } from 'mongoose';

const lockSchema = new Schema({ _id: { type: String, required: true }, revision: { type: Number, required: true, default: 0 } });
const LockModel = mongoose.models?.QfRoundOpeningLock
  || mongoose.model('QfRoundOpeningLock', lockSchema, 'qf_round_opening_locks');

/** Tuần tự hóa kiểm tra overlap và mở Round bằng write conflict cùng transaction, không phụ thuộc TTL lease. */
export async function lockQfRoundOpeningTransaction(session?: ClientSession): Promise<void> {
  await LockModel.updateOne({ _id: 'qf-round-opening' }, { $inc: { revision: 1 } }, { upsert: true, ...(session ? { session } : {}) }).exec();
}
