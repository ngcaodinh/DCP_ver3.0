import { randomInt } from 'node:crypto';
import { Interface, id } from 'ethers';
import { z } from 'zod';
import { findUserById } from '../models/authModel';
import { DaoFundingModel, findDaoFundingByOrderCode, type DaoFundingRecord } from '../models/daoFundingModel';
import { findDepositTransactionByOrderCode } from '../models/depositModel';
import { findGuestDepositByOrderCodeRepo } from '../repositories/guestDepositRepository';
import { findGuestPayosDonationByOrderCode } from '../repositories/guestPayosDonationRepository';
import { ApplicationError } from '../utils/applicationError';
import { createPayosPaymentLink, getPayosPaymentLinkStatus, verifyPayosWebhookChecksum } from './payosService';
import { EMERGENCY_VAULT_ABI, encodeEmergencyTransaction, ensureEmergencyOperatorRole, getEmergencyChainContext, getEmergencyReceipt, type EmergencyTransactionPayload } from './emergencyChain.service';
import { getEmergencyGovernanceWallet } from './emergencyWorkflow.service';
import { recordDaoTreasuryFunding } from './daoTreasuryLedger.service';
import { retainTreasuryPaymentEvidence } from './treasuryPaymentEvidence.service';

const fundingIdSchema = z.string().uuid();
const DAO_ORDER_CODE_BASE = 8_000_000_000_000_000n;
const DAO_ORDER_CODE_RANDOM_RANGE = 281_474_976_710_655;
const DAO_MINIMUM_FUNDING_VND = 10_000;
const DAO_PAYMENT_LOOKUP_TIMEOUT_MS = 30_000;
export type DaoFundingView = Pick<DaoFundingRecord, 'fundingId' | 'amountVnd' | 'createdAt' | 'paymentUrl' | 'bankConfirmedAt' | 'transactionHash' | 'fundingMemo'> & {
  deployment: { chainId: number; vaultAddress: string };
};
const bankDataSchema = z.object({
  orderCode: z.number().int().positive().safe(), amount: z.number().int().positive().safe(),
  accountNumber: z.string().min(1).max(64), reference: z.string().trim().min(1).max(200),
  paymentLinkId: z.string().min(1).max(200), currency: z.literal('VND'), code: z.literal('00')
}).passthrough();

/** Quyền nạp dự trữ cần tài khoản vận hành và ví DAO_FUNDER thực, không suy ra từ vai trò web. */
async function fundingOperator(userId: string) {
  const user = await findUserById(userId);
  if (!user || user.role !== 'admin' || user.accountStatus !== 'ACTIVE' || user.isSybil) throw new ApplicationError('Không có quyền nạp dự trữ DAO.', 403, 'FORBIDDEN');
  const context = await getEmergencyChainContext();
  await ensureEmergencyOperatorRole(context, getEmergencyGovernanceWallet(user), 'DAO_FUNDER_ROLE');
  return { user, context };
}

/** Chỉ nhận tiền về tài khoản chung đã cấu hình; không gửi số tài khoản này ra DTO hoặc log. */
function treasuryAccount(): string {
  const account = process.env.PAYOS_TREASURY_ACCOUNT_NUMBER?.trim();
  if (!account) throw new ApplicationError('Chưa cấu hình tài khoản ngân hàng dự trữ.', 503, 'SIGNING_UNAVAILABLE');
  return account;
}

/** Không cho một orderCode đã thuộc nạp DCT hoặc dự án trở thành nguồn tiền DAO. */
async function assertDedicatedDaoOrder(orderCode: string): Promise<void> {
  const otherOwners = await Promise.all([findDepositTransactionByOrderCode(orderCode), findGuestDepositByOrderCodeRepo(orderCode), findGuestPayosDonationByOrderCode(orderCode)]);
  if (otherOwners.some(Boolean)) throw new ApplicationError('Mã thanh toán đã thuộc nguồn tiền khác.', 409, 'CONFLICT');
}

/** DTO vận hành chỉ gồm trạng thái, số tiền, link thanh toán và binding Vault; không lộ chứng từ ngân hàng. */
export function daoFundingView(record: DaoFundingRecord): DaoFundingView {
  return { fundingId: record.fundingId, amountVnd: record.amountVnd, createdAt: record.createdAt,
    paymentUrl: record.paymentUrl, bankConfirmedAt: record.bankConfirmedAt, transactionHash: record.transactionHash,
    fundingMemo: record.fundingMemo, deployment: { chainId: record.chainId, vaultAddress: record.vaultAddress } };
}

