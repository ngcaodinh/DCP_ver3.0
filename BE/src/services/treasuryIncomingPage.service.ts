import { id, isAddress, ZeroAddress } from 'ethers';
import mongoose from 'mongoose';
import type { Document, ObjectId } from 'mongodb';
import { z } from 'zod';
import { DaoFundingModel, type DaoFundingRecord } from '../models/daoFundingModel';
import { DaoTreasuryLedgerModel, type DaoTreasuryLedgerRecord } from '../models/daoTreasuryLedgerModel';
import { OperatingFundingModel, type OperatingFundingRecord } from '../models/operatingFundingModel';
import { DepositTransactionModel, type DepositTransaction } from '../models/depositModel';
import { GuestDepositTransactionModel, type GuestDepositTransaction } from '../models/guestDepositModel';
import { GuestPayosDonationModel, type GuestPayosDonation } from '../models/guestPayosDonationModel';
import { TreasuryPaymentEvidenceModel, type TreasuryPaymentEvidenceRecord, type TreasuryPaymentFlow } from '../models/treasuryPaymentEvidenceModel';
import { ApplicationError } from '../utils/applicationError';
import { currentDaoTreasuryRevision } from './daoTreasuryLedger.service';
import { verifyStoredTreasuryPaymentEvidence } from './treasuryPaymentEvidence.service';
import type { TreasuryMintSource } from './treasuryChainSnapshot.service';
import type { TreasuryMongoSnapshotReader } from './treasuryMongoSnapshot.service';

const SOURCE_PAGE_SIZE = 250;
const flowSchema = z.enum(['DAO_FUNDING', 'OPERATING_FUNDING', 'ACCOUNT_DEPOSIT', 'GUEST_DEPOSIT', 'GUEST_DONATION']);
const scopeKeySchema = z.string().regex(/^0x[0-9a-f]{64}$/);
const cursorSchema = z.discriminatedUnion('phase', [
  z.object({ phase: z.literal('PROOFS'), scopeKey: scopeKeySchema,
    after: z.object({ receivedAt: z.string().datetime(), sourceKey: z.string().min(1).max(200) }).strict().nullable() }).strict(),
  z.object({ phase: z.literal('MISSING_PROOFS'), scopeKey: scopeKeySchema, flow: flowSchema,
    afterId: z.string().regex(/^[0-9a-f]{24}$/).nullable() }).strict(),
  z.object({ phase: z.literal('DONE'), scopeKey: scopeKeySchema }).strict()
]);
export type TreasuryIncomingCursor = z.infer<typeof cursorSchema>;
export type TreasuryIncomingIssue = 'SOURCE_READ_DEADLINE' | 'SOURCE_PROOF_INVALID' | 'SOURCE_OWNER_MISMATCH' | 'DAO_LEDGER_MISMATCH' | 'LEGACY_PROOF_MISSING';
export interface TreasuryIncomingScope { chainId: number; vaultAddress: string; cutoff: Date; }
export interface TreasuryIncomingPage {
  nextCursor: TreasuryIncomingCursor; done: boolean; sourceCount: number; ownerCount: number;
  daoCapitalVnd: string | null; mintSources: TreasuryMintSource[]; issues: TreasuryIncomingIssue[];
}
interface MissingProofCheck { collection: string; flow: TreasuryPaymentFlow; field: string; paid: Document; }
interface SourceOwner { flow: TreasuryPaymentFlow; sourceId: string; orderCode: string; amountVnd: number; tokenAmount?: number; walletAddress?: string; transactionHash?: string | null; mintChainId?: number | null; mintTokenAddress?: string | null; }

