import crypto from 'crypto';
import {
  createDepositTransaction,
  claimDepositMintRecovery,
  DEPOSIT_MINT_RECOVERY_INTERVAL_MS,
  DepositTransaction,
  findDepositTransactionByOrderCode,
  updateDepositTransaction
} from '../models/depositModel';
import {
  createPayosPaymentLink,
  getPayosPaymentLinkStatus,
  verifyPayosWebhookChecksum
} from './payosService';
import { mintTokenForDeposit } from './blockchainMintService';
import { getLogger } from '../config/logger';
import { retainTreasuryPaymentEvidence } from './treasuryPaymentEvidence.service';
import { findConfirmedDepositMint, getDepositMintScope, type DepositMintScope } from './depositMintReceipt.service';

type CreateDepositInput = {
  userId: string;
  walletAddress: string;
  amountVnd: number;
  correlationId: string;
  paymentFlow?: 'STANDARD' | 'AUDITOR_ONBOARDING' | 'AUDITOR_PORTAL';
};

type CreateDepositResult = {
  orderCode: string;
  paymentUrl: string;
  status: DepositTransaction['status'];
};

type PayosWebhookPayload = {
  orderCode?: string | number;
  code?: string | number;
  desc?: string;
  success?: boolean;
  status?: string;
  data?: Record<string, unknown>;
  signature?: string;
  checksum?: string;
  checksumSource?: 'header' | 'body' | 'missing';
};

type WebhookChecksumCandidate = {
  checksumData: Record<string, unknown>;
  checksumValue: string;
  verifyMode: 'payload_data' | 'payload_top_level' | 'payload_data_string';
};


type WebhookChecksumVerifyResult = {
  isValid: boolean;
  verifyMode: 'payload_data' | 'payload_top_level' | 'payload_data_string' | 'none';
  verifiedData?: Record<string, unknown>;
};

const logger = getLogger();
const minimumDepositAmountVnd = 10000;
const paymentTimeoutMilliseconds = 15 * 60 * 1000;
const payosOrderCodeRandomRange = 1_000_000;
const activeDepositSettlementByOrderCode = new Map<string, Promise<DepositTransaction>>();

/**
 * Hàm sinh orderCode duy nhất cho PayOS.
 * Mục đích: tạo mã đơn hàng dạng số để tương thích ràng buộc API PayOS.
 */
function generateOrderCode(): string {
  // PayOS chỉ nhận số nguyên JavaScript an toàn. Timestamp mili-giây ghép 4 chữ số
  // tạo ra 17 chữ số và đã vượt giới hạn này, nên dùng timestamp theo giây + 6 chữ số random.
  const timestampInSeconds = Math.floor(Date.now() / 1_000);
  const randomValue = crypto.randomBytes(3).readUIntBE(0, 3) % payosOrderCodeRandomRange;
  return `${timestampInSeconds}${randomValue.toString().padStart(6, '0')}`;
}

/**
 * Hàm tạo correlation id cho giao dịch nạp tiền.
 * Mục đích: phục vụ truy vết log xuyên suốt toàn bộ pipeline deposit.
 */
function generateCorrelationId(): string {
  return crypto.randomUUID();
}

/**
 * Hàm validate số tiền nạp từ người dùng.
 * Mục đích: chặn yêu cầu không hợp lệ theo quy tắc nghiệp vụ FR2.
 */
function validateDepositAmount(amountVnd: number): void {
  if (!Number.isFinite(amountVnd) || !Number.isInteger(amountVnd)) {
    throw new Error('Số tiền nạp phải là số nguyên hợp lệ.');
  }

  if (amountVnd < minimumDepositAmountVnd) {
    throw new Error('Số tiền nạp tối thiểu là 10,000 VNĐ.');
  }
}

/**
 * Hàm tạo giao dịch nạp tiền và payment link PayOS.
 * Mục đích: khởi tạo giao dịch trạng thái chờ thanh toán trước khi redirect người dùng.
 */