/** Giữ ý định trước gọi PayOS; gửi lại cùng UUID không tạo link hoặc khoản nạp thứ hai kể cả timeout. */
export async function createDaoFunding(userId: string, fundingId: string, amountVnd: number): Promise<DaoFundingView> {
  const { context } = await fundingOperator(userId);
  const treasuryAccountHash = id(treasuryAccount());
  if (!fundingIdSchema.safeParse(fundingId).success || !Number.isSafeInteger(amountVnd) || amountVnd < DAO_MINIMUM_FUNDING_VND) throw new ApplicationError('Khoản nạp phải từ 10.000 VNĐ, mã yêu cầu phải hợp lệ.', 400, 'VALIDATION_ERROR');
  const redirect = new URL('/emergency-disbursement', process.env.FRONTEND_URL || 'http://localhost:3000');
  if (!['http:', 'https:'].includes(redirect.protocol) || redirect.username || redirect.password) throw new ApplicationError('Cấu hình đường trở về không hợp lệ.', 503, 'SIGNING_UNAVAILABLE');
  // Khoảng orderCode riêng, vẫn nằm trong giới hạn số nguyên an toàn của PayOS.
  const orderCode = String(DAO_ORDER_CODE_BASE + BigInt(randomInt(DAO_ORDER_CODE_RANDOM_RANGE)));
  await assertDedicatedDaoOrder(orderCode);
  const record: DaoFundingRecord = { fundingId, orderCode, amountVnd, createdBy: userId, chainId: context.chainId, treasuryAccountHash,
    vaultAddress: context.vaultAddress, fundingMemo: id(JSON.stringify(['DCP:DAO:FUNDING:V1', context.chainId, context.vaultAddress.toLowerCase(), fundingId])),
    createdAt: new Date(), paymentUrl: null, bankTransactionKey: null, bankEvidenceHash: null, bankConfirmedAt: null, transactionHash: null };
  const result = await DaoFundingModel.updateOne({ fundingId }, { $setOnInsert: record }, { upsert: true, runValidators: true }).exec();
  if (!result.upsertedCount) {
    const existing = await DaoFundingModel.findOne({ fundingId }).lean<DaoFundingRecord>().exec();
    if (!existing || existing.createdBy !== userId || existing.amountVnd !== amountVnd || existing.chainId !== context.chainId || existing.vaultAddress !== context.vaultAddress || existing.treasuryAccountHash !== treasuryAccountHash) throw new ApplicationError('Mã yêu cầu nạp đã có nội dung khác.', 409, 'CONFLICT');
    return daoFundingView(existing);
  }
  const link = await createPayosPaymentLink({ orderCode, amountVnd, description: 'NAPDAO', returnUrl: redirect.toString(), cancelUrl: redirect.toString() });
  const checkout = new URL(link.paymentUrl);
  if (link.orderCode !== orderCode || checkout.protocol !== 'https:' || checkout.hostname !== 'pay.payos.vn' || checkout.username || checkout.password) throw new ApplicationError('Link thanh toán không khớp khoản nạp.', 409, 'PAYOUT_UNVERIFIED');
  await DaoFundingModel.updateOne({ fundingId, paymentUrl: null }, { $set: { paymentUrl: link.paymentUrl } }).exec();
  return daoFundingView({ ...record, paymentUrl: link.paymentUrl });
}

