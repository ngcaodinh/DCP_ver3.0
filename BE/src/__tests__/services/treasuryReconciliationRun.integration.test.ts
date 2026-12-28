import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { id } from 'ethers';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { TreasuryIncomingCheckpointModel, TreasuryIncomingCheckpointPageModel,
  TreasuryPayoutCheckpointPageModel, TreasuryPayoutSeenSourceModel } from '../../models/treasuryReconciliationCheckpointModel';
import { acquireTreasuryReconciliationRun, invalidateTreasuryReconciliationRun } from '../../services/treasuryReconciliationRun.service';
import { advanceTreasuryIncomingCheckpoint, createTreasuryIncomingCheckpoint, getTreasuryIncomingCheckpoint,
  releaseTreasuryCheckpointLease } from '../../services/treasuryIncomingCheckpoint.service';
import { TreasuryMongoSnapshotReader } from '../../services/treasuryMongoSnapshot.service';
import type { TreasuryChainAnchor } from '../../services/treasuryChainSnapshot.service';

let mongo: MongoMemoryReplSet;
const chain: TreasuryChainAnchor = { chainId: 80002, vaultAddress: '0x1111111111111111111111111111111111111111',
  tokenAddress: '0x2222222222222222222222222222222222222222', executorAddress: '0x3333333333333333333333333333333333333333',
  blockNumber: 100, blockHash: id('block-100') };

