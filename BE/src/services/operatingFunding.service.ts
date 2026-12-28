import { randomInt } from 'node:crypto';
import { id } from 'ethers';
import { z } from 'zod';
import { findUserById } from '../models/authModel';
import { findDaoFundingByOrderCode } from '../models/daoFundingModel';
import { findDepositTransactionByOrderCode } from '../models/depositModel';
import { findOperatingFundingByOrderCode, OperatingFundingModel, type OperatingFundingRecord } from '../models/operatingFundingModel';
import { findGuestDepositByOrderCodeRepo } from '../repositories/guestDepositRepository';
import { findGuestPayosDonationByOrderCode } from '../repositories/guestPayosDonationRepository';
import { ApplicationError } from '../utils/applicationError';
import { createPayosPaymentLink, getPayosPaymentLinkStatus, verifyPayosWebhookChecksum } from './payosService';
import { retainTreasuryPaymentEvidence } from './treasuryPaymentEvidence.service';

const OPERATING_ORDER_CODE_BASE = 7_000_000_000_000_000n;
const ORDER_CODE_RANDOM_RANGE = 281_474_976_710_655;
const MINIMUM_FUNDING_VND = 10_000;
const PAYMENT_LOOKUP_TIMEOUT_MS = 30_000;
const FUNDING_PAGE_SIZE = 25;
const fundingIdSchema = z.string().uuid();
const bankDataSchema = z.object({
  orderCode: z.number().int().positive().safe(), amount: z.number().int().positive().safe(),
  accountNumber: z.string().min(1).max(64), reference: z.string().trim().min(1).max(200),
  paymentLinkId: z.string().min(1).max(200), currency: z.literal('VND'), code: z.literal('00')
}).passthrough();

export type OperatingFundingView = Pick<OperatingFundingRecord, 'fundingId' | 'ownerKind' | 'amountVnd' | 'createdAt' | 'paymentUrl' | 'bankConfirmedAt'>;
interface FundingOwner { ownerKind: OperatingFundingRecord['ownerKind']; ownerId: string; treasuryAccountHash: string; }

/** Tài khoản nạp phải được cấu hình rõ; không mặc định dùng tài khoản của một người nhận. */
function operatingTreasuryAccount(): string {
  const account = process.env.PAYOS_TREASURY_ACCOUNT_NUMBER?.trim();
  if (!account) throw new ApplicationError('Chưa cấu hình tài khoản nhận kinh phí.', 503, 'SIGNING_UNAVAILABLE');
  return account;
}

/** Chủ tiền do server xác định: tổ chức chỉ có kinh phí của mình, admin thao tác nguồn hệ thống. */
async function fundingOwner(userId: string): Promise<FundingOwner> {
  const user = await findUserById(userId);
  if (!user || user.accountStatus !== 'ACTIVE' || user.isSybil || !['admin', 'organizations'].includes(user.role)) {
    throw new ApplicationError('Không có quyền quản lý kinh phí chuyển tiền.', 403, 'FORBIDDEN');
  }
  return { ownerKind: user.role === 'admin' ? 'SYSTEM' : 'ORGANIZATION',
    ownerId: user.role === 'admin' ? 'SYSTEM' : user.id, treasuryAccountHash: id(operatingTreasuryAccount()) };
}

/** Chứng từ, mã ngân hàng và tài khoản không nằm trong DTO trả cho giao diện. */
export function operatingFundingView(record: OperatingFundingRecord): OperatingFundingView {
  return { fundingId: record.fundingId, ownerKind: record.ownerKind, amountVnd: record.amountVnd,
    createdAt: record.createdAt, paymentUrl: record.paymentUrl, bankConfirmedAt: record.bankConfirmedAt };
}

/** Từ chối mã đã thuộc luồng nạp DCT, quyên góp hoặc nguồn dự trữ DAO. */
async function assertDedicatedOperatingOrder(orderCode: string): Promise<void> {
  const owners = await Promise.all([findDepositTransactionByOrderCode(orderCode), findGuestDepositByOrderCodeRepo(orderCode),
    findGuestPayosDonationByOrderCode(orderCode), findDaoFundingByOrderCode(orderCode)]);
  if (owners.some(Boolean)) throw new ApplicationError('Mã thanh toán đã thuộc nguồn tiền khác.', 409, 'CONFLICT');
}

/** Nhận diện cạnh tranh unique để đọc lại ý định cũ; không bỏ qua lỗi database khác. */
function isDuplicateKey(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && error.code === 11000);
}