/** Xác minh chữ ký trên data gốc rồi ghi tiền thực bằng CAS; callback không mint DCT hoặc tự cấp hạn mức. */
export async function confirmDaoBankDeposit(payload: unknown): Promise<void> {
  const envelope = z.object({ data: z.record(z.unknown()), signature: z.string().regex(/^[a-fA-F0-9]{64}$/) }).safeParse(payload);
  if (!envelope.success || !verifyPayosWebhookChecksum(envelope.data.data, envelope.data.signature)) throw new ApplicationError('Chứng từ PayOS không hợp lệ.', 403, 'INVALID_SIGNATURE');
  const data = bankDataSchema.safeParse(envelope.data.data);
  if (!data.success || data.data.accountNumber !== treasuryAccount()) throw new ApplicationError('Tiền nhận không khớp tài khoản hoặc trạng thái thanh toán.', 409, 'PAYOUT_UNVERIFIED');
  const bank = data.data;
  const orderCode = String(bank.orderCode);
  const record = await findDaoFundingByOrderCode(orderCode);
  if (!record || record.amountVnd !== bank.amount || record.treasuryAccountHash !== id(bank.accountNumber)) throw new ApplicationError('Chứng từ không khớp khoản nạp DAO.', 409, 'PAYOUT_UNVERIFIED');
  await assertDedicatedDaoOrder(orderCode);
  const bankTransactionKey = id(JSON.stringify(['PAYOS', bank.accountNumber, bank.reference]));
  await retainTreasuryPaymentEvidence({ flow: 'DAO_FUNDING', sourceId: record.fundingId, orderCode, amountVnd: record.amountVnd,
    data: envelope.data.data, signature: envelope.data.signature });
  const bankEvidenceHash = id(JSON.stringify(Object.entries(envelope.data.data).sort(([left], [right]) => left.localeCompare(right))));
  const result = await DaoFundingModel.updateOne({ fundingId: record.fundingId, bankConfirmedAt: null },
    { $set: { bankTransactionKey, bankEvidenceHash, bankEvidence: envelope.data, bankConfirmedAt: new Date() } }, { runValidators: true }).exec().catch((error: unknown) => {
      if (error && typeof error === 'object' && 'code' in error && error.code === 11000) throw new ApplicationError('Chứng từ ngân hàng đã được ghi cho khoản nạp khác.', 409, 'CONFLICT');
      throw error;
    });
  if (!result.modifiedCount) {
    const existing = await findDaoFundingByOrderCode(orderCode);
    if (existing?.bankTransactionKey !== bankTransactionKey || existing.bankEvidenceHash !== bankEvidenceHash) throw new ApplicationError('Khoản nạp đã có chứng từ khác; cần đối soát.', 409, 'CONFLICT');
  }
  // Chứng từ được lưu trước; lỗi ghi sổ có thể retry callback cùng nguồn mà không cộng hai lần.
  await recordDaoTreasuryFunding(record.fundingId);
}

/** Đọc danh sách phân trang theo quyền ví hiện tại; hồ sơ ngân hàng không được public. */
export async function listDaoFunding(userId: string, page: number): Promise<{ items: DaoFundingView[]; page: number }> {
  await fundingOperator(userId);
  if (!Number.isSafeInteger(page) || page < 1 || page > 10_000) throw new ApplicationError('Trang không hợp lệ.', 400, 'VALIDATION_ERROR');
  const records = await DaoFundingModel.find({}).sort({ createdAt: -1, fundingId: 1 }).skip((page - 1) * 25).limit(25).lean<DaoFundingRecord[]>().exec();
  return { items: records.map(daoFundingView), page };
}

/** Đọc ý định đúng deployment/tài khoản chung trước các bước đối soát hoặc cấp hạn mức. */
async function readDaoFundingIntent(userId: string, fundingId: string) {
  const { context } = await fundingOperator(userId);
  if (!fundingIdSchema.safeParse(fundingId).success) throw new ApplicationError('Mã khoản nạp không hợp lệ.', 400, 'VALIDATION_ERROR');
  const record = await DaoFundingModel.findOne({ fundingId }).lean<DaoFundingRecord>().exec();
  if (!record) throw new ApplicationError('Không tìm thấy khoản nạp DAO.', 404, 'NOT_FOUND');
  if (record.chainId !== context.chainId || record.vaultAddress.toLowerCase() !== context.vaultAddress.toLowerCase() || record.treasuryAccountHash !== id(treasuryAccount())) throw new ApplicationError('Khoản nạp không thuộc Vault hoặc tài khoản ngân hàng đang cấu hình.', 409, 'PAYOUT_UNVERIFIED');
  await assertDedicatedDaoOrder(record.orderCode);
  return { record, context };
}

/** Chỉ cấp hạn mức sau chứng từ ngân hàng; trạng thái PAID của link chưa thay thế bản ký giao dịch nguồn. */
async function verifiedFunding(userId: string, fundingId: string) {
  const state = await readDaoFundingIntent(userId, fundingId);
  if (!state.record.bankConfirmedAt || !state.record.bankTransactionKey || !state.record.bankEvidenceHash) throw new ApplicationError('Chưa xác nhận tiền ngân hàng cho Vault này.', 409, 'PAYOUT_UNVERIFIED');
  // Cấp hạn mức cũng phải kiểm bản ký gốc và sổ nguồn, không chỉ tin ba cờ từng được ghi trong database.
  await recordDaoTreasuryFunding(fundingId);
  return state;
}

