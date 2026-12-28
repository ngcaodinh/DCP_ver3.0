import { id } from 'ethers';
import { z } from 'zod';
import { TreasuryPaymentEvidenceModel, type TreasuryPaymentEvidenceRecord, type TreasuryPaymentFlow } from '../models/treasuryPaymentEvidenceModel';
import { ApplicationError } from '../utils/applicationError';
import { verifyPayosWebhookChecksum } from './payosService';

const dataSchema = z.object({ orderCode: z.number().int().positive().safe(), amount: z.number().int().positive().safe(),
  accountNumber: z.string().min(1).max(64), reference: z.string().trim().min(1).max(200), currency: z.literal('VND'),
  code: z.union([z.string(), z.number()]).optional(), status: z.string().optional() }).passthrough();

/** Kiểm lại chứng từ riêng trước khi cộng vào snapshot; metadata trong database không thay thế HMAC. */
export function verifyStoredTreasuryPaymentEvidence(record: TreasuryPaymentEvidenceRecord, account: string): void {
  const proof = record.proof;
  const parsed = dataSchema.safeParse(proof?.data);
  if (!account || !parsed.success || !proof || !verifyPayosWebhookChecksum(proof.data, proof.signature)) {
    throw new ApplicationError('Chứng từ nhận tiền không còn xác minh được.', 409, 'PAYOUT_UNVERIFIED');
  }
  const bank = parsed.data;
  const code = String(bank.code ?? '').trim();
  const succeeded = code ? code === '00' : ['PAID', 'SUCCESS', 'COMPLETED'].includes(String(bank.status || '').toUpperCase());
  if (!succeeded || bank.accountNumber !== account || record.treasuryAccountHash !== id(account)
    || record.sourceKey !== id(JSON.stringify(['PAYOS', account, bank.reference]))
    || record.orderCode !== String(bank.orderCode) || record.amountVnd !== String(bank.amount)
    || record.evidenceHash !== id(JSON.stringify(Object.entries(proof.data).sort(([left], [right]) => left.localeCompare(right))))) {
    throw new ApplicationError('Sổ nguồn không khớp chứng từ ngân hàng gốc.', 409, 'PAYOUT_UNVERIFIED');
  }
}

/** Chỉ lưu chứng từ nhận tiền thật, ràng buộc nguồn ở server và chống dùng một giao dịch cho nhiều luồng. */
export async function retainTreasuryPaymentEvidence(input: {
  flow: TreasuryPaymentFlow; sourceId: string; orderCode: string; amountVnd: number;
  data: Record<string, unknown>; signature: string;
}): Promise<void> {
  if (!verifyPayosWebhookChecksum(input.data, input.signature)) throw new ApplicationError('Chứng từ nhận tiền không có HMAC hợp lệ.', 403, 'INVALID_SIGNATURE');
  const parsed = dataSchema.safeParse(input.data);
  if (!parsed.success || !input.sourceId || String(parsed.data.orderCode) !== input.orderCode || parsed.data.amount !== input.amountVnd) throw new ApplicationError('Chứng từ không khớp nguồn tiền.', 409, 'PAYOUT_UNVERIFIED');
  const bank = parsed.data;
  const code = String(bank.code ?? '').trim();
  const succeeded = code ? code === '00' : ['PAID', 'SUCCESS', 'COMPLETED'].includes(String(bank.status || '').toUpperCase());
  const configuredAccount = process.env.PAYOS_TREASURY_ACCOUNT_NUMBER?.trim();
  if (!succeeded || (configuredAccount && bank.accountNumber !== configuredAccount)) throw new ApplicationError('Chưa có tiền vào đúng tài khoản chung.', 409, 'PAYOUT_UNVERIFIED');
  const record: TreasuryPaymentEvidenceRecord = {
    sourceKey: id(JSON.stringify(['PAYOS', bank.accountNumber, bank.reference])), flow: input.flow, sourceId: input.sourceId,
    orderCode: input.orderCode, amountVnd: String(bank.amount), treasuryAccountHash: id(bank.accountNumber),
    evidenceHash: id(JSON.stringify(Object.entries(input.data).sort(([left], [right]) => left.localeCompare(right)))),
    receivedAt: new Date(), proof: { data: input.data, signature: input.signature }
  };
  try {
    await TreasuryPaymentEvidenceModel.updateOne({ sourceKey: record.sourceKey }, { $setOnInsert: record }, { upsert: true, runValidators: true }).exec();
  } catch (error) {
    if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 11000) throw error;
    // Đọc lại để retry đồng thời cùng chứng từ thành công; mọi nguồn/đơn khác vẫn bị từ chối.
  }
  const saved = await TreasuryPaymentEvidenceModel.findOne({ sourceKey: record.sourceKey }).lean<TreasuryPaymentEvidenceRecord>().exec();
  if (!saved || saved.flow !== record.flow || saved.sourceId !== record.sourceId || saved.orderCode !== record.orderCode
    || saved.amountVnd !== record.amountVnd || saved.treasuryAccountHash !== record.treasuryAccountHash || saved.evidenceHash !== record.evidenceHash) {
    throw new ApplicationError('Chứng từ đã thuộc nguồn khác hoặc có nội dung khác; cần đối soát.', 409, 'CONFLICT');
  }
}
