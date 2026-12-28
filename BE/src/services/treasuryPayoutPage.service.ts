import { Contract, getAddress, id, isAddress, ZeroAddress } from 'ethers';
import mongoose from 'mongoose';
import type { Document } from 'mongodb';
import { z } from 'zod';
import { getPayosBankCode } from '../config/payosBankCodes';
import { DisbursementMongoModel, type DisbursementRecord } from '../models/disbursementModel';
import { EmergencyDisbursementMongoModel, type EmergencyDisbursementRecord } from '../models/emergencyDisbursementModel';
import { EMERGENCY_VENDOR_COLLECTION, type EmergencyVendorRecord } from '../models/emergencyVendorModel';
import { EMERGENCY_EXECUTION_COLLECTION, type EmergencyExecutionRecord } from '../models/emergencyExecutionModel';
import { ApplicationError } from '../utils/applicationError';
import { emergencyVendorCommitment } from '../utils/emergencyEvidenceCommitment';
import { DISBURSEMENT_EXECUTOR_ABI } from './disbursementExecutorChain.service';
import { getEmergencyChainContext, type EmergencyChainRequest } from './emergencyChain.service';
import { getPayosTransferStatusByReferenceId, inspectPayosEmergencyTransfer } from './payosService';
import type { TreasuryChainAnchor } from './treasuryChainSnapshot.service';
import type { TreasuryMongoSnapshotReader } from './treasuryMongoSnapshot.service';

const PAYOUT_PAGE_SIZE = 25;
const address = z.string().refine(value => isAddress(value) && value !== ZeroAddress);
const anchorSchema = z.object({ chainId: z.number().int().positive().safe(), vaultAddress: address, tokenAddress: address,
  executorAddress: address, blockNumber: z.number().int().nonnegative().safe(), blockHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/) });
const cursorSchema = z.object({ phase: z.enum(['NORMAL', 'CERF', 'DONE']), scopeKey: z.string().regex(/^0x[0-9a-f]{64}$/),
  afterId: z.string().regex(/^[0-9a-f]{24}$/).nullable() }).strict();
export type TreasuryPayoutCursor = z.infer<typeof cursorSchema>;
export type PayoutIssue = 'PAYOUT_READ_DEADLINE' | 'PAYOUT_SOURCE_UNVERIFIED' | 'PAYOUT_STATUS_UNCERTAIN' | 'PAYOUT_DUPLICATE_SOURCE';
export interface TreasuryPayoutTransfer { sourceKey: string; providerKey: string; unfinalizedAmountVnd: string; }
export interface TreasuryPayoutPage {
  nextCursor: TreasuryPayoutCursor; done: boolean; scannedCount: number; sourceCount: number;
  startedAt: Date; observedAt: Date; treasuryAccountHash: string; unfinalizedPayoutsVnd: string | null;
  transfers: TreasuryPayoutTransfer[]; issues: PayoutIssue[];
}

/** Cursor nội bộ gắn mốc Mongo/chain và cấu hình provider; không chứa tài khoản hoặc API key. */
function pageBinding(chain: TreasuryChainAnchor, reader: TreasuryMongoSnapshotReader) {
  const parsed = anchorSchema.safeParse(chain);
  const account = process.env.PAYOS_TREASURY_ACCOUNT_NUMBER?.trim() || '';
  if (!parsed.success || !account) throw new ApplicationError('Phạm vi trang tiền ra không hợp lệ.', 409, 'PAYOUT_UNVERIFIED');
  const keys = ['BLOCKCHAIN_RPC_URL', 'BLOCKCHAIN_CHAIN_ID', 'EMERGENCY_RESERVE_VAULT_ADDRESS', 'DISBURSEMENT_EXECUTOR_ADDRESS',
    'CHARITY_TOKEN_CONTRACT_ADDRESS', 'PAYOS_TRANSFER_API_URL', 'PAYOS_TRANSFER_CLIENT_ID', 'PAYOS_TRANSFER_API_KEY', 'PAYOS_TRANSFER_CHECKSUM_KEY'] as const;
  const scopeKey = id(JSON.stringify(['DCP:TREASURY:PAYOUT:PAGE:V1', id(account), reader.snapshotKey, parsed.data,
    keys.map(key => id(process.env[key] || ''))]));
  return { scopeKey, accountHash: id(account) };
}

