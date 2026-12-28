import { claimExecutorExpiry, updateDisbursementByRequestIdWithCondition, type DisbursementRecord } from '../models/disbursementModel';
import { getDisbursementExecutorContext, getExecutorOperator, readVerifiedExecutorRequest } from './disbursementExecutorChain.service';
import { ApplicationError } from '../utils/applicationError';
import { getLogger } from '../config/logger';

const MAX_EXPIRIES_PER_CYCLE = 25;
const PENDING_STATUS = 1;
const REJECTED_STATUS = 5;
const CANCELLED_STATUS = 6;
const EXPIRED_STATUS = 7;

/** Giải phóng reservation đúng request đã hết hạn; không chờ mining trong vòng polling. */
export async function reconcileExecutorExpiry(record: DisbursementRecord): Promise<void> {
  const context = await getDisbursementExecutorContext();
  // Hàm đọc kiểm cả deployment, project, amount, beneficiary và CID trước mọi lệnh ghi.
  const request = await readVerifiedExecutorRequest(record);
  const scope = { status: 'EXPIRED', chainId: context.chainId, executorAddress: context.address.toLowerCase() };
  if ([EXPIRED_STATUS, REJECTED_STATUS, CANCELLED_STATUS].includes(request.status)) {
    // EXPIRED đã rời hàng đợi; chỉ đổi status khi chain cho thấy đã bị từ chối/hủy để tránh rerank thừa.
    const status = request.status === REJECTED_STATUS ? 'REJECTED' : request.status === CANCELLED_STATUS ? 'CANCELLED' : undefined;
    await updateDisbursementByRequestIdWithCondition(record.requestId, scope, { ...(status ? { status } : {}), expiryConfirmedAt: new Date() });
    return;
  }
  if (request.status !== PENDING_STATUS) throw new ApplicationError('Request hết hạn trong DB nhưng đã duyệt trên chain; cần đối soát riêng.', 409, 'CHAIN_BINDING_MISMATCH');
  if (record.expiryTransactionHash) {
    const receipt = await context.provider.getTransactionReceipt(record.expiryTransactionHash);
    if (receipt && receipt.status === 0 && await receipt.confirmations() >= context.confirmations) {
      await updateDisbursementByRequestIdWithCondition(record.requestId, { ...scope, expiryTransactionHash: record.expiryTransactionHash }, { expiryTransactionHash: null });
    }
    // Hash đang pending hoặc thành công nhưng chưa đủ block phải tiếp tục được theo dõi, không phát lại.
    return;
  }
  const [latest, block] = await Promise.all([context.contract.getRequest(record.onChainRequestId), context.provider.getBlock('latest')]);
  if (Number(latest.status) !== PENDING_STATUS || !block || BigInt(block.timestamp) <= BigInt(latest.timeoutDeadline)) return;
  const operator = await getExecutorOperator('REQUEST_CREATOR_ROLE');
  if (operator.chainId !== context.chainId || operator.address.toLowerCase() !== context.address.toLowerCase()) throw new ApplicationError('Deployment đã đổi trong lúc đối soát hết hạn.', 409, 'CHAIN_BINDING_MISMATCH');
  const transaction = await operator.writable.expireRequest(record.onChainRequestId);
  await updateDisbursementByRequestIdWithCondition(record.requestId, scope, { expiryTransactionHash: transaction.hash });
}

/** Quét tối đa 25 ca trong deployment hiện tại; lỗi một ca không ngăn các ca phía sau. */
export async function reconcileExecutorExpiries(): Promise<void> {
  const context = await getDisbursementExecutorContext();
  for (let index = 0; index < MAX_EXPIRIES_PER_CYCLE; index += 1) {
    const record = await claimExecutorExpiry({ chainId: context.chainId, executorAddress: context.address.toLowerCase() }, new Date());
    if (!record) break;
    try { await reconcileExecutorExpiry(record); }
    catch { getLogger().warn('Request hết hạn đang chờ giải phóng reservation on-chain.', { requestId: record.requestId }); }
  }
}
