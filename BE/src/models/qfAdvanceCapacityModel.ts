import mongoose, { Schema, type ClientSession } from 'mongoose';

/** Sổ capacity atomically theo dự án để các khoản tạm ứng đồng thời không vượt trần lịch sử. */
interface QfAdvanceCapacityRecord {
  projectId: string;
  reservedAmount: number;
  createdAt: Date;
  updatedAt: Date;
}

const qfAdvanceCapacitySchema = new Schema<QfAdvanceCapacityRecord>({
  projectId: { type: String, required: true, unique: true, trim: true },
  reservedAmount: { type: Number, required: true, min: 0 }
}, { timestamps: true });

const QfAdvanceCapacityMongoModel = mongoose.models?.QfAdvanceCapacity
  || mongoose.model<QfAdvanceCapacityRecord>('QfAdvanceCapacity', qfAdvanceCapacitySchema, 'qf_advance_capacities');

/** Nhận diện duplicate-key khi hai request cùng khởi tạo sổ capacity cho một dự án lần đầu. */
function isDuplicateKeyError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === 11_000);
}

/** Thử cộng reservation atomically vào sổ đã có; false nghĩa là request sẽ vượt trần. */
async function incrementExistingQfAdvanceCapacity(projectId: string, amount: number, maximumAmount: number): Promise<boolean> {
  const result = await QfAdvanceCapacityMongoModel.updateOne(
    { projectId, reservedAmount: { $lte: maximumAmount - amount } },
    { $inc: { reservedAmount: amount } }
  ).exec();
  return result.modifiedCount === 1;
}

/** Giữ capacity trước khi tạo advance; retry một lần sau duplicate-key để giữ bất biến trong race khởi tạo. */
export async function reserveQfAdvanceCapacity(
  projectId: string,
  amount: number,
  maximumAmount: number,
  existingPendingAmount: number,
  session?: ClientSession
): Promise<boolean> {
  if (amount > maximumAmount || existingPendingAmount + amount > maximumAmount) return false;
  if (session) {
    // Cùng transaction với advance; không bắt duplicate-key trong transaction đã bị Mongo hủy.
    await QfAdvanceCapacityMongoModel.updateOne({ projectId }, {
      $setOnInsert: { projectId, reservedAmount: existingPendingAmount }
    }, { upsert: true, session }).exec();
    const result = await QfAdvanceCapacityMongoModel.updateOne(
      { projectId, reservedAmount: { $lte: maximumAmount - amount } },
      { $inc: { reservedAmount: amount } }, { session }
    ).exec();
    return result.modifiedCount === 1;
  }
  if (await incrementExistingQfAdvanceCapacity(projectId, amount, maximumAmount)) return true;

  try {
    await QfAdvanceCapacityMongoModel.create({ projectId, reservedAmount: existingPendingAmount + amount });
    return true;
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error;
    return incrementExistingQfAdvanceCapacity(projectId, amount, maximumAmount);
  }
}

/** Giải phóng reservation khi insert thất bại hoặc khi advance đã được đối trừ để sổ không giữ capacity ma. */
export async function releaseQfAdvanceCapacity(projectId: string, amount: number, session?: ClientSession): Promise<void> {
  await QfAdvanceCapacityMongoModel.updateOne(
    { projectId, reservedAmount: { $gte: amount } },
    { $inc: { reservedAmount: -amount } }
  ).session(session ?? null).exec();
}