export async function createDepositRequest(input: CreateDepositInput): Promise<CreateDepositResult> {
  validateDepositAmount(input.amountVnd);

  const orderCode = generateOrderCode();
  const correlationId = input.correlationId || generateCorrelationId();
  const configuredReturnUrl = process.env.PAYOS_RETURN_URL || 'http://localhost:3000/deposit?paymentStatus=success';
  const configuredCancelUrl = process.env.PAYOS_CANCEL_URL || 'http://localhost:3000/deposit?paymentStatus=cancel';

  // Ghi chú logic phức tạp: luôn đính kèm orderCode vào URL để frontend polling đúng giao dịch
  // ngay cả khi cổng thanh toán không tự thêm orderCode khi redirect về hệ thống.
  const returnUrl = buildDepositPaymentRedirectUrl(configuredReturnUrl, orderCode, input.paymentFlow);
  const cancelUrl = buildDepositPaymentRedirectUrl(configuredCancelUrl, orderCode, input.paymentFlow);

  logger.info('Bắt đầu tạo payment link deposit.', {
    correlationId,
    walletAddress: input.walletAddress
  });

  const paymentLinkResult = await createPayosPaymentLink({
    orderCode,
    amountVnd: input.amountVnd,
    description: `NAPTIEN${orderCode.slice(-6)}`,
    returnUrl,
    cancelUrl
  });

  const now = new Date();
  await createDepositTransaction({
    id: crypto.randomUUID(),
    orderCode: paymentLinkResult.orderCode,
    userId: input.userId,
    walletAddress: input.walletAddress,
    amountVnd: input.amountVnd,
    tokenAmount: input.amountVnd,
    paymentUrl: paymentLinkResult.paymentUrl,
    status: 'PENDING_PAYMENT',
    onChainTransactionHash: null,
    payosTransactionId: null,
    failureReason: null,
    correlationId,
    createdAt: now,
    updatedAt: now,
    paymentConfirmedAt: null,
    mintCompletedAt: null,
    webhookProcessedAt: null
  });

  logger.info('Tạo payment link deposit thành công.', {
    correlationId,
    orderCode: paymentLinkResult.orderCode,
    walletAddress: input.walletAddress
  });

  return {
    orderCode: paymentLinkResult.orderCode,
    paymentUrl: paymentLinkResult.paymentUrl,
    status: 'PENDING_PAYMENT'
  };
}



/**
 * Hàm chuẩn hóa orderCode nhận từ webhook.
 * Mục đích: đảm bảo dữ liệu idempotency luôn nhất quán trước khi tra cứu DB.
 */
function normalizeOrderCode(value: unknown): string {
  if (typeof value === 'number') {
    return String(value);
  }

  if (typeof value === 'string' && value.trim().length > 0) {
    return value.trim();
  }

  return '';
}

/**
 * Hàm chuẩn hóa webhook data từ payload.
 * Mục đích: xử lý trường hợp data là chuỗi JSON hoặc không hợp lệ.
 */