/** Đọc đúng chủ tiền/tài khoản hiện hành, kể cả sau khi quyền hoặc cấu hình thay đổi trong lúc chờ provider. */
async function readOperatingFundingIntent(userId: string, fundingId: string): Promise<OperatingFundingRecord> {
  const owner = await fundingOwner(userId);
  if (!fundingIdSchema.safeParse(fundingId).success) throw new ApplicationError('Mã khoản nạp không hợp lệ.', 400, 'VALIDATION_ERROR');
  const record = await OperatingFundingModel.findOne({ fundingId, ...owner }).lean<OperatingFundingRecord>().exec();
  if (!record) throw new ApplicationError('Không tìm thấy khoản nạp kinh phí thuộc tài khoản này.', 404, 'NOT_FOUND');
  await assertDedicatedOperatingOrder(record.orderCode);
  return record;
}

/** Lưu ý định bất biến trước POST; cùng UUID không tạo lệnh nạp khác khi timeout hoặc hai yêu cầu chạy đồng thời. */
export async function createOperatingFunding(userId: string, fundingId: string, amountVnd: number): Promise<OperatingFundingView> {
  const owner = await fundingOwner(userId);
  if (!fundingIdSchema.safeParse(fundingId).success || !Number.isSafeInteger(amountVnd) || amountVnd < MINIMUM_FUNDING_VND) {
    throw new ApplicationError('Khoản nạp phải từ 10.000 VNĐ, mã yêu cầu phải hợp lệ.', 400, 'VALIDATION_ERROR');
  }
  const redirect = new URL('/emergency-disbursement', process.env.FRONTEND_URL || 'http://localhost:3000');
  if (!['http:', 'https:'].includes(redirect.protocol) || redirect.username || redirect.password) throw new ApplicationError('Cấu hình đường trở về không hợp lệ.', 503, 'SIGNING_UNAVAILABLE');
  const orderCode = String(OPERATING_ORDER_CODE_BASE + BigInt(randomInt(ORDER_CODE_RANDOM_RANGE)));
  await assertDedicatedOperatingOrder(orderCode);
  const record: OperatingFundingRecord = { ...owner, fundingId, orderCode, amountVnd, createdBy: userId,
    createdAt: new Date(), paymentUrl: null, bankTransactionKey: null, bankEvidenceHash: null, bankConfirmedAt: null };
  let inserted = false;
  try {
    const result = await OperatingFundingModel.updateOne({ fundingId }, { $setOnInsert: record }, { upsert: true, runValidators: true }).exec();
    inserted = Boolean(result.upsertedCount);
  } catch (error) { if (!isDuplicateKey(error)) throw error; }
  if (!inserted) {
    const existing = await OperatingFundingModel.findOne({ fundingId }).lean<OperatingFundingRecord>().exec();
    if (!existing || existing.createdBy !== userId || existing.amountVnd !== amountVnd || existing.ownerKind !== owner.ownerKind
      || existing.ownerId !== owner.ownerId || existing.treasuryAccountHash !== owner.treasuryAccountHash) {
      throw new ApplicationError('Mã yêu cầu nạp đã có nội dung hoặc chủ tiền khác.', 409, 'CONFLICT');
    }
    return operatingFundingView(existing);
  }
  const link = await createPayosPaymentLink({ orderCode, amountVnd, description: 'NAPKINHPHI', returnUrl: redirect.toString(), cancelUrl: redirect.toString() });
  const checkout = new URL(link.paymentUrl);
  if (link.orderCode !== orderCode || checkout.origin !== 'https://pay.payos.vn' || checkout.username || checkout.password) {
    throw new ApplicationError('Link thanh toán không khớp khoản nạp.', 409, 'PAYOUT_UNVERIFIED');
  }
  await OperatingFundingModel.updateOne({ fundingId, paymentUrl: null, bankConfirmedAt: null }, { $set: { paymentUrl: link.paymentUrl } }).exec();
  return operatingFundingView(await readOperatingFundingIntent(userId, fundingId));
}

