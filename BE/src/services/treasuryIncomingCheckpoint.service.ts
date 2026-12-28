import { randomUUID } from 'node:crypto';
import { id, isAddress, ZeroAddress } from 'ethers';
import mongoose from 'mongoose';
import { TreasuryIncomingCheckpointModel, TreasuryIncomingCheckpointPageModel, type TreasuryIncomingCheckpoint } from '../models/treasuryReconciliationCheckpointModel';
import { ApplicationError } from '../utils/applicationError';
import type { TreasuryChainAnchor } from './treasuryChainSnapshot.service';
import { TreasuryMongoSnapshotReader } from './treasuryMongoSnapshot.service';
import { readTreasuryIncomingPage } from './treasuryIncomingPage.service';

const LEASE_MS = 180000;
export interface TreasuryCheckpointLease { runId: string; leaseId: string; fencingToken: number; }

/** Chỉ nhận mốc chain do bộ đọc chain xác minh; không lấy địa chỉ deploy từ cursor hoặc dữ liệu trình duyệt. */
export function getTreasuryCheckpointScopeKey(chain: TreasuryChainAnchor): string {
  const account = process.env.PAYOS_TREASURY_ACCOUNT_NUMBER?.trim() || '';
  const addresses = [chain.vaultAddress, chain.tokenAddress, chain.executorAddress];
  const configured = [process.env.EMERGENCY_RESERVE_VAULT_ADDRESS, process.env.CHARITY_TOKEN_CONTRACT_ADDRESS, process.env.DISBURSEMENT_EXECUTOR_ADDRESS];
  if (!account || !Number.isSafeInteger(chain.chainId) || chain.chainId <= 0 || chain.chainId !== Number(process.env.BLOCKCHAIN_CHAIN_ID)
    || !Number.isSafeInteger(chain.blockNumber) || chain.blockNumber < 0 || !/^0x[0-9a-fA-F]{64}$/.test(chain.blockHash)
    || addresses.some((address, index) => !isAddress(address) || address === ZeroAddress || address.toLowerCase() !== configured[index]?.trim().toLowerCase())) {
    throw new ApplicationError('Mốc checkpoint không khớp phạm vi đối soát.', 409, 'PAYOUT_UNVERIFIED');
  }
  return id(JSON.stringify(['DCP:TREASURY:SNAPSHOT:V1', id(account), chain.chainId, ...addresses.map(address => address.toLowerCase())]));
}

/** Bao gồm khóa xác minh để không tiếp tục tổng cũ sau khi operator đổi cấu hình chứng từ. */
function bindingKey(record: Pick<TreasuryIncomingCheckpoint, 'scopeKey' | 'chain' | 'mongo' | 'cutoff'>): string {
  const { chain, mongo } = record;
  const configKeys = ['PAYOS_CHECKSUM_KEY', 'BLOCKCHAIN_RPC_URL', 'BLOCKCHAIN_CHAIN_ID', 'EMERGENCY_RESERVE_VAULT_ADDRESS',
    'DISBURSEMENT_EXECUTOR_ADDRESS', 'CHARITY_TOKEN_CONTRACT_ADDRESS', 'PAYOS_TRANSFER_API_URL',
    'PAYOS_TRANSFER_CLIENT_ID', 'PAYOS_TRANSFER_API_KEY', 'PAYOS_TRANSFER_CHECKSUM_KEY'] as const;
  return id(JSON.stringify(['DCP:TREASURY:CHECKPOINT:V1', record.scopeKey, chain.chainId, chain.vaultAddress.toLowerCase(),
    chain.tokenAddress.toLowerCase(), chain.executorAddress.toLowerCase(), chain.blockNumber, chain.blockHash,
    mongo.databaseName, mongo.seconds, mongo.increment, record.cutoff.toISOString(), configKeys.map(key => id(process.env[key] || ''))]));
}

/** Tạo run nguồn vào với mốc Mongo cố định; va chạm scope không ghi đè hoặc chọn mốc mới cho run cũ. */
export async function createTreasuryIncomingCheckpoint(chain: TreasuryChainAnchor): Promise<TreasuryIncomingCheckpoint> {
  const scopeKey = getTreasuryCheckpointScopeKey(chain);
  const cutoff = new Date();
  const reader = await TreasuryMongoSnapshotReader.open();
  try {
    if (!reader.anchor) throw new ApplicationError('Checkpoint cần mốc Mongo cố định.', 409, 'PAYOUT_UNVERIFIED');
    const anchor: TreasuryChainAnchor = { chainId: chain.chainId, vaultAddress: chain.vaultAddress, tokenAddress: chain.tokenAddress,
      executorAddress: chain.executorAddress, blockNumber: chain.blockNumber, blockHash: chain.blockHash };
    const record: TreasuryIncomingCheckpoint = { formatVersion: 1, runId: randomUUID(), scopeKey, bindingKey: '', active: true, cutoff,
      chain: anchor, mongo: { ...reader.anchor }, phase: 'INCOMING', cursor: null, revision: 0, sourceCount: 0,
      incomingPageCount: 0, mint: { pageOrdinal: 0, offset: 0, unmintedDepositsVnd: '0', dctSupplyVnd: null, vaultLimitVnd: null, observedAt: null, issues: [] },
      payout: { cursor: null, pageCount: 0, sourceCount: 0, scannedCount: 0, unfinalizedPayoutsVnd: '0', issues: [], observedFromAt: null, observedToAt: null },
      ownerCount: 0, daoCapitalVnd: '0', issues: [], leaseId: null, leaseExpiresAt: null, fencingToken: 0 };
    record.bindingKey = bindingKey(record);
    if (getTreasuryCheckpointScopeKey(chain) !== scopeKey) throw new ApplicationError('Cấu hình đổi khi tạo checkpoint.', 409, 'CONFLICT');
    await TreasuryIncomingCheckpointModel.create([record], { writeConcern: { w: 'majority' } });
    return record;
  } finally { await reader.close(); }
}