function normalizeWebhookData(data: unknown): Record<string, unknown> {
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    return data as Record<string, unknown>;
  }

  if (typeof data === 'string' && data.trim().length > 0) {
    try {
      const parsedData = JSON.parse(data) as unknown;
      if (parsedData && typeof parsedData === 'object' && !Array.isArray(parsedData)) {
        return parsedData as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }

  return {};
}

/**
 * Xác định kết quả chỉ từ dữ liệu đã xác minh; envelope ngoài HMAC không có quyền đổi kết quả.
 */
function detectPaymentSuccess(webhookData: Record<string, unknown>): boolean {
  const dataCode = String(webhookData.code ?? '').trim();
  const normalizedStatus = String(webhookData.status ?? '').trim().toUpperCase();
  if (dataCode) return dataCode === '00';

  if (normalizedStatus === 'PAID' || normalizedStatus === 'SUCCESS' || normalizedStatus === 'COMPLETED') {
    return true;
  }

  return false;
}

/**
 * Xây dựng URL PayOS trả người dùng về đúng ngữ cảnh đã khởi tạo phiếu nạp.
 * Mục đích: chỉ cho phép các luồng nội bộ đã định nghĩa, không tin URL redirect do client gửi lên.
 */
function buildDepositPaymentRedirectUrl(
  configuredRedirectUrl: string,
  orderCode: string,
  paymentFlow: CreateDepositInput['paymentFlow']
): string {
  const redirectUrl = new URL(configuredRedirectUrl);

  if (paymentFlow === 'AUDITOR_ONBOARDING') {
    redirectUrl.pathname = '/register';
    redirectUrl.searchParams.set('role', 'auditor');
    redirectUrl.searchParams.set('paymentFlow', 'auditor_onboarding');
  }

  if (paymentFlow === 'AUDITOR_PORTAL') {
    redirectUrl.pathname = '/auditor';
    redirectUrl.searchParams.set('paymentFlow', 'auditor_portal');
  }

  redirectUrl.searchParams.set('orderCode', orderCode);
  return redirectUrl.toString();
}

/**
 * Hàm xác định trạng thái thanh toán thành công từ API đối soát PayOS.
 * Mục đích: chỉ mint khi PayOS trả về trạng thái hoàn tất, không tin dữ liệu redirect từ trình duyệt.
 */
function isPayosPaymentStatusPaid(status: string): boolean {
  return ['PAID', 'SUCCESS', 'COMPLETED'].includes(status.trim().toUpperCase());
}

/**
 * Hàm trích xuất mã giao dịch PayOS từ webhook.
 * Mục đích: lưu dấu vết đối soát để audit và truy vết giao dịch ngân hàng.
 */
function extractPayosTransactionId(webhookData: Record<string, unknown>): string | null {
  const transactionId = webhookData.transactionNo || webhookData.reference || webhookData.paymentLinkId;
  return transactionId ? String(transactionId) : null;
}

/**
 * Hàm kiểm tra giao dịch chờ thanh toán đã hết hạn hay chưa.
 * Mục đích: tự động hủy giao dịch quá 15 phút theo yêu cầu FR2.
 */
function isPendingPaymentExpired(transaction: DepositTransaction, currentTime: Date): boolean {
  if (transaction.status !== 'PENDING_PAYMENT') {
    return false;
  }

  const createdTimestamp = transaction.createdAt.getTime();
  const expiredTimestamp = createdTimestamp + paymentTimeoutMilliseconds;
  return currentTime.getTime() > expiredTimestamp;
}

/**
 * Hàm mint token với cơ chế retry giới hạn.
 * Giữ nguyên deployment đã claim trong mọi lần retry, không chuyển mạng/token khi cấu hình đổi.
 */
async function mintTokenWithRetry(
  walletAddress: string,
  tokenAmount: number,
  orderCode: string,
  correlationId: string,
  scope: DepositMintScope
): Promise<{ transactionHash: string }> {
  const maximumMintRetryCount = 3;

  for (let currentAttempt = 1; currentAttempt <= maximumMintRetryCount; currentAttempt += 1) {
    try {
      const mintResult = await mintTokenForDeposit(walletAddress, tokenAmount, orderCode, scope);
      return mintResult;
    } catch (error) {
      logger.error(`Mint token thất bại ở lần thử ${currentAttempt}/${maximumMintRetryCount}.`, {
        correlationId,
        errorMessage: (error as Error).message
      });

      if (currentAttempt === maximumMintRetryCount) {
        throw error;
      }
    }
  }

  throw new Error('Mint token thất bại sau khi đã retry tối đa.');
}

/**
 * Hàm xác nhận giao dịch đã thanh toán và mint token vào ví người dùng.
 * Chỉ request thắng CAS tại Mongo mới mint; lỗi lưu receipt không được coi là lỗi mint.
 */
async function finalizeVerifiedDepositPayment(
  depositTransaction: DepositTransaction,
  payosTransactionId: string | null
): Promise<DepositTransaction> {
  const paymentConfirmedAt = new Date();
  const scope = getDepositMintScope();
  const paymentConfirmedTransaction: DepositTransaction = {
    ...depositTransaction,
    status: 'PAYMENT_CONFIRMED',
    updatedAt: paymentConfirmedAt,
    paymentConfirmedAt,
    mintChainId: scope.chainId,
    mintTokenAddress: scope.tokenAddress,
    webhookProcessedAt: paymentConfirmedAt,
    payosTransactionId: payosTransactionId || depositTransaction.payosTransactionId
  };

  const claimed = await updateDepositTransaction(paymentConfirmedTransaction, depositTransaction);
  if (!claimed) return readCurrentDepositTransaction(depositTransaction.orderCode);
  logger.info('Thanh toán deposit đã được xác nhận, bắt đầu mint token.', {
    correlationId: paymentConfirmedTransaction.correlationId,
    orderCode: paymentConfirmedTransaction.orderCode,
    walletAddress: paymentConfirmedTransaction.walletAddress,
    finalStatus: paymentConfirmedTransaction.status
  });

  let mintResult: { transactionHash: string };
  try {
    mintResult = await mintTokenWithRetry(
      claimed.walletAddress,
      claimed.tokenAmount,
      claimed.orderCode,
      claimed.correlationId,
      scope
    );
  } catch (error) {
    const failedAfterMintTransaction: DepositTransaction = {
      ...claimed,
      status: 'FAILED',
      updatedAt: new Date(),
      failureReason: `Mint token thất bại: ${(error as Error).message}`
    };

    const failed = await updateDepositTransaction(failedAfterMintTransaction, claimed);
    logger.error('Mint token deposit thất bại.', {
      correlationId: paymentConfirmedTransaction.correlationId,
      orderCode: failedAfterMintTransaction.orderCode,
      walletAddress: failedAfterMintTransaction.walletAddress,
      finalStatus: failedAfterMintTransaction.status,
      errorMessage: (error as Error).message
    });

    return failed ?? readCurrentDepositTransaction(depositTransaction.orderCode);
  }

  const mintCompletedAt = new Date();
  // Lưu receipt nằm ngoài catch mint: lỗi Mongo giữ trạng thái đang xác nhận để đối soát lại.
  const completed = await updateDepositTransaction({ ...claimed, status: 'MINT_COMPLETED',
    onChainTransactionHash: mintResult.transactionHash, mintCompletedAt, updatedAt: mintCompletedAt, failureReason: null }, claimed);
  return completed ?? readCurrentDepositTransaction(depositTransaction.orderCode);
}

/** Đọc kết quả request thắng CAS; thiếu bản gốc phải báo lỗi thay vì trả trạng thái chưa được lưu. */
async function readCurrentDepositTransaction(orderCode: string): Promise<DepositTransaction> {
  const current = await findDepositTransactionByOrderCode(orderCode);
  if (!current) throw new Error('Không tìm thấy giao dịch deposit theo orderCode.');
  return current;
}

/**
 * Hàm tuần tự hóa việc mint theo orderCode trong một tiến trình backend.
 * Gộp promise trong process; CAS tại Mongo là điều kiện chống mint lặp giữa nhiều backend.
 */
async function settleVerifiedDepositPayment(
  depositTransaction: DepositTransaction,
  payosTransactionId: string | null
): Promise<DepositTransaction> {
  const activeSettlement = activeDepositSettlementByOrderCode.get(depositTransaction.orderCode);
  if (activeSettlement) {
    return activeSettlement;
  }

  const settlementPromise = finalizeVerifiedDepositPayment(depositTransaction, payosTransactionId);
  activeDepositSettlementByOrderCode.set(depositTransaction.orderCode, settlementPromise);

  try {
    return await settlementPromise;
  } finally {
    activeDepositSettlementByOrderCode.delete(depositTransaction.orderCode);
  }
}


/**
 * Hàm lấy danh sách dữ liệu có thể dùng để verify checksum webhook.
 * Mục đích: tương thích nhiều biến thể payload PayOS (top-level và payload.data).
 */
function buildWebhookChecksumCandidates(payload: PayosWebhookPayload): WebhookChecksumCandidate[] {
  const webhookData = normalizeWebhookData(payload.data);
  const topLevelData = { ...payload } as Record<string, unknown>;
  delete topLevelData.signature; delete topLevelData.checksum; delete topLevelData.checksumSource;
  const checksumValue = String(payload.signature || payload.checksum || '').trim();

  if (!checksumValue) {
    return [];
  }

  const checksumCandidates: WebhookChecksumCandidate[] = [];

  if (Object.keys(webhookData).length > 0) {
    checksumCandidates.push({
      checksumData: webhookData,
      checksumValue,
      verifyMode: 'payload_data'
    });
    return checksumCandidates;
  }

  checksumCandidates.push({
    checksumData: topLevelData,
    checksumValue,
    verifyMode: 'payload_top_level'
  });

  return checksumCandidates;
}

/**
 * Hàm xác thực checksum webhook với cơ chế fallback đa payload.
 * Mục đích: tránh false-negative khi PayOS ký trên cấu trúc dữ liệu khác nhau.
 */
function verifyWebhookChecksumCandidates(checksumCandidates: WebhookChecksumCandidate[]): WebhookChecksumVerifyResult {
  for (const checksumCandidate of checksumCandidates) {
    const isValid = verifyPayosWebhookChecksum(checksumCandidate.checksumData, checksumCandidate.checksumValue);
    if (isValid) {
      return { isValid: true, verifyMode: checksumCandidate.verifyMode, verifiedData: checksumCandidate.checksumData };
    }
  }

  return { isValid: false, verifyMode: 'none' };
}

/**
 * Hàm xử lý webhook PayOS cho nghiệp vụ deposit.
 * Mục đích: kiểm HMAC cùng tuple đã ký trước cập nhật trạng thái hoặc mint token on-chain.
 */
export async function processDepositWebhook(payload: PayosWebhookPayload): Promise<DepositTransaction> {
  const checksumCandidates = buildWebhookChecksumCandidates(payload);

  const checksumVerifyResult = verifyWebhookChecksumCandidates(checksumCandidates);
  if (checksumCandidates.length === 0 || !checksumVerifyResult.isValid) {
    logger.warn('Webhook deposit checksum không hợp lệ.', {
      checksumSource: payload.checksumSource || 'missing',
      verifyMode: checksumVerifyResult.verifyMode
    });
    throw new Error('Webhook checksum không hợp lệ.');
  }
  const webhookData = checksumVerifyResult.verifiedData!;
  const orderCode = normalizeOrderCode(webhookData.orderCode);
  if (!orderCode || !/^[1-9]\d*$/.test(orderCode) || !Number.isSafeInteger(Number(orderCode))) throw new Error('Webhook thiếu orderCode hợp lệ đã ký.');

  logger.info('Webhook deposit checksum hợp lệ.', {
    orderCode,
    checksumSource: payload.checksumSource || 'missing',
    verifyMode: checksumVerifyResult.verifyMode
  });

  const depositTransaction = await findDepositTransactionByOrderCode(orderCode);
  if (!depositTransaction) {
    throw new Error('Không tìm thấy giao dịch deposit theo orderCode.');
  }

  const isPaymentSuccess = detectPaymentSuccess(webhookData);
  const treasuryAccount = process.env.PAYOS_TREASURY_ACCOUNT_NUMBER?.trim();
  if (isPaymentSuccess && (typeof webhookData.amount !== 'number' || !Number.isSafeInteger(webhookData.amount)
    || webhookData.amount !== depositTransaction.amountVnd || depositTransaction.tokenAmount !== depositTransaction.amountVnd
    || webhookData.amount <= 0 || webhookData.currency !== 'VND'
    || !String(webhookData.reference || '').trim() || (treasuryAccount && webhookData.accountNumber !== treasuryAccount))) {
    throw new Error('Chứng từ PayOS không khớp số tiền, loại tiền hoặc tài khoản nạp.');
  }
  if (isPaymentSuccess) await retainTreasuryPaymentEvidence({ flow: 'ACCOUNT_DEPOSIT', sourceId: depositTransaction.id, orderCode,
    amountVnd: depositTransaction.amountVnd, data: webhookData, signature: String(payload.signature || payload.checksum || '').trim() });
  const now = new Date();

  if (depositTransaction.status === 'MINT_COMPLETED') {
    logger.info('Webhook deposit được bỏ qua do giao dịch đã mint hoàn tất.', {
      correlationId: depositTransaction.correlationId,
      orderCode: depositTransaction.orderCode,
      finalStatus: depositTransaction.status
    });
    return depositTransaction;
  }

  if (depositTransaction.status === 'FAILED') {
    if (isPaymentSuccess) {
      // Ghi chú logic phức tạp: webhook thành công đến sau khi giao dịch đã FAILED là case lệch trạng thái,
      // cần giữ nguyên FAILED để tránh mint sai và chuyển sang luồng đối soát/hoàn tiền thủ công.
      logger.error(`Phát hiện thanh toán đến muộn sau khi giao dịch đã FAILED (orderCode=${depositTransaction.orderCode}), yêu cầu đối soát thủ công.`, {
        correlationId: depositTransaction.correlationId,
        orderCode: depositTransaction.orderCode,
        walletAddress: depositTransaction.walletAddress,
        finalStatus: depositTransaction.status
      });
    } else {
      logger.info('Webhook deposit được bỏ qua do giao dịch đã FAILED.', {
        correlationId: depositTransaction.correlationId,
        orderCode: depositTransaction.orderCode,
        walletAddress: depositTransaction.walletAddress,
        finalStatus: depositTransaction.status
      });
    }

    return depositTransaction;
  }

  if (depositTransaction.status === 'PAYMENT_CONFIRMED') {
    // Ghi chú logic phức tạp: webhook có thể bị gửi lặp sau khi hệ thống đã xác nhận thanh toán.
    // Cần bỏ qua để đảm bảo idempotent theo orderCode và tránh nguy cơ mint lặp.
    logger.info('Webhook deposit được bỏ qua do giao dịch đã ở trạng thái PAYMENT_CONFIRMED.', {
      correlationId: depositTransaction.correlationId,
      orderCode: depositTransaction.orderCode,
      walletAddress: depositTransaction.walletAddress,
      finalStatus: depositTransaction.status
    });
    return depositTransaction;
  }

  if (isPaymentSuccess && isPendingPaymentExpired(depositTransaction, now)) {
    const latePaidFailedTransaction: DepositTransaction = {
      ...depositTransaction,
      status: 'FAILED',
      updatedAt: now,
      webhookProcessedAt: now,
      payosTransactionId: extractPayosTransactionId(webhookData),
      failureReason: 'Thanh toán thành công sau thời hạn 15 phút. Giao dịch được giữ để đối soát/hoàn tiền thủ công.'
    };

    const updated = await updateDepositTransaction(latePaidFailedTransaction, depositTransaction);
    if (!updated) return readCurrentDepositTransaction(orderCode);
    logger.error(`Phát hiện thanh toán đến sau thời hạn 15 phút (orderCode=${latePaidFailedTransaction.orderCode}), không thực hiện mint token.`, {
      correlationId: latePaidFailedTransaction.correlationId,
      orderCode: latePaidFailedTransaction.orderCode,
      finalStatus: latePaidFailedTransaction.status
    });

    return updated;
  }

  if (!isPaymentSuccess) {
    const failedTransaction: DepositTransaction = {
      ...depositTransaction,
      status: 'FAILED',
      updatedAt: now,
      webhookProcessedAt: now,
      failureReason: typeof webhookData.desc === 'string' ? webhookData.desc : 'Thanh toán thất bại từ PayOS.'
    };

    const updated = await updateDepositTransaction(failedTransaction, depositTransaction);
    if (!updated) return readCurrentDepositTransaction(orderCode);
    logger.warn('Thanh toán deposit thất bại từ webhook.', {
      correlationId: depositTransaction.correlationId,
      orderCode: failedTransaction.orderCode,
      finalStatus: failedTransaction.status
    });
    return updated;
  }

  return settleVerifiedDepositPayment(depositTransaction, extractPayosTransactionId(webhookData));
}

/**
 * Hàm đối soát giao dịch deposit đang chờ với PayOS.
 * Khôi phục giao dịch PAID khi webhook trễ, giữ tỷ lệ một DCT trên một VNĐ và claim Mongo trước mint.
 */
export async function reconcilePendingDepositPayment(transaction: DepositTransaction): Promise<DepositTransaction> {
  if (transaction.status === 'PAYMENT_CONFIRMED' || (transaction.status === 'FAILED' && transaction.paymentConfirmedAt)) {
    return recoverDepositMintReceipt(transaction);
  }
  const isTimedOutPayment = transaction.status === 'FAILED'
    && Boolean(transaction.failureReason?.includes('Quá thời gian thanh toán 15 phút.'));
  if (transaction.status !== 'PENDING_PAYMENT' && !isTimedOutPayment) {
    return transaction;
  }
  if (!Number.isSafeInteger(transaction.amountVnd) || transaction.amountVnd <= 0 || transaction.tokenAmount !== transaction.amountVnd) {
    throw new Error('Số token không khớp số tiền nạp hợp lệ.');
  }

  const payosPaymentLink = await getPayosPaymentLinkStatus(transaction.orderCode);
  if (payosPaymentLink.orderCode !== transaction.orderCode || payosPaymentLink.amountVnd !== transaction.amountVnd) {
    throw new Error('Dữ liệu đối soát PayOS không khớp với giao dịch nạp tiền.');
  }

  if (!isPayosPaymentStatusPaid(payosPaymentLink.status)) {
    return transaction;
  }

  if (isTimedOutPayment) {
    logger.warn('Khôi phục giao dịch deposit đã timeout sau khi PayOS đối soát PAID.', {
      correlationId: transaction.correlationId,
      orderCode: transaction.orderCode
    });
  }

  return settleVerifiedDepositPayment(transaction, payosPaymentLink.paymentLinkId);
}

/** Khôi phục receipt từ chain sau khi kiểm chủ sở hữu ở controller; không mint hoặc sửa chứng từ tiền vào. */
export async function recoverDepositMintReceipt(transaction: DepositTransaction): Promise<DepositTransaction> {
  const confirmedAt = transaction.paymentConfirmedAt?.getTime();
  if (!['PAYMENT_CONFIRMED', 'FAILED'].includes(transaction.status) || !confirmedAt || !Number.isFinite(confirmedAt)
    || Date.now() - confirmedAt < DEPOSIT_MINT_RECOVERY_INTERVAL_MS
    || !transaction.mintChainId || !transaction.mintTokenAddress || transaction.tokenAmount !== transaction.amountVnd) return transaction;
  const claimed = await claimDepositMintRecovery(transaction);
  if (!claimed) return readCurrentDepositTransaction(transaction.orderCode);
  try {
    const receipt = await findConfirmedDepositMint({ chainId: claimed.mintChainId!, tokenAddress: claimed.mintTokenAddress!,
      walletAddress: claimed.walletAddress, amountVnd: claimed.amountVnd, orderCode: claimed.orderCode });
    if (!receipt) return readCurrentDepositTransaction(transaction.orderCode);
    const completed = await updateDepositTransaction({ ...claimed, status: 'MINT_COMPLETED',
      onChainTransactionHash: receipt.transactionHash, mintCompletedAt: receipt.confirmedAt, failureReason: null, updatedAt: new Date() }, claimed);
    return completed ?? readCurrentDepositTransaction(transaction.orderCode);
  } catch {
    logger.warn('Chưa xác minh được receipt mint để khôi phục trạng thái.');
    return readCurrentDepositTransaction(transaction.orderCode);
  }
}

/**
 * Hàm tra cứu trạng thái giao dịch deposit theo orderCode.
 * Cho frontend polling; đánh dấu timeout bằng CAS để không ghi đè request thanh toán đã thắng.
 */
export async function getDepositTransactionStatus(orderCode: string): Promise<DepositTransaction | null> {
  if (!orderCode || orderCode.trim().length === 0) {
    return null;
  }

  const normalizedOrderCode = orderCode.trim();
  const depositTransaction = await findDepositTransactionByOrderCode(normalizedOrderCode);
  if (!depositTransaction) {
    return null;
  }

  const currentTime = new Date();
  if (!isPendingPaymentExpired(depositTransaction, currentTime)) {
    return depositTransaction;
  }

  // Ghi chú logic phức tạp: timeout được xử lý ngay tại API polling để tránh phụ thuộc cron job,
  // đảm bảo giao dịch chuyển FAILED nhất quán ngay khi người dùng quay lại kiểm tra trạng thái.
  const timeoutFailedTransaction: DepositTransaction = {
    ...depositTransaction,
    status: 'FAILED',
    updatedAt: currentTime,
    failureReason: 'Quá thời gian thanh toán 15 phút.'
  };

  const updated = await updateDepositTransaction(timeoutFailedTransaction, depositTransaction);
  if (!updated) return readCurrentDepositTransaction(normalizedOrderCode);
  logger.warn(`Giao dịch deposit bị hủy do quá thời gian chờ thanh toán (orderCode=${timeoutFailedTransaction.orderCode}).`, {
    correlationId: timeoutFailedTransaction.correlationId
  });

  return updated;
}