describe('G4 chọn run, lease và biên bản vô hiệu mốc', () => {
  beforeAll(async () => {
    mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } }); await mongoose.connect(mongo.getUri());
    await Promise.all(Object.values(mongoose.models).map(model => model.init()));
  });
  afterAll(async () => { vi.unstubAllEnvs(); await mongoose.disconnect(); await mongo.stop(); });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
  beforeEach(async () => {
    vi.stubEnv('PAYOS_TREASURY_ACCOUNT_NUMBER', 'private-account'); vi.stubEnv('PAYOS_CHECKSUM_KEY', 'run-test-key');
    vi.stubEnv('BLOCKCHAIN_CHAIN_ID', String(chain.chainId)); vi.stubEnv('EMERGENCY_RESERVE_VAULT_ADDRESS', chain.vaultAddress);
    vi.stubEnv('CHARITY_TOKEN_CONTRACT_ADDRESS', chain.tokenAddress); vi.stubEnv('DISBURSEMENT_EXECUTOR_ADDRESS', chain.executorAddress);
    await Promise.all(Object.values(mongoose.models).map(model => model.deleteMany({})));
  });

  it('hai process cùng tạo chỉ nhận một run mở và một lease', async () => {
    const results = await Promise.all([acquireTreasuryReconciliationRun(chain), acquireTreasuryReconciliationRun(chain)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await TreasuryIncomingCheckpointModel.countDocuments({ active: true })).toBe(1);
    const winner = results.find(Boolean)!;
    expect(winner.checkpoint).toMatchObject({ formatVersion: 1, phase: 'INCOMING', chain, leaseId: winner.lease.leaseId });
  });

  it('nối lại Mongo nhận lease mới, giữ anchor/cursor/tổng cũ dù caller có block mới', async () => {
    const first = (await acquireTreasuryReconciliationRun(chain))!;
    const progress = await advanceTreasuryIncomingCheckpoint(first.lease);
    await releaseTreasuryCheckpointLease(first.lease);
    await mongoose.disconnect(); await mongoose.connect(mongo.getUri());
    const open = vi.spyOn(TreasuryMongoSnapshotReader, 'open');
    const resumed = (await acquireTreasuryReconciliationRun({ ...chain, blockNumber: 200, blockHash: id('block-200') }))!;
    expect(resumed.checkpoint).toMatchObject({ runId: progress.runId, chain: progress.chain, mongo: progress.mongo,
      cursor: progress.cursor, revision: progress.revision, daoCapitalVnd: progress.daoCapitalVnd });
    expect(resumed.lease.fencingToken).toBe(first.lease.fencingToken + 1);
    expect(open).not.toHaveBeenCalled();
    expect(await TreasuryIncomingCheckpointPageModel.countDocuments({ runId: progress.runId })).toBe(1);
  });

  it('lease còn hiệu lực không tạo run khác hoặc tăng fencing', async () => {
    const first = (await acquireTreasuryReconciliationRun(chain))!;
    expect(await acquireTreasuryReconciliationRun(chain)).toBeNull();
    expect(await getTreasuryIncomingCheckpoint(first.checkpoint.runId)).toMatchObject({ fencingToken: first.lease.fencingToken, leaseId: first.lease.leaseId });
    expect(await TreasuryIncomingCheckpointModel.countDocuments()).toBe(1);
  });

  it('lease hết hạn được nhận lại bằng thời gian Mongo, không phụ thuộc đồng hồ process', async () => {
    const first = (await acquireTreasuryReconciliationRun(chain))!;
    vi.spyOn(Date, 'now').mockReturnValue(0);
    expect(await acquireTreasuryReconciliationRun(chain)).toBeNull();
    await TreasuryIncomingCheckpointModel.updateOne({ runId: first.checkpoint.runId }, { $set: { leaseExpiresAt: new Date(0) } });
    const second = (await acquireTreasuryReconciliationRun(chain))!;
    expect(second.checkpoint.runId).toBe(first.checkpoint.runId);
    expect(second.lease.fencingToken).toBe(first.lease.fencingToken + 1);
    await expect(advanceTreasuryIncomingCheckpoint(first.lease)).rejects.toMatchObject({ errorCode: 'CONFLICT' });
  });

  it.each(['missing', 'future'])('run định dạng %s đã nhả lease được đóng, chu kỳ sau mới tạo run', async version => {
    const first = (await acquireTreasuryReconciliationRun(chain))!;
    await releaseTreasuryCheckpointLease(first.lease);
    await TreasuryIncomingCheckpointModel.collection.updateOne({ runId: first.checkpoint.runId },
      version === 'missing' ? { $unset: { formatVersion: '' } } : { $set: { formatVersion: 2 } });
    expect(await acquireTreasuryReconciliationRun(chain)).toBeNull();
    expect(await TreasuryIncomingCheckpointModel.findOne({ runId: first.checkpoint.runId }).lean()).toMatchObject({
      active: false, closeReason: 'CHECKPOINT_INCOMPATIBLE', closedAt: expect.any(Date), leaseId: null
    });
    const next = (await acquireTreasuryReconciliationRun(chain))!;
    expect(next.checkpoint.runId).not.toBe(first.checkpoint.runId);
    expect(await TreasuryIncomingCheckpointModel.countDocuments()).toBe(2);
  });

  it('run cũ còn lease không bị retire cho đến khi lease hết hạn', async () => {
    const first = (await acquireTreasuryReconciliationRun(chain))!;
    await TreasuryIncomingCheckpointModel.collection.updateOne({ runId: first.checkpoint.runId }, { $unset: { formatVersion: '' } });
    expect(await acquireTreasuryReconciliationRun(chain)).toBeNull();
    expect(await TreasuryIncomingCheckpointModel.findOne({ runId: first.checkpoint.runId }).lean()).toMatchObject({ active: true, revision: 0, leaseId: first.lease.leaseId });
    await TreasuryIncomingCheckpointModel.updateOne({ runId: first.checkpoint.runId }, { $set: { leaseExpiresAt: new Date(0) } });
    expect(await acquireTreasuryReconciliationRun(chain)).toBeNull();
    expect(await TreasuryIncomingCheckpointModel.findOne({ runId: first.checkpoint.runId }).lean()).toMatchObject({ active: false, closeReason: 'CHECKPOINT_INCOMPATIBLE' });
  });

  it.each(['PAYOS_CHECKSUM_KEY', 'PAYOS_TRANSFER_API_KEY', 'PAYOS_TRANSFER_CHECKSUM_KEY', 'PAYOS_TRANSFER_CLIENT_ID',
    'PAYOS_TRANSFER_API_URL', 'BLOCKCHAIN_RPC_URL'])('đổi %s giữ lease còn hạn rồi lưu lý do đóng, không kẹt cursor cũ', async key => {
    const first = (await acquireTreasuryReconciliationRun(chain))!;
    vi.stubEnv(key, 'new-setting');
    expect(await acquireTreasuryReconciliationRun(chain)).toBeNull();
    expect(await TreasuryIncomingCheckpointModel.findOne({ runId: first.checkpoint.runId }).lean()).toMatchObject({ active: true, revision: 0 });
    await releaseTreasuryCheckpointLease(first.lease);
    expect(await acquireTreasuryReconciliationRun(chain)).toBeNull();
    expect(await TreasuryIncomingCheckpointModel.findOne({ runId: first.checkpoint.runId }).lean()).toMatchObject({ active: false, closeReason: 'CONFIGURATION_CHANGED' });
    const next = (await acquireTreasuryReconciliationRun(chain))!;
    expect(next.checkpoint.bindingKey).not.toBe(first.checkpoint.bindingKey);
  });

  it('đổi tài khoản tạo namespace khác, không đóng hoặc đọc tổng của tài khoản cũ', async () => {
    const first = (await acquireTreasuryReconciliationRun(chain))!;
    vi.stubEnv('PAYOS_TREASURY_ACCOUNT_NUMBER', 'another-private-account');
    const second = (await acquireTreasuryReconciliationRun(chain))!;
    expect(second.checkpoint.scopeKey).not.toBe(first.checkpoint.scopeKey);
    expect(second.checkpoint.runId).not.toBe(first.checkpoint.runId);
    expect(await TreasuryIncomingCheckpointModel.countDocuments({ active: true })).toBe(2);
  });

  it.each(['CHAIN_REORG', 'MONGO_SNAPSHOT_EXPIRED'] as const)('%s đóng bằng lease hợp lệ và giữ toàn bộ trang/mã nguồn', async reason => {
    const first = (await acquireTreasuryReconciliationRun(chain))!;
    const progress = await advanceTreasuryIncomingCheckpoint(first.lease);
    // Chứng từ tiền ra cũ được giữ kể cả run cần vô hiệu; không dùng fixture này để chứng minh tiến độ payout.
    await TreasuryPayoutCheckpointPageModel.collection.insertOne({ runId: first.checkpoint.runId, ordinal: 0, result: { marker: 'retained' } });
    await TreasuryPayoutSeenSourceModel.create({ runId: first.checkpoint.runId, ordinal: 0, sourceKey: id('source'), providerKey: id('provider'), unfinalizedAmountVnd: '60000' });
    await invalidateTreasuryReconciliationRun(first.lease, reason);
    const closed = await TreasuryIncomingCheckpointModel.findOne({ runId: first.checkpoint.runId }).lean();
    expect(closed).toMatchObject({ active: false, closeReason: reason, closedAt: expect.any(Date), revision: progress.revision + 1,
      chain: progress.chain, mongo: progress.mongo, cursor: progress.cursor, leaseId: null, leaseExpiresAt: null });
    for (const model of [TreasuryIncomingCheckpointPageModel, TreasuryPayoutCheckpointPageModel, TreasuryPayoutSeenSourceModel]) {
      expect(await model.countDocuments({ runId: first.checkpoint.runId })).toBe(1);
    }
    await expect(invalidateTreasuryReconciliationRun(first.lease, reason)).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    const next = (await acquireTreasuryReconciliationRun({ ...chain, blockNumber: 101, blockHash: id('block-101') }))!;
    expect(next.checkpoint.runId).not.toBe(first.checkpoint.runId); expect(next.checkpoint.chain.blockNumber).toBe(101);
  });

  it.each(['expired', 'replaced', 'wrong_token'])('lease %s không được vô hiệu run', async failure => {
    const first = (await acquireTreasuryReconciliationRun(chain))!;
    if (failure !== 'wrong_token') await TreasuryIncomingCheckpointModel.updateOne({ runId: first.checkpoint.runId }, { $set: { leaseExpiresAt: new Date(0) } });
    if (failure === 'replaced') await acquireTreasuryReconciliationRun(chain);
    const lease = failure === 'wrong_token' ? { ...first.lease, fencingToken: first.lease.fencingToken + 1 } : first.lease;
    await expect(invalidateTreasuryReconciliationRun(lease, 'CHAIN_REORG')).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(await TreasuryIncomingCheckpointModel.findOne({ runId: first.checkpoint.runId }).lean()).toMatchObject({ active: true, revision: 0, closeReason: null });
  });

  it('timeout không thuộc lý do được phép hủy run', async () => {
    const first = (await acquireTreasuryReconciliationRun(chain))!;
    await expect(invalidateTreasuryReconciliationRun(first.lease, 'RPC_TIMEOUT' as 'CHAIN_REORG')).rejects.toMatchObject({ errorCode: 'VALIDATION_ERROR' });
    expect(await getTreasuryIncomingCheckpoint(first.checkpoint.runId)).toMatchObject({ active: true, revision: 0 });
  });

  it('cấu hình chain sai bị chặn trước tạo hoặc đóng run', async () => {
    const existing = await createTreasuryIncomingCheckpoint(chain);
    await expect(acquireTreasuryReconciliationRun({ ...chain, chainId: 1 })).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
    expect(await TreasuryIncomingCheckpointModel.countDocuments()).toBe(1);
    expect(await getTreasuryIncomingCheckpoint(existing.runId)).toMatchObject({ active: true, revision: 0 });
  });

  it('lỗi đọc snapshot mới không tạo run rỗng thay thế', async () => {
    vi.spyOn(TreasuryMongoSnapshotReader, 'open').mockRejectedValueOnce(new Error('transport failure'));
    await expect(acquireTreasuryReconciliationRun(chain)).rejects.toThrow('transport failure');
    expect(await TreasuryIncomingCheckpointModel.countDocuments()).toBe(0);
  });
});