/** Khôi phục checkout bị mất phản hồi bằng GET cùng orderCode, không tạo lại link hoặc tự xác nhận tiền. */
export async function recoverDaoPaymentLink(userId: string, fundingId: string): Promise<DaoFundingView> {
  const { record } = await readDaoFundingIntent(userId, fundingId);
  if (record.paymentUrl || record.bankConfirmedAt) return daoFundingView(record);
  const payment = await getPayosPaymentLinkStatus(record.orderCode, AbortSignal.timeout(DAO_PAYMENT_LOOKUP_TIMEOUT_MS));
  if (payment.orderCode !== record.orderCode || payment.amountVnd !== record.amountVnd || !payment.paymentLinkId || !/^[a-fA-F0-9]{32}$/.test(payment.paymentLinkId)) throw new ApplicationError('PayOS trả link không khớp khoản nạp đang chờ.', 409, 'PAYOUT_UNVERIFIED');
  // Đọc lại quyền và cấu hình sau RPC; callback có thể đã xác nhận tiền trong thời gian chờ GET.
  const latest = (await readDaoFundingIntent(userId, fundingId)).record;
  if (latest.paymentUrl || latest.bankConfirmedAt) return daoFundingView(latest);
  if (payment.status === 'PAID') throw new ApplicationError('PayOS báo đã thanh toán; cần nhận lại webhook có chữ ký trước cấp hạn mức.', 409, 'PAYOUT_UNVERIFIED');
  if (payment.status !== 'PENDING') throw new ApplicationError('Link thanh toán không còn chờ nạp; cần đối soát trên PayOS.', 409, 'INVALID_STATUS_TRANSITION');
  const paymentUrl = `https://pay.payos.vn/web/${payment.paymentLinkId}`;
  await DaoFundingModel.updateOne({ fundingId, paymentUrl: null, bankConfirmedAt: null }, { $set: { paymentUrl } }).exec();
  const saved = await DaoFundingModel.findOne({ fundingId }).lean<DaoFundingRecord>().exec();
  if (!saved) throw new ApplicationError('Không tìm thấy khoản nạp DAO.', 404, 'NOT_FOUND');
  return daoFundingView(saved);
}

/** Cấp calldata với memo duy nhất sau bằng chứng tiền thực; contract hiện hành chống nạp cùng memo hai lần. */
export async function prepareDaoFunding(userId: string, fundingId: string): Promise<EmergencyTransactionPayload> {
  const { record, context } = await verifiedFunding(userId, fundingId);
  if (record.transactionHash || await context.vault.processedFundingMemo(record.fundingMemo)) throw new ApplicationError('Khoản nạp đã lên chuỗi; hãy xác nhận giao dịch.', 409, 'CONFLICT');
  return encodeEmergencyTransaction(context, 'fundVault', [record.amountVnd, record.fundingMemo]);
}

/** Chốt hạn mức từ receipt Vault đúng memo/amount; retry cùng hash không ghi tăng tiền DAO lần nữa. */
export async function confirmDaoFunding(userId: string, fundingId: string, transactionHash: string): Promise<void> {
  const { record, context } = await verifiedFunding(userId, fundingId);
  const receipt = await getEmergencyReceipt(context, transactionHash);
  const abi = new Interface(EMERGENCY_VAULT_ABI);
  const matched = receipt.logs.some(log => {
    if (log.address.toLowerCase() !== context.vaultAddress.toLowerCase()) return false;
    try { const event = abi.parseLog(log); return event?.name === 'VaultFunded' && event.args.memo === record.fundingMemo && BigInt(event.args.amount) === BigInt(record.amountVnd); }
    catch { return false; }
  });
  if (!matched || !await context.vault.processedFundingMemo(record.fundingMemo)) throw new ApplicationError('Giao dịch không chứng minh khoản nạp này.', 409, 'PAYOUT_UNVERIFIED');
  const result = await DaoFundingModel.updateOne({ fundingId, $or: [{ transactionHash: null }, { transactionHash }] }, { $set: { transactionHash } }).exec();
  if (!result.matchedCount) throw new ApplicationError('Khoản nạp đã gắn giao dịch khác.', 409, 'CONFLICT');
}