/** Các nguồn theo thứ tự cố định; đổi thứ tự hoặc điều kiện phải đổi phiên bản scope cursor. */
function missingProofChecks(): MissingProofCheck[] {
  return [
    { collection: DaoFundingModel.collection.name, flow: 'DAO_FUNDING', field: 'fundingId', paid: { bankConfirmedAt: { $ne: null } } },
    { collection: OperatingFundingModel.collection.name, flow: 'OPERATING_FUNDING', field: 'fundingId', paid: { bankConfirmedAt: { $ne: null } } },
    { collection: DepositTransactionModel.collection.name, flow: 'ACCOUNT_DEPOSIT', field: 'id', paid: { $or: [{ paymentConfirmedAt: { $ne: null } }, { onChainTransactionHash: { $ne: null } }, { status: { $in: ['PAYMENT_CONFIRMED', 'MINT_COMPLETED'] } }] } },
    { collection: GuestDepositTransactionModel.collection.name, flow: 'GUEST_DEPOSIT', field: 'id', paid: { $or: [{ payosTransactionId: { $ne: null } }, { mintTxHash: { $ne: null } }, { status: { $in: ['PAYMENT_CONFIRMED', 'MINTING', 'DONATION_EXECUTING', 'DONATION_COMPLETED', 'DONATION_FAILED'] } }] } },
    { collection: GuestPayosDonationModel.collection.name, flow: 'GUEST_DONATION', field: 'id', paid: { $or: [{ payosTransactionId: { $ne: null } }, { mintTxHash: { $ne: null } }, { status: { $in: ['PAYMENT_CONFIRMED', 'MINTING', 'RELAYING', 'COMPLETED'] } }] } }
  ];
}

/** Ràng buộc cursor với phạm vi, cutoff, mốc Mongo và cấu hình xác minh chứng từ hiện hành. */
function pageBinding(scope: TreasuryIncomingScope, reader: TreasuryMongoSnapshotReader) {
  const account = process.env.PAYOS_TREASURY_ACCOUNT_NUMBER?.trim() || '';
  const configuredToken = process.env.CHARITY_TOKEN_CONTRACT_ADDRESS?.trim().toLowerCase() || '';
  if (!account || !Number.isSafeInteger(scope.chainId) || scope.chainId <= 0 || !isAddress(scope.vaultAddress) || scope.vaultAddress === ZeroAddress
    || !(scope.cutoff instanceof Date) || !Number.isFinite(scope.cutoff.getTime()) || scope.cutoff.getTime() > Date.now()) {
    throw new ApplicationError('Phạm vi trang nguồn tiền không hợp lệ.', 503, 'PAYOUT_UNVERIFIED');
  }
  const accountHash = id(account);
  const scopeKey = id(JSON.stringify(['DCP:TREASURY:INCOMING:PAGE:V1', accountHash, configuredToken, scope.chainId,
    scope.vaultAddress.toLowerCase(), scope.cutoff.toISOString(), reader.snapshotKey, id(process.env.PAYOS_CHECKSUM_KEY || '')]));
  return { account, accountHash, configuredToken, scopeKey };
}