/** Quét theo _id trước lọc trạng thái; trang toàn hồ sơ chưa chi vẫn tiến, không quét vô hạn tìm 25 khoản phù hợp. */
async function readSourcePage<T extends Document>(reader: TreasuryMongoSnapshotReader, collection: string, cursor: TreasuryPayoutCursor,
  eligibility: Document, projection: Document): Promise<{ records: T[]; nextCursor: TreasuryPayoutCursor; scannedCount: number }> {
  const [page] = await reader.aggregate<{ progress: Array<{ _id: unknown }>; records: T[] }>(collection, [
    { $match: cursor.afterId ? { _id: { $gt: new mongoose.mongo.ObjectId(cursor.afterId) } } : {} },
    { $sort: { _id: 1 } }, { $limit: PAYOUT_PAGE_SIZE }, { $project: { _id: 1, ...projection } },
    { $facet: { progress: [{ $project: { _id: 1 } }], records: [{ $match: eligibility }] } }
  ], 1);
  if (!page || !Array.isArray(page.progress) || !Array.isArray(page.records)
    || page.progress.some(row => !(row._id instanceof mongoose.mongo.ObjectId))) {
    throw new ApplicationError('Khóa hồ sơ tiền ra không hợp lệ để đọc tiếp.', 409, 'PAYOUT_UNVERIFIED');
  }
  const nextCursor: TreasuryPayoutCursor = page.progress.length === PAYOUT_PAGE_SIZE
    ? { ...cursor, afterId: (page.progress[page.progress.length - 1]._id as mongoose.mongo.ObjectId).toHexString() }
    : { ...cursor, phase: cursor.phase === 'NORMAL' ? 'CERF' : 'DONE', afterId: null };
  return { records: page.records, nextCursor, scannedCount: page.progress.length };
}