/** Đọc trạng thái mới nhất từ Mongo, không giữ cursor hoặc tổng tạm trong biến process. */
export async function getTreasuryIncomingCheckpoint(runId: string): Promise<TreasuryIncomingCheckpoint> {
  const record = await TreasuryIncomingCheckpointModel.findOne({ runId, active: true }).lean<TreasuryIncomingCheckpoint>().exec();
  if (!record) throw new ApplicationError('Không còn checkpoint đang mở.', 409, 'CONFLICT');
  if (getTreasuryCheckpointScopeKey(record.chain) !== record.scopeKey || bindingKey(record) !== record.bindingKey) {
    throw new ApplicationError('Cấu hình hoặc mốc checkpoint đã thay đổi.', 409, 'PAYOUT_UNVERIFIED');
  }
  return record;
}

/** Lease và thời điểm hết hạn dùng đồng hồ Mongo; không tái dùng token của holder cũ. */
export async function claimTreasuryCheckpointLease(runId: string): Promise<TreasuryCheckpointLease | null> {
  await getTreasuryIncomingCheckpoint(runId);
  const leaseId = randomUUID();
  const record = await TreasuryIncomingCheckpointModel.findOneAndUpdate({ runId, active: true,
    $or: [{ leaseId: null }, { $expr: { $lte: ['$leaseExpiresAt', '$$NOW'] } }] }, [
    { $set: { leaseId, leaseExpiresAt: { $add: ['$$NOW', LEASE_MS] }, fencingToken: { $add: ['$fencingToken', 1] } } }
  ], { updatePipeline: true, returnDocument: 'after', writeConcern: { w: 'majority' } }).lean<TreasuryIncomingCheckpoint>().exec();
  return record ? { runId, leaseId, fencingToken: record.fencingToken } : null;
}

/** Nhả đúng phiên giữ khóa; phản hồi muộn không thể nhả khóa của worker mới. */
export async function releaseTreasuryCheckpointLease(lease: TreasuryCheckpointLease): Promise<void> {
  await TreasuryIncomingCheckpointModel.updateOne(lease, { $set: { leaseId: null, leaseExpiresAt: null } }, { writeConcern: { w: 'majority' } }).exec();
}

/**
 * Đọc đúng một trang ngoài transaction; ghi trang và tổng/cursor cùng transaction majority.
 * Lỗi đọc hoặc lịch sử hết hạn giữ nguyên tiến độ. Chạy lại sau commit đọc revision mới, không cộng lại trang cũ.
 */
export async function advanceTreasuryIncomingCheckpoint(lease: TreasuryCheckpointLease): Promise<TreasuryIncomingCheckpoint> {
  const before = await getTreasuryIncomingCheckpoint(lease.runId);
  if (before.leaseId !== lease.leaseId || before.fencingToken !== lease.fencingToken) {
    throw new ApplicationError('Worker không còn giữ lease checkpoint.', 409, 'CONFLICT');
  }
  if (before.phase !== 'INCOMING') return before;
  const reader = await TreasuryMongoSnapshotReader.open({ anchor: before.mongo });
  let page;
  try { page = await readTreasuryIncomingPage({ chainId: before.chain.chainId, vaultAddress: before.chain.vaultAddress, cutoff: before.cutoff }, reader, before.cursor ?? undefined); }
  finally { await reader.close(); }
  // Kiểm lại cấu hình sau IO, trước mọi ghi tổng. Không nhận page từ bên ngoài service.
  await getTreasuryIncomingCheckpoint(lease.runId);
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const daoCapitalVnd = before.daoCapitalVnd === null || page.daoCapitalVnd === null ? null
        : (BigInt(before.daoCapitalVnd) + BigInt(page.daoCapitalVnd)).toString();
      const result = await TreasuryIncomingCheckpointModel.updateOne({ ...lease, active: true, revision: before.revision,
        phase: 'INCOMING', bindingKey: before.bindingKey, $expr: { $gt: ['$leaseExpiresAt', '$$NOW'] } }, {
        $set: { cursor: page.nextCursor, phase: page.done ? 'INCOMING_COMPLETE' : 'INCOMING', daoCapitalVnd,
          issues: [...new Set([...before.issues, ...page.issues])].sort() },
        $inc: { revision: 1, incomingPageCount: 1, sourceCount: page.sourceCount, ownerCount: page.ownerCount }
      }, { session, runValidators: true }).exec();
      if (result.modifiedCount !== 1) throw new ApplicationError('Trang hoặc lease checkpoint đã thay đổi.', 409, 'CONFLICT');
      await TreasuryIncomingCheckpointPageModel.create([{ runId: before.runId, ordinal: before.revision,
        inputCursor: before.cursor, result: page }], { session });
    }, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' }, readPreference: 'primary' });
  } finally { await session.endSession(); }
  return getTreasuryIncomingCheckpoint(lease.runId);
}