/** Xác minh một trang proof và chủ tiền; giữ nguyên quy tắc HMAC/DAO/DCT, chỉ trả số thuộc trang này. */
async function validateProofPage(sources: TreasuryPaymentEvidenceRecord[], scope: TreasuryIncomingScope, reader: TreasuryMongoSnapshotReader,
  account: string, configuredToken: string): Promise<Pick<TreasuryIncomingPage, 'daoCapitalVnd' | 'mintSources' | 'issues'>> {
  const issues = new Set<TreasuryIncomingIssue>();
  const accountHash = id(account);
  let capital = 0n;
  const mintSources: TreasuryMintSource[] = [];
  if (!sources.length) return { daoCapitalVnd: '0', mintSources, issues: [] };
  const orders = sources.map(record => record.orderCode);
  // Cùng session vẫn đọc tuần tự. Thêm một dòng để phát hiện nguồn vượt số order thay vì cắt im lặng.
  const relatedLimit = SOURCE_PAGE_SIZE + 1;
  const dao = await reader.find<DaoFundingRecord>(DaoFundingModel.collection.name, { orderCode: { $in: orders } }, { limit: relatedLimit, projection: { bankEvidence: 0 } });
  const operating = await reader.find<OperatingFundingRecord>(OperatingFundingModel.collection.name, { orderCode: { $in: orders } }, { limit: relatedLimit });
  const deposits = await reader.find<DepositTransaction>(DepositTransactionModel.collection.name, { orderCode: { $in: orders } }, { limit: relatedLimit,
    projection: { id: 1, orderCode: 1, amountVnd: 1, tokenAmount: 1, walletAddress: 1, onChainTransactionHash: 1, mintChainId: 1, mintTokenAddress: 1 } });
  const guests = await reader.find<GuestDepositTransaction>(GuestDepositTransactionModel.collection.name, { orderCode: { $in: orders } }, { limit: relatedLimit,
    projection: { id: 1, orderCode: 1, amount: 1, amountVnd: 1, walletAddress: 1, mintTxHash: 1 } });
  const donations = await reader.find<GuestPayosDonation>(GuestPayosDonationModel.collection.name, { orderCode: { $in: orders } }, { limit: relatedLimit,
    projection: { id: 1, orderCode: 1, amount: 1, walletAddress: 1, mintTxHash: 1 } });
  const ledgers = await reader.find<DaoTreasuryLedgerRecord>(DaoTreasuryLedgerModel.collection.name,
    { fundingId: { $in: sources.filter(record => record.flow === 'DAO_FUNDING').map(record => record.sourceId) } }, { limit: relatedLimit });
  if ([dao, operating, deposits, guests, donations, ledgers].some(rows => rows.length > orders.length)) {
    throw new ApplicationError('Nguồn đối soát có chủ hoặc sổ trùng.', 409, 'PAYOUT_UNVERIFIED');
  }
  const owners: SourceOwner[] = [
    ...dao.map(row => ({ flow: 'DAO_FUNDING' as const, sourceId: row.fundingId, orderCode: row.orderCode, amountVnd: row.amountVnd })),
    ...operating.map(row => ({ flow: 'OPERATING_FUNDING' as const, sourceId: row.fundingId, orderCode: row.orderCode, amountVnd: row.amountVnd })),
    ...deposits.map(row => ({ flow: 'ACCOUNT_DEPOSIT' as const, sourceId: row.id, orderCode: row.orderCode, amountVnd: row.amountVnd, tokenAmount: row.tokenAmount, walletAddress: row.walletAddress, transactionHash: row.onChainTransactionHash, mintChainId: row.mintChainId, mintTokenAddress: row.mintTokenAddress })),
    ...guests.map(row => ({ flow: 'GUEST_DEPOSIT' as const, sourceId: row.id, orderCode: row.orderCode, amountVnd: row.amountVnd, tokenAmount: row.amount, walletAddress: row.walletAddress, transactionHash: row.mintTxHash })),
    ...donations.map(row => ({ flow: 'GUEST_DONATION' as const, sourceId: row.id, orderCode: row.orderCode, amountVnd: row.amount, tokenAmount: row.amount, walletAddress: row.walletAddress, transactionHash: row.mintTxHash }))
  ];
  const ownersByOrder = new Map<string, SourceOwner[]>();
  for (const owner of owners) ownersByOrder.set(owner.orderCode, [...(ownersByOrder.get(owner.orderCode) || []), owner]);
  const daoById = new Map(dao.map(row => [row.fundingId, row]));
  const operatingById = new Map(operating.map(row => [row.fundingId, row]));
  const ledgerById = new Map(ledgers.map(row => [row.fundingId, row]));
  for (const source of sources) {
    try { verifyStoredTreasuryPaymentEvidence(source, account); }
    catch { issues.add('SOURCE_PROOF_INVALID'); continue; }
    const candidates = ownersByOrder.get(source.orderCode) || [];
    const owner = candidates[0];
    if (candidates.length !== 1 || !owner || owner.flow !== source.flow || owner.sourceId !== source.sourceId
      || !Number.isSafeInteger(owner.amountVnd) || String(owner.amountVnd) !== source.amountVnd
      || (!['DAO_FUNDING', 'OPERATING_FUNDING'].includes(source.flow) && owner.tokenAmount !== owner.amountVnd)) {
      issues.add('SOURCE_OWNER_MISMATCH'); continue;
    }
    if (source.flow === 'OPERATING_FUNDING') {
      const funding = operatingById.get(source.sourceId);
      if (!funding?.bankConfirmedAt || funding.bankTransactionKey !== source.sourceKey || funding.bankEvidenceHash !== source.evidenceHash
        || funding.treasuryAccountHash !== accountHash || !funding.createdBy
        || (funding.ownerKind !== 'ORGANIZATION' && funding.ownerKind !== 'SYSTEM')
        || funding.ownerId !== (funding.ownerKind === 'SYSTEM' ? 'SYSTEM' : funding.createdBy)) {
        issues.add('SOURCE_OWNER_MISMATCH');
      }
      // Nguồn kinh phí không mint và không cộng vốn DAO. Sổ phí/giữ chỗ riêng mới xác định tiền vận hành còn lại.
      continue;
    }
    if (source.flow !== 'DAO_FUNDING') {
      if ((owner.mintChainId != null || owner.mintTokenAddress != null)
        && (owner.mintChainId !== scope.chainId || !configuredToken || owner.mintTokenAddress?.toLowerCase() !== configuredToken)) {
        issues.add('SOURCE_OWNER_MISMATCH'); continue;
      }
      mintSources.push({ sourceKey: source.sourceKey, flow: source.flow, orderCode: source.orderCode, amountVnd: source.amountVnd,
        walletAddress: owner.walletAddress || '', transactionHash: owner.transactionHash || null });
      continue;
    }
    const funding = daoById.get(source.sourceId);
    const ledger = ledgerById.get(source.sourceId);
    try {
      if (!funding || !ledger || !funding.bankConfirmedAt || funding.bankTransactionKey !== source.sourceKey || funding.bankEvidenceHash !== source.evidenceHash
        || funding.chainId !== scope.chainId || funding.vaultAddress.toLowerCase() !== scope.vaultAddress.toLowerCase()
        || funding.treasuryAccountHash !== accountHash || ledger.sourceKey !== source.sourceKey || ledger.treasuryAccountHash !== accountHash
        || ledger.chainId !== scope.chainId || ledger.vaultAddress.toLowerCase() !== scope.vaultAddress.toLowerCase()) throw new Error('Nguồn DAO không khớp.');
      const revision = currentDaoTreasuryRevision(ledger);
      if (revision.amountVnd !== source.amountVnd || revision.evidenceHash !== source.evidenceHash) throw new Error('Sổ DAO lệch chứng từ.');
      capital += BigInt(revision.amountVnd);
    } catch { issues.add('DAO_LEDGER_MISMATCH'); }
  }
  return { daoCapitalVnd: issues.size ? null : capital.toString(), mintSources, issues: [...issues].sort() };
}