/** Ghi nguồn kinh phí một lần từ HMAC ngân hàng; không gọi mint, cấp Vault, ghi phí thực hoặc tự coi là tiền khả dụng. */
export async function confirmOperatingBankDeposit(payload: unknown): Promise<void> {
  const envelope = z.object({ data: z.record(z.unknown()), signature: z.string().regex(/^[a-fA-F0-9]{64}$/) }).safeParse(payload);
  if (!envelope.success || !verifyPayosWebhookChecksum(envelope.data.data, envelope.data.signature)) throw new ApplicationError('Chứng từ PayOS không hợp lệ.', 403, 'INVALID_SIGNATURE');
  const parsed = bankDataSchema.safeParse(envelope.data.data);
  const account = operatingTreasuryAccount();
  if (!parsed.success || parsed.data.accountNumber !== account) throw new ApplicationError('Tiền nhận không khớp tài khoản hoặc trạng thái thanh toán.', 409, 'PAYOUT_UNVERIFIED');
  const bank = parsed.data;
  const record = await findOperatingFundingByOrderCode(String(bank.orderCode));
  if (!record || record.amountVnd !== bank.amount || record.treasuryAccountHash !== id(account)) throw new ApplicationError('Chứng từ không khớp khoản nạp kinh phí.', 409, 'PAYOUT_UNVERIFIED');
  await assertDedicatedOperatingOrder(record.orderCode);
  const bankTransactionKey = id(JSON.stringify(['PAYOS', account, bank.reference]));
  const bankEvidenceHash = id(JSON.stringify(Object.entries(envelope.data.data).sort(([left], [right]) => left.localeCompare(right))));
  // Sổ chứng từ chung chống dùng lại nguồn cho cả luồng mint/DAO. Retry sau lỗi ghi projection vẫn dùng đúng bản ký cũ.
  await retainTreasuryPaymentEvidence({ flow: 'OPERATING_FUNDING', sourceId: record.fundingId, orderCode: record.orderCode,
    amountVnd: record.amountVnd, data: envelope.data.data, signature: envelope.data.signature });
  if (operatingTreasuryAccount() !== account) throw new ApplicationError('Tài khoản nhận kinh phí đã đổi; cần đối soát lại.', 409, 'CONFLICT');
  try {
    await OperatingFundingModel.updateOne({ fundingId: record.fundingId, bankConfirmedAt: null },
      { $set: { bankTransactionKey, bankEvidenceHash, bankConfirmedAt: new Date() } }, { runValidators: true }).exec();
  } catch (error) {
    if (isDuplicateKey(error)) throw new ApplicationError('Chứng từ đã thuộc khoản nạp khác.', 409, 'CONFLICT');
    throw error;
  }
  const saved = await findOperatingFundingByOrderCode(record.orderCode);
  if (!saved?.bankConfirmedAt || saved.bankTransactionKey !== bankTransactionKey || saved.bankEvidenceHash !== bankEvidenceHash) {
    throw new ApplicationError('Khoản nạp đã có chứng từ khác; cần đối soát.', 409, 'CONFLICT');
  }
}

/** Danh sách nguồn nạp theo chủ tiền; tổng nạp không thay số dư sau giữ chỗ và phí thực. */
export async function listOperatingFunding(userId: string, page: number): Promise<{ items: OperatingFundingView[]; page: number }> {
  const owner = await fundingOwner(userId);
  if (!Number.isSafeInteger(page) || page < 1 || page > 10_000) throw new ApplicationError('Trang không hợp lệ.', 400, 'VALIDATION_ERROR');
  const records = await OperatingFundingModel.find(owner).sort({ createdAt: -1, fundingId: 1 }).skip((page - 1) * FUNDING_PAGE_SIZE)
    .limit(FUNDING_PAGE_SIZE).lean<OperatingFundingRecord[]>().exec();
  return { items: records.map(operatingFundingView), page };
}

/** Khôi phục link bằng GET cùng orderCode; nhãn PAID không thay chứng từ có chữ ký và không phát POST lần hai. */
export async function recoverOperatingPaymentLink(userId: string, fundingId: string): Promise<OperatingFundingView> {
  const record = await readOperatingFundingIntent(userId, fundingId);
  if (record.paymentUrl || record.bankConfirmedAt) return operatingFundingView(record);
  const payment = await getPayosPaymentLinkStatus(record.orderCode, AbortSignal.timeout(PAYMENT_LOOKUP_TIMEOUT_MS));
  if (payment.orderCode !== record.orderCode || payment.amountVnd !== record.amountVnd || !/^[a-fA-F0-9]{32}$/.test(payment.paymentLinkId || '')) {
    throw new ApplicationError('PayOS trả link không khớp khoản nạp đang chờ.', 409, 'PAYOUT_UNVERIFIED');
  }
  const latest = await readOperatingFundingIntent(userId, fundingId);
  if (latest.paymentUrl || latest.bankConfirmedAt) return operatingFundingView(latest);
  if (payment.status === 'PAID') throw new ApplicationError('Cần nhận lại webhook có chữ ký trước khi ghi nhận kinh phí.', 409, 'PAYOUT_UNVERIFIED');
  if (payment.status !== 'PENDING') throw new ApplicationError('Link thanh toán không còn chờ nạp; cần đối soát trên PayOS.', 409, 'INVALID_STATUS_TRANSITION');
  await OperatingFundingModel.updateOne({ fundingId, paymentUrl: null, bankConfirmedAt: null },
    { $set: { paymentUrl: `https://pay.payos.vn/web/${payment.paymentLinkId}` } }).exec();
  return operatingFundingView(await readOperatingFundingIntent(userId, fundingId));
}