/** Đọc một trang nguồn chi và chỉ GET provider; caller phải chống trùng providerKey giữa mọi trang trước kết luận tổng. */
export async function readTreasuryPayoutPage(chain: TreasuryChainAnchor, reader: TreasuryMongoSnapshotReader,
  savedCursor?: TreasuryPayoutCursor, deadlineAt = Date.now() + 45000): Promise<TreasuryPayoutPage> {
  const startedAt = new Date();
  const binding = pageBinding(chain, reader);
  const parsed = cursorSchema.safeParse(savedCursor === undefined ? { phase: 'NORMAL', scopeKey: binding.scopeKey, afterId: null } : savedCursor);
  if (!parsed.success || parsed.data.scopeKey !== binding.scopeKey || (parsed.data.phase === 'DONE' && parsed.data.afterId !== null)
    || !Number.isSafeInteger(deadlineAt) || Date.now() >= deadlineAt) {
    throw new ApplicationError('Cursor hoặc hạn đọc trang tiền ra không hợp lệ.', 409, 'PAYOUT_UNVERIFIED');
  }
  const cursor = parsed.data;
  const result: TreasuryPayoutPage = { nextCursor: cursor, done: cursor.phase === 'DONE', scannedCount: 0, sourceCount: 0,
    startedAt, observedAt: startedAt, treasuryAccountHash: binding.accountHash, unfinalizedPayoutsVnd: '0', transfers: [], issues: [] };
  if (cursor.phase === 'DONE') return result;
  const context = await getEmergencyChainContext();
  if (context.chainId !== chain.chainId || context.vaultAddress.toLowerCase() !== chain.vaultAddress.toLowerCase()
    || (await context.provider.getBlock(chain.blockNumber))?.hash !== chain.blockHash) throw new ApplicationError('Snapshot chain đã thay đổi.', 409, 'CHAIN_UNCONFIRMED');
  const executorAddress = getAddress(await context.executor.getAddress());
  if (getAddress(chain.executorAddress) !== executorAddress) throw new ApplicationError('Executor khoản chi khác mốc tổng cung.', 409, 'CHAIN_BINDING_MISMATCH');
  const executor = new Contract(executorAddress, DISBURSEMENT_EXECUTOR_ABI, context.provider);
  const issues = new Set<PayoutIssue>();
  let tasks: Array<() => Promise<void>>;

  /** Thành công và tuple đúng mới tạo bằng chứng trừ; FAILED/not-found vẫn là chưa đủ bằng chứng. */
  async function inspect(flow: 'NORMAL' | 'CERF', payment: { requestId: string; amountVnd: number; bankCode: string; bankAccountNumber: string }, finalized: boolean): Promise<void> {
    if (!Number.isSafeInteger(payment.amountVnd) || payment.amountVnd <= 0 || !payment.bankCode || !payment.bankAccountNumber) throw new Error('Tuple chi không hợp lệ.');
    const response = await getPayosTransferStatusByReferenceId(payment.requestId);
    if (!response.found) { issues.add('PAYOUT_STATUS_UNCERTAIN'); return; }
    const verified = inspectPayosEmergencyTransfer(response.rawPayload, payment);
    if (verified.transferStatus !== 'SUCCESS') { issues.add('PAYOUT_STATUS_UNCERTAIN'); return; }
    result.transfers.push({ sourceKey: id(JSON.stringify([flow, payment.requestId])),
      providerKey: id(JSON.stringify(['PAYOS', binding.accountHash, verified.providerTransactionId])),
      unfinalizedAmountVnd: finalized ? '0' : String(payment.amountVnd) });
  }

  if (cursor.phase === 'NORMAL') {
    const page = await readSourcePage<DisbursementRecord>(reader, DisbursementMongoModel.collection.name, cursor,
      { $or: [{ payosTransferAttemptCount: { $gt: 0 } }, { transferIdempotencyKey: { $ne: null } }, { payosTransferId: { $ne: null } }, { status: { $in: ['APPROVED', 'EXECUTING', 'COMPLETED'] } }] },
      { requestId: 1, chainId: 1, executorAddress: 1, onChainRequestId: 1, onChainProjectId: 1, beneficiaryWalletAddress: 1,
        beneficiaryBankAccount: 1, amount: 1, payosTransferAttemptCount: 1, transferIdempotencyKey: 1, payosTransferId: 1, status: 1 });
    Object.assign(result, { nextCursor: page.nextCursor, scannedCount: page.scannedCount });
    tasks = page.records.map(record => async () => {
      if (record.chainId !== chain.chainId || record.executorAddress?.toLowerCase() !== executorAddress.toLowerCase()
        || !Number.isSafeInteger(record.onChainRequestId) || record.onChainRequestId <= 0
        || !Number.isSafeInteger(record.onChainProjectId) || !Number.isSafeInteger(record.amount)) throw new Error('Deployment chi không khớp.');
      const request = await executor.getRequest(record.onChainRequestId, { blockTag: chain.blockNumber });
      if (!request.exists || request.projectId !== BigInt(record.onChainProjectId) || request.amount !== BigInt(record.amount)
        || getAddress(request.beneficiaryAddress as string) !== getAddress(record.beneficiaryWalletAddress)) throw new Error('Hồ sơ chi khác chain.');
      const finalized = request.status === 4n;
      if (![2n, 3n, 4n].includes(request.status as bigint) || (finalized && request.executedAt === 0n)) throw new Error('Trạng thái chi không hợp lệ.');
      await inspect('NORMAL', { requestId: record.requestId, amountVnd: record.amount,
        bankCode: getPayosBankCode(record.beneficiaryBankAccount.bankName), bankAccountNumber: record.beneficiaryBankAccount.bankAccountNumber }, finalized);
    });
  } else {
    const page = await readSourcePage<EmergencyExecutionRecord>(reader, EMERGENCY_EXECUTION_COLLECTION, cursor,
      { $or: [{ approvalTransactionHash: { $ne: null } }, { payoutStartedAt: { $ne: null } }, { providerTransactionId: { $ne: null } }, { finalizedTransactionHash: { $ne: null } }] },
      { emergencyRequestId: 1, chainId: 1, vaultAddress: 1, onChainRequestId: 1, vendorRef: 1,
        approvalTransactionHash: 1, payoutStartedAt: 1, payoutStatus: 1, providerTransactionId: 1, finalizedTransactionHash: 1 });
    Object.assign(result, { nextCursor: page.nextCursor, scannedCount: page.scannedCount });
    const records = await reader.find<EmergencyDisbursementRecord>(EmergencyDisbursementMongoModel.collection.name,
      { emergencyRequestId: { $in: page.records.map(record => record.emergencyRequestId) } },
      { limit: PAYOUT_PAGE_SIZE + 1, projection: { emergencyRequestId: 1, projectId: 1, amount: 1, vendorId: 1 } });
    const vendors = await reader.find<EmergencyVendorRecord>(EMERGENCY_VENDOR_COLLECTION,
      { vendorId: { $in: records.map(record => record.vendorId) } }, { limit: PAYOUT_PAGE_SIZE + 1,
        projection: { vendorId: 1, bankCode: 1, bankAccountNumber: 1, accountHolderName: 1, taxIdentificationNumber: 1 } });
    if (records.length > page.records.length || new Set(records.map(record => record.emergencyRequestId)).size !== records.length
      || vendors.length > records.length || new Set(vendors.map(vendor => vendor.vendorId)).size !== vendors.length) {
      throw new ApplicationError('Hồ sơ hoặc vendor CERF bị trùng.', 409, 'PAYOUT_UNVERIFIED');
    }
    const emergencyById = new Map(records.map(record => [record.emergencyRequestId, record]));
    const vendorsById = new Map(vendors.map(vendor => [vendor.vendorId, vendor]));
    tasks = page.records.map(execution => async () => {
      const record = emergencyById.get(execution.emergencyRequestId);
      if (!record) throw new Error('Thiếu hồ sơ CERF.');
      const vendor = vendorsById.get(record.vendorId);
      if (!vendor || !Number.isSafeInteger(record.amount) || execution.chainId !== chain.chainId
        || execution.vaultAddress.toLowerCase() !== chain.vaultAddress.toLowerCase()
        || emergencyVendorCommitment(record.emergencyRequestId, vendor) !== execution.vendorRef) throw new Error('Nguồn CERF không khớp.');
      const request = await context.vault.getRequest(execution.onChainRequestId, { blockTag: chain.blockNumber }) as EmergencyChainRequest;
      if (!request.exists || request.projectId.toString() !== record.projectId || request.amount !== BigInt(record.amount)
        || request.vendorRef.toLowerCase() !== execution.vendorRef.toLowerCase()) throw new Error('Hồ sơ CERF khác chain.');
      if (!execution.payoutStartedAt && execution.payoutStatus === 'NOT_STARTED' && !execution.providerTransactionId && !request.executed) return;
      await inspect('CERF', { requestId: `CERF-${record.emergencyRequestId}`, amountVnd: record.amount, bankCode: vendor.bankCode, bankAccountNumber: vendor.bankAccountNumber }, request.executed);
    });
  }
  for (let offset = 0; offset < tasks.length; offset += 4) {
    if (Date.now() >= deadlineAt) { issues.add('PAYOUT_READ_DEADLINE'); break; }
    await Promise.all(tasks.slice(offset, offset + 4).map(async run => { try { await run(); } catch { issues.add('PAYOUT_SOURCE_UNVERIFIED'); } }));
  }
  if ((await context.provider.getBlock(chain.blockNumber))?.hash !== chain.blockHash || pageBinding(chain, reader).scopeKey !== binding.scopeKey) {
    throw new ApplicationError('Phạm vi đối soát thay đổi khi đọc tiền ra.', 409, 'CHAIN_UNCONFIRMED');
  }
  if (Date.now() >= deadlineAt) issues.add('PAYOUT_READ_DEADLINE');
  if (issues.has('PAYOUT_READ_DEADLINE')) return { ...result, nextCursor: cursor, done: false, observedAt: new Date(), sourceCount: tasks.length,
    transfers: [], unfinalizedPayoutsVnd: null, issues: [...issues].sort() };
  result.transfers.sort((left, right) => left.sourceKey.localeCompare(right.sourceKey));
  if (new Set(result.transfers.map(transfer => transfer.providerKey)).size !== result.transfers.length) issues.add('PAYOUT_DUPLICATE_SOURCE');
  return { ...result, done: result.nextCursor.phase === 'DONE', observedAt: new Date(), sourceCount: tasks.length,
    issues: [...issues].sort(), unfinalizedPayoutsVnd: issues.size ? null : result.transfers.reduce((sum, transfer) => sum + BigInt(transfer.unfinalizedAmountVnd), 0n).toString() };
}