/** Quét cả hồ sơ chưa trả tiền để cursor vẫn tiến theo index _id; chỉ kiểm proof cho hồ sơ đã nhận trước cutoff. */
async function readMissingProofPage(scope: TreasuryIncomingScope, reader: TreasuryMongoSnapshotReader,
  cursor: Extract<TreasuryIncomingCursor, { phase: 'MISSING_PROOFS' }>, accountHash: string): Promise<TreasuryIncomingPage> {
  const checks = missingProofChecks();
  const index = checks.findIndex(check => check.flow === cursor.flow);
  const check = checks[index];
  const [result] = await reader.aggregate<{ progress: Array<{ _id: unknown }>; missing: Array<{ _id: unknown }> }>(check.collection, [
    { $match: cursor.afterId ? { _id: { $gt: new mongoose.mongo.ObjectId(cursor.afterId) } } : {} },
    { $sort: { _id: 1 } }, { $limit: SOURCE_PAGE_SIZE },
    // Chỉ mang trường dùng kiểm điều kiện trả tiền qua facet, không giữ metadata/PII/chứng từ lớn của chủ nguồn.
    { $project: { _id: 1, orderCode: 1, fundingId: 1, id: 1, createdAt: 1, bankConfirmedAt: 1,
      paymentConfirmedAt: 1, onChainTransactionHash: 1, payosTransactionId: 1, mintTxHash: 1, status: 1 } },
    { $facet: {
      progress: [{ $project: { _id: 1 } }],
      missing: [
        { $match: { createdAt: { $lte: scope.cutoff }, ...check.paid } },
        { $lookup: { from: TreasuryPaymentEvidenceModel.collection.name, localField: 'orderCode', foreignField: 'orderCode',
          let: { sourceId: '$' + check.field }, pipeline: [{ $match: { flow: check.flow, treasuryAccountHash: accountHash,
            receivedAt: { $lte: scope.cutoff }, $expr: { $eq: ['$sourceId', '$$sourceId'] } } }, { $project: { _id: 1 } }], as: 'proof' } },
        { $match: { 'proof.0': { $exists: false } } }, { $limit: 1 }, { $project: { _id: 1 } }
      ]
    } }
  ], 1);
  if (!result || !Array.isArray(result.progress) || !Array.isArray(result.missing)
    || result.progress.some(row => !(row._id instanceof mongoose.mongo.ObjectId))) {
    throw new ApplicationError('Khóa hồ sơ nguồn không hợp lệ để tiếp tục quét.', 409, 'PAYOUT_UNVERIFIED');
  }
  const last = result.progress[result.progress.length - 1];
  const nextCursor: TreasuryIncomingCursor = result.progress.length === SOURCE_PAGE_SIZE
    ? { ...cursor, afterId: (last._id as ObjectId).toHexString() }
    : index + 1 < checks.length ? { phase: 'MISSING_PROOFS', scopeKey: cursor.scopeKey, flow: checks[index + 1].flow, afterId: null }
      : { phase: 'DONE', scopeKey: cursor.scopeKey };
  const issues: TreasuryIncomingIssue[] = result.missing.length ? ['LEGACY_PROOF_MISSING'] : [];
  return { nextCursor, done: nextCursor.phase === 'DONE', sourceCount: 0, ownerCount: result.progress.length,
    daoCapitalVnd: issues.length ? null : '0', mintSources: [], issues };
}

