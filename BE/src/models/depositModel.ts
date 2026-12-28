import mongoose, { Schema } from 'mongoose';

export type DepositStatus = 'PENDING_PAYMENT' | 'PAYMENT_CONFIRMED' | 'MINT_COMPLETED' | 'FAILED';
export const DEPOSIT_MINT_RECOVERY_INTERVAL_MS = 60000;

export type DepositTransaction = {
  id: string;
  orderCode: string;
  userId: string;
  walletAddress: string;
  amountVnd: number;
  tokenAmount: number;
  paymentUrl: string;
  status: DepositStatus;
  onChainTransactionHash: string | null;
  payosTransactionId: string | null;
  failureReason: string | null;
  correlationId: string;
  createdAt: Date;
  updatedAt: Date;
  paymentConfirmedAt: Date | null;
  mintCompletedAt: Date | null;
  webhookProcessedAt: Date | null;
  mintChainId?: number | null;
  mintTokenAddress?: string | null;
  mintRecoveryCheckedAt?: Date | null;
};

const depositTransactionSchema = new Schema<DepositTransaction>({
  id: { type: String, required: true, unique: true },
  orderCode: { type: String, required: true, unique: true },
  userId: { type: String, required: true, index: true },
  walletAddress: { type: String, required: true },
  amountVnd: { type: Number, required: true },
  tokenAmount: { type: Number, required: true },
  paymentUrl: { type: String, required: true },
  status: { type: String, required: true, index: true },
  onChainTransactionHash: { type: String, default: null },
  payosTransactionId: { type: String, default: null },
  failureReason: { type: String, default: null },
  correlationId: { type: String, required: true },
  createdAt: { type: Date, required: true },
  updatedAt: { type: Date, required: true },
  paymentConfirmedAt: { type: Date, default: null },
  mintCompletedAt: { type: Date, default: null },
  webhookProcessedAt: { type: Date, default: null },
  mintChainId: { type: Number, default: null },
  mintTokenAddress: { type: String, default: null },
  mintRecoveryCheckedAt: { type: Date, default: null }
});

const DepositTransactionModel = mongoose.model<DepositTransaction>('DepositTransaction', depositTransactionSchema);
export { DepositTransactionModel };

/**
 * Hàm tạo mới giao dịch nạp tiền.
 * Mục đích: lưu trạng thái chờ thanh toán ngay sau khi tạo payment link.
 */
export async function createDepositTransaction(transaction: DepositTransaction): Promise<DepositTransaction> {
  const createdTransaction = await DepositTransactionModel.create(transaction);
  return createdTransaction.toObject() as DepositTransaction;
}

/**
 * Hàm tìm giao dịch theo orderCode.
 * Mục đích: tra cứu giao dịch phục vụ webhook và màn hình trạng thái.
 */
export async function findDepositTransactionByOrderCode(orderCode: string): Promise<DepositTransaction | null> {
  return DepositTransactionModel.findOne({ orderCode }).lean<DepositTransaction>().exec();
}

/**
 * Hàm lấy danh sách giao dịch nạp tiền gần nhất theo người dùng.
 * Mục đích: cung cấp dữ liệu lịch sử cho sidebar trang deposit.
 */
export async function listRecentDepositTransactionsByUserId(
  userId: string,
  limit: number
): Promise<DepositTransaction[]> {
  return DepositTransactionModel.find({ userId })
    .sort({ createdAt: -1 })
    .limit(limit)
    .lean<DepositTransaction[]>()
    .exec();
}

/**
 * Hàm lấy danh sách giao dịch nạp tiền thất bại mới nhất.
 * Mục đích: cung cấp dữ liệu nguồn cho bảng log lỗi hệ thống của Admin.
 */
export async function findLatestFailedDepositTransactions(limitCount: number): Promise<DepositTransaction[]> {
  const normalizedLimitCount = Number.isFinite(limitCount)
    ? Math.max(1, Math.min(200, Math.floor(limitCount)))
    : 50;

  return DepositTransactionModel.find({ status: 'FAILED' })
    .sort({ updatedAt: -1 })
    .limit(normalizedLimitCount)
    .lean<DepositTransaction[]>()
    .exec();
}

/**
 * Hàm tính tổng token đã mint thành công theo người dùng.
 * Mục đích: cung cấp số dư token quy đổi từ luồng deposit cho sidebar.
 */
export async function calculateMintCompletedTokenBalanceByUserId(userId: string): Promise<number> {
  const aggregateResult = await DepositTransactionModel.aggregate<{ totalTokenBalance: number }>([
    {
      $match: {
        userId,
        status: 'MINT_COMPLETED'
      }
    },
    {
      $group: {
        _id: null,
        totalTokenBalance: { $sum: '$tokenAmount' }
      }
    }
  ]);

  if (aggregateResult.length === 0) {
    return 0;
  }

  return Number(aggregateResult[0].totalTokenBalance || 0);
}

/**
 * Chuyển trạng thái chỉ khi bản gốc và tuple tiền/ví chưa đổi trong Mongo.
 * Trả null khi request khác đã thắng; không cho bản đọc cũ ghi đè receipt hoặc sửa nguồn tiền.
 */
export async function updateDepositTransaction(
  transaction: DepositTransaction,
  previous: DepositTransaction
): Promise<DepositTransaction | null> {
  return DepositTransactionModel.findOneAndUpdate(
    { id: previous.id, orderCode: previous.orderCode, userId: previous.userId,
      walletAddress: previous.walletAddress, amountVnd: previous.amountVnd, tokenAmount: previous.tokenAmount,
      status: previous.status, updatedAt: previous.updatedAt, failureReason: previous.failureReason,
      onChainTransactionHash: previous.onChainTransactionHash,
      mintChainId: previous.mintChainId ?? null, mintTokenAddress: previous.mintTokenAddress ?? null },
    { $set: { status: transaction.status, updatedAt: transaction.updatedAt,
      paymentConfirmedAt: transaction.paymentConfirmedAt, webhookProcessedAt: transaction.webhookProcessedAt,
      payosTransactionId: transaction.payosTransactionId, onChainTransactionHash: transaction.onChainTransactionHash,
      mintCompletedAt: transaction.mintCompletedAt, failureReason: transaction.failureReason,
      mintChainId: transaction.mintChainId ?? null, mintTokenAddress: transaction.mintTokenAddress ?? null } },
    { returnDocument: 'after', runValidators: true }
  ).lean<DepositTransaction>().exec();
}

/** Giới hạn một lần đọc phục hồi mỗi phút giữa các backend, không đổi version trạng thái đang mint. */
export async function claimDepositMintRecovery(previous: DepositTransaction): Promise<DepositTransaction | null> {
  const now = new Date();
  return DepositTransactionModel.findOneAndUpdate({ id: previous.id, orderCode: previous.orderCode, userId: previous.userId, status: previous.status,
    updatedAt: previous.updatedAt, walletAddress: previous.walletAddress, amountVnd: previous.amountVnd,
    tokenAmount: previous.tokenAmount, mintChainId: previous.mintChainId, mintTokenAddress: previous.mintTokenAddress,
    $or: [{ mintRecoveryCheckedAt: null }, { mintRecoveryCheckedAt: { $lte: new Date(now.getTime() - DEPOSIT_MINT_RECOVERY_INTERVAL_MS) } }] },
  { $set: { mintRecoveryCheckedAt: now } }, { returnDocument: 'after' }).lean<DepositTransaction>().exec();
}
