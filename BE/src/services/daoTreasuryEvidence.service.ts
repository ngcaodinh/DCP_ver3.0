import { id } from 'ethers';
import { z } from 'zod';
import { DaoFundingModel, type DaoFundingRecord } from '../models/daoFundingModel';
import { findDepositTransactionByOrderCode } from '../models/depositModel';
import { findGuestDepositByOrderCodeRepo } from '../repositories/guestDepositRepository';
import { findGuestPayosDonationByOrderCode } from '../repositories/guestPayosDonationRepository';
import { ApplicationError } from '../utils/applicationError';
import { verifyPayosWebhookChecksum } from './payosService';

export interface DaoTreasuryEvidence {
  fundingId: string; sourceKey: string; chainId: number; vaultAddress: string;
  treasuryAccountHash: string; amountVnd: string; evidenceHash: string;
}
const bankSchema = z.object({ orderCode: z.number().int().positive().safe(), amount: z.number().int().positive().safe(),
  accountNumber: z.string().min(1), reference: z.string().trim().min(1), currency: z.literal('VND'), code: z.literal('00') });

/** Kiểm lại bản HMAC gốc, tài khoản và chủ nguồn; không dùng cờ PAID hoặc số nhập tay làm chứng cứ. */
export async function readDaoTreasuryEvidence(fundingId: string): Promise<DaoTreasuryEvidence> {
  const record = await DaoFundingModel.findOne({ fundingId }).select('+bankEvidence').lean<DaoFundingRecord>().exec();
  const proof = record?.bankEvidence;
  const account = process.env.PAYOS_TREASURY_ACCOUNT_NUMBER?.trim();
  if (!record?.bankConfirmedAt || !proof || !account || !verifyPayosWebhookChecksum(proof.data, proof.signature)) {
    throw new ApplicationError('Chưa có chứng từ gốc hợp lệ cho khoản nạp DAO.', 409, 'PAYOUT_UNVERIFIED');
  }
  const bank = bankSchema.safeParse(proof.data);
  const evidenceHash = id(JSON.stringify(Object.entries(proof.data).sort(([left], [right]) => left.localeCompare(right))));
  if (!bank.success || bank.data.accountNumber !== account || record.treasuryAccountHash !== id(account)
    || String(bank.data.orderCode) !== record.orderCode || bank.data.amount !== record.amountVnd || record.bankEvidenceHash !== evidenceHash) {
    throw new ApplicationError('Chứng từ gốc không khớp khoản nạp hoặc tài khoản dự trữ.', 409, 'PAYOUT_UNVERIFIED');
  }
  const sourceKey = id(JSON.stringify(['PAYOS', account, bank.data.reference]));
  if (sourceKey !== record.bankTransactionKey) throw new ApplicationError('Mã nguồn ngân hàng không khớp.', 409, 'PAYOUT_UNVERIFIED');
  const owners = await Promise.all([findDepositTransactionByOrderCode(record.orderCode), findGuestDepositByOrderCodeRepo(record.orderCode), findGuestPayosDonationByOrderCode(record.orderCode)]);
  if (owners.some(Boolean)) throw new ApplicationError('Nguồn tiền đã thuộc luồng DCT hoặc dự án.', 409, 'CONFLICT');
  return { fundingId, sourceKey, chainId: record.chainId, vaultAddress: record.vaultAddress,
    treasuryAccountHash: record.treasuryAccountHash, amountVnd: String(bank.data.amount), evidenceHash };
}