/** Đọc đúng một trang có thể retry; caller phải commit trang/cursor một lần và gom mọi issue trước kết luận toàn nguồn. */
export async function readTreasuryIncomingPage(scope: TreasuryIncomingScope, reader: TreasuryMongoSnapshotReader,
  savedCursor?: TreasuryIncomingCursor): Promise<TreasuryIncomingPage> {
  const binding = pageBinding(scope, reader);
  const parsed = cursorSchema.safeParse(savedCursor === undefined ? { phase: 'PROOFS', scopeKey: binding.scopeKey, after: null } : savedCursor);
  if (!parsed.success || parsed.data.scopeKey !== binding.scopeKey
    || (parsed.data.phase === 'PROOFS' && parsed.data.after && new Date(parsed.data.after.receivedAt).getTime() > scope.cutoff.getTime())) {
    throw new ApplicationError('Cursor nguồn tiền sai hoặc thuộc mốc/phạm vi khác.', 409, 'PAYOUT_UNVERIFIED');
  }
  const cursor = parsed.data;
  let result: TreasuryIncomingPage;
  if (cursor.phase === 'DONE') return { nextCursor: cursor, done: true, sourceCount: 0, ownerCount: 0, daoCapitalVnd: '0', mintSources: [], issues: [] };
  if (cursor.phase === 'MISSING_PROOFS') result = await readMissingProofPage(scope, reader, cursor, binding.accountHash);
  else {
    const after = cursor.after ? { receivedAt: new Date(cursor.after.receivedAt), sourceKey: cursor.after.sourceKey } : null;
    const sources = await reader.find<TreasuryPaymentEvidenceRecord>(TreasuryPaymentEvidenceModel.collection.name,
      { treasuryAccountHash: binding.accountHash, receivedAt: { $lte: scope.cutoff },
        ...(after ? { $or: [{ receivedAt: { $gt: after.receivedAt, $lte: scope.cutoff } }, { receivedAt: after.receivedAt, sourceKey: { $gt: after.sourceKey } }] } : {}) },
      { sort: { receivedAt: 1, sourceKey: 1 }, limit: SOURCE_PAGE_SIZE });
    const validated = await validateProofPage(sources, scope, reader, binding.account, binding.configuredToken);
    const last = sources[sources.length - 1];
    const nextCursor: TreasuryIncomingCursor = sources.length === SOURCE_PAGE_SIZE
      ? { phase: 'PROOFS', scopeKey: binding.scopeKey, after: { receivedAt: last.receivedAt.toISOString(), sourceKey: last.sourceKey } }
      : { phase: 'MISSING_PROOFS', scopeKey: binding.scopeKey, flow: 'DAO_FUNDING', afterId: null };
    result = { ...validated, nextCursor, done: false, sourceCount: sources.length, ownerCount: 0 };
  }
  if (pageBinding(scope, reader).scopeKey !== binding.scopeKey) throw new ApplicationError('Cấu hình nguồn đổi trong lúc đọc trang.', 409, 'CONFLICT');
  return result;
}
