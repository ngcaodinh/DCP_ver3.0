import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { id } from 'ethers';
import { DaoFundingModel } from '../../models/daoFundingModel';
import { DaoTreasuryLedgerModel } from '../../models/daoTreasuryLedgerModel';
import { OperatingFundingModel } from '../../models/operatingFundingModel';
import { DepositTransactionModel } from '../../models/depositModel';
import { GuestDepositTransactionModel } from '../../models/guestDepositModel';
import { GuestPayosDonationModel } from '../../models/guestPayosDonationModel';
import { TreasuryPaymentEvidenceModel } from '../../models/treasuryPaymentEvidenceModel';
import { TreasuryIncomingCheckpointModel, TreasuryIncomingCheckpointPageModel } from '../../models/treasuryReconciliationCheckpointModel';
import { recordDaoTreasuryFunding } from '../../services/daoTreasuryLedger.service';
import { retainTreasuryPaymentEvidence } from '../../services/treasuryPaymentEvidence.service';
import { TreasuryMongoSnapshotReader } from '../../services/treasuryMongoSnapshot.service';
import { createTreasuryIncomingCheckpoint, claimTreasuryCheckpointLease, releaseTreasuryCheckpointLease,
  advanceTreasuryIncomingCheckpoint, getTreasuryIncomingCheckpoint, type TreasuryCheckpointLease } from '../../services/treasuryIncomingCheckpoint.service';
import type { TreasuryChainAnchor } from '../../services/treasuryChainSnapshot.service';
import * as pages from '../../services/treasuryIncomingPage.service';

let mongo: MongoMemoryReplSet;
const account = 'checkpoint-test-bank';
const key = 'checkpoint-test-hmac';
const chain: TreasuryChainAnchor = { chainId: 80002, vaultAddress: '0x1111111111111111111111111111111111111111',
  tokenAddress: '0x2222222222222222222222222222222222222222', executorAddress: '0x3333333333333333333333333333333333333333',
  blockNumber: 100, blockHash: id('canonical-block') };
const models = [DaoFundingModel, DaoTreasuryLedgerModel, OperatingFundingModel, DepositTransactionModel,
  GuestDepositTransactionModel, GuestPayosDonationModel, TreasuryPaymentEvidenceModel, TreasuryIncomingCheckpointModel, TreasuryIncomingCheckpointPageModel];

/** Dữ liệu HMAC cùng schema production, không mock tổng tiền hoặc trang đọc. */
function evidence(orderCode: number, amount: number) {
  const data = { orderCode, amount, code: '00', currency: 'VND', accountNumber: account, reference: `BANK-${orderCode}` };
  const canonical = Object.entries(data).sort(([a], [b]) => a.localeCompare(b));
  const signature = createHmac('sha256', key).update(canonical.map(([name, value]) => `${name}=${String(value)}`).join('&')).digest('hex');
  return { data, signature, evidenceHash: id(JSON.stringify(canonical)), sourceKey: id(JSON.stringify(['PAYOS', account, data.reference])) };
}

/** Tạo một nguồn DAO có sổ thật và nhiều nguồn DCT cùng thời điểm để kiểm commit qua biên trang. */
async function seed(deposits = 0) {
  const proof = evidence(90001, 500000);
  const createdAt = new Date(Date.now() - 1000);
  await DaoFundingModel.create({ fundingId: 'dao-1', orderCode: '90001', amountVnd: 500000, createdBy: 'admin', chainId: chain.chainId,
    vaultAddress: chain.vaultAddress, treasuryAccountHash: id(account), fundingMemo: id('dao-1'), createdAt, bankConfirmedAt: createdAt,
    bankTransactionKey: proof.sourceKey, bankEvidenceHash: proof.evidenceHash, bankEvidence: { data: proof.data, signature: proof.signature } });
  await recordDaoTreasuryFunding('dao-1');
  await retainTreasuryPaymentEvidence({ flow: 'DAO_FUNDING', sourceId: 'dao-1', orderCode: '90001', amountVnd: 500000, data: proof.data, signature: proof.signature });
  if (!deposits) return;
  const proofs = Array.from({ length: deposits }, (_, index) => {
    const orderCode = 10000 + index;
    const value = evidence(orderCode, 1000);
    return { flow: 'ACCOUNT_DEPOSIT', sourceId: `deposit-${index}`, orderCode: String(orderCode), amountVnd: '1000',
      treasuryAccountHash: id(account), sourceKey: value.sourceKey, evidenceHash: value.evidenceHash, receivedAt: createdAt,
      proof: { data: value.data, signature: value.signature } };
  });
  await TreasuryPaymentEvidenceModel.insertMany(proofs);
  await DepositTransactionModel.collection.insertMany(proofs.map(proof => ({ id: proof.sourceId, orderCode: proof.orderCode,
    amountVnd: 1000, tokenAmount: 1000, walletAddress: chain.tokenAddress, createdAt, paymentConfirmedAt: createdAt, status: 'PAYMENT_CONFIRMED' })));
}

/** Các bước hữu hạn; mỗi bước tự tải lại checkpoint từ database và mở reader mới. */
async function finish(lease: TreasuryCheckpointLease) {
  for (let index = 0; index < 20; index += 1) {
    const result = await advanceTreasuryIncomingCheckpoint(JSON.parse(JSON.stringify(lease)));
    if (result.phase === 'INCOMING_COMPLETE') return result;
  }
  throw new Error('Checkpoint không hoàn thành trong fixture.');
}

describe('G4 checkpoint trang nguồn vào lưu nguyên tử và không cộng lặp', () => {
  beforeAll(async () => {
    mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } }); await mongoose.connect(mongo.getUri());
    await Promise.all(models.map(model => model.init()));
  });
  afterAll(async () => { vi.unstubAllEnvs(); await mongoose.disconnect(); await mongo.stop(); });
  beforeEach(async () => {
    vi.restoreAllMocks(); vi.unstubAllEnvs();
    vi.stubEnv('PAYOS_TREASURY_ACCOUNT_NUMBER', account); vi.stubEnv('PAYOS_CHECKSUM_KEY', key);
    vi.stubEnv('BLOCKCHAIN_CHAIN_ID', String(chain.chainId)); vi.stubEnv('EMERGENCY_RESERVE_VAULT_ADDRESS', chain.vaultAddress);
    vi.stubEnv('CHARITY_TOKEN_CONTRACT_ADDRESS', chain.tokenAddress); vi.stubEnv('DISBURSEMENT_EXECUTOR_ADDRESS', chain.executorAddress);
    await Promise.all(models.map(model => model.deleteMany({})));
  });

  it('252 proof, mở lại reader và lease sau commit vẫn chỉ cộng DAO một lần, từng document tối đa 250 mint', async () => {
    await seed(251);
    const run = await createTreasuryIncomingCheckpoint(chain);
    const lease = (await claimTreasuryCheckpointLease(run.runId))!;
    const first = await advanceTreasuryIncomingCheckpoint(lease);
    expect(first).toMatchObject({ revision: 1, sourceCount: 250, phase: 'INCOMING' });
    await releaseTreasuryCheckpointLease(lease);
    await mongoose.disconnect(); await mongoose.connect(mongo.getUri());
    await DepositTransactionModel.collection.updateMany({}, { $set: { amountVnd: 123 } });
    const resumedLease = (await claimTreasuryCheckpointLease(run.runId))!;
    expect(resumedLease.fencingToken).toBeGreaterThan(lease.fencingToken);
    const completed = await finish(resumedLease);
    expect(completed).toMatchObject({ sourceCount: 252, ownerCount: 252, daoCapitalVnd: '500000', issues: [], phase: 'INCOMING_COMPLETE' });
    expect(completed.chain).toEqual(run.chain); expect(completed.mongo).toEqual(run.mongo);
    const stored = await TreasuryIncomingCheckpointPageModel.find({ runId: run.runId }).sort({ ordinal: 1 }).lean();
    expect(stored.map(row => row.ordinal)).toEqual(Array.from({ length: completed.revision }, (_, index) => index));
    expect(stored.every(row => row.result.mintSources.length <= 250)).toBe(true);
    const mintKeys = stored.flatMap(row => row.result.mintSources.map((source: { sourceKey: string }) => source.sourceKey));
    expect(mintKeys.length).toBe(251); expect(new Set(mintKeys).size).toBe(251);
    expect(completed).not.toHaveProperty('mintSources');
    await advanceTreasuryIncomingCheckpoint(resumedLease);
    expect(await TreasuryIncomingCheckpointPageModel.countDocuments()).toBe(completed.revision);
  });

  it('lỗi ghi trang sau cập nhật checkpoint rollback cả transaction, retry không mất hoặc cộng trùng tiền', async () => {
    await seed(); const run = await createTreasuryIncomingCheckpoint(chain); const lease = (await claimTreasuryCheckpointLease(run.runId))!;
    const failure = vi.spyOn(TreasuryIncomingCheckpointPageModel, 'create').mockRejectedValueOnce(new Error('simulated crash before commit'));
    await expect(advanceTreasuryIncomingCheckpoint(lease)).rejects.toThrow('simulated crash');
    expect(await getTreasuryIncomingCheckpoint(run.runId)).toMatchObject({ revision: 0, sourceCount: 0, daoCapitalVnd: '0', cursor: null });
    expect(await TreasuryIncomingCheckpointPageModel.countDocuments()).toBe(0);
    failure.mockRestore();
    expect(await finish(lease)).toMatchObject({ sourceCount: 1, daoCapitalVnd: '500000', issues: [] });
  });

  it('hai lời gọi đồng thời cùng lease chỉ commit một trang khi cùng đọc revision', async () => {
    await seed(); const run = await createTreasuryIncomingCheckpoint(chain); const lease = (await claimTreasuryCheckpointLease(run.runId))!;
    const original = pages.readTreasuryIncomingPage;
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; }); let reads = 0;
    vi.spyOn(pages, 'readTreasuryIncomingPage').mockImplementation(async (...args) => {
      const page = await original(...args); reads += 1; if (reads === 2) release(); await gate; return page;
    });
    const results = await Promise.allSettled([advanceTreasuryIncomingCheckpoint(lease), advanceTreasuryIncomingCheckpoint(lease)]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(await getTreasuryIncomingCheckpoint(run.runId)).toMatchObject({ revision: 1, sourceCount: 1, daoCapitalVnd: '500000' });
    expect(await TreasuryIncomingCheckpointPageModel.countDocuments()).toBe(1);
  });

  it('lease sống chặn holder thứ hai; holder cũ hết hạn không ghi hoặc nhả được lease mới', async () => {
    const run = await createTreasuryIncomingCheckpoint(chain); const old = (await claimTreasuryCheckpointLease(run.runId))!;
    expect(await claimTreasuryCheckpointLease(run.runId)).toBeNull();
    await TreasuryIncomingCheckpointModel.updateOne({ runId: run.runId }, { $set: { leaseExpiresAt: new Date(0) } });
    const next = (await claimTreasuryCheckpointLease(run.runId))!;
    await expect(advanceTreasuryIncomingCheckpoint(old)).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    await releaseTreasuryCheckpointLease(old);
    expect(await getTreasuryIncomingCheckpoint(run.runId)).toMatchObject(next);
  });

  it('mất lease trong khi đọc không commit trang đã đọc xong', async () => {
    await seed(); const run = await createTreasuryIncomingCheckpoint(chain); const lease = (await claimTreasuryCheckpointLease(run.runId))!;
    const original = pages.readTreasuryIncomingPage;
    vi.spyOn(pages, 'readTreasuryIncomingPage').mockImplementationOnce(async (...args) => {
      const page = await original(...args);
      await TreasuryIncomingCheckpointModel.updateOne({ runId: run.runId }, { $set: { leaseExpiresAt: new Date(0) } });
      await claimTreasuryCheckpointLease(run.runId); return page;
    });
    await expect(advanceTreasuryIncomingCheckpoint(lease)).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(await getTreasuryIncomingCheckpoint(run.runId)).toMatchObject({ revision: 0, sourceCount: 0 });
    expect(await TreasuryIncomingCheckpointPageModel.countDocuments()).toBe(0);
  });

  it('hết hạn không có holder mới cũng không được commit', async () => {
    const run = await createTreasuryIncomingCheckpoint(chain); const lease = (await claimTreasuryCheckpointLease(run.runId))!;
    await TreasuryIncomingCheckpointModel.updateOne({ runId: run.runId }, { $set: { leaseExpiresAt: new Date(0) } });
    await expect(advanceTreasuryIncomingCheckpoint(lease)).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(await TreasuryIncomingCheckpointPageModel.countDocuments()).toBe(0);
  });

  it('hồ sơ thiếu proof giữ tổng null qua các trang sạch phía sau và DONE', async () => {
    await seed();
    await DepositTransactionModel.collection.insertOne({ id: 'legacy', orderCode: '70000', status: 'PAYMENT_CONFIRMED', createdAt: new Date(Date.now() - 1000) });
    const run = await createTreasuryIncomingCheckpoint(chain); const lease = (await claimTreasuryCheckpointLease(run.runId))!;
    expect(await finish(lease)).toMatchObject({ daoCapitalVnd: null, issues: ['LEGACY_PROOF_MISSING'], phase: 'INCOMING_COMPLETE' });
  });

  it.each(['PAYOS_TREASURY_ACCOUNT_NUMBER', 'PAYOS_CHECKSUM_KEY', 'DISBURSEMENT_EXECUTOR_ADDRESS'])('đổi %s không tiếp tục tổng thuộc cấu hình cũ', async name => {
    const run = await createTreasuryIncomingCheckpoint(chain); const lease = (await claimTreasuryCheckpointLease(run.runId))!;
    vi.stubEnv(name, name.includes('ADDRESS') ? '0x4444444444444444444444444444444444444444' : 'changed');
    await expect(advanceTreasuryIncomingCheckpoint(lease)).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
    expect(await TreasuryIncomingCheckpointPageModel.countDocuments()).toBe(0);
  });

  it('lỗi lịch sử Mongo không tự chọn mốc mới hoặc thay tiến độ', async () => {
    const run = await createTreasuryIncomingCheckpoint(chain); const lease = (await claimTreasuryCheckpointLease(run.runId))!;
    vi.spyOn(TreasuryMongoSnapshotReader.prototype, 'find').mockRejectedValueOnce(Object.assign(new Error('SnapshotTooOld'), { code: 239 }));
    await expect(advanceTreasuryIncomingCheckpoint(lease)).rejects.toMatchObject({ code: 239 });
    expect(await getTreasuryIncomingCheckpoint(run.runId)).toMatchObject({ revision: 0, mongo: run.mongo, cursor: null });
    expect(await TreasuryIncomingCheckpointPageModel.countDocuments()).toBe(0);
  });

  it('unique scope đang mở và unique trang không cho tạo bản trùng; không có TTL', async () => {
    const run = await createTreasuryIncomingCheckpoint(chain);
    await expect(createTreasuryIncomingCheckpoint(chain)).rejects.toMatchObject({ code: 11000 });
    const lease = (await claimTreasuryCheckpointLease(run.runId))!; await advanceTreasuryIncomingCheckpoint(lease);
    const page = await TreasuryIncomingCheckpointPageModel.findOne({}).lean();
    await expect(TreasuryIncomingCheckpointPageModel.create({ ...page, _id: undefined })).rejects.toMatchObject({ code: 11000 });
    for (const model of [TreasuryIncomingCheckpointModel, TreasuryIncomingCheckpointPageModel]) {
      expect((await model.collection.indexes()).every(index => index.expireAfterSeconds === undefined)).toBe(true);
    }
  });

  it('hai holder nhận lease đồng thời chỉ một bên thắng', async () => {
    const run = await createTreasuryIncomingCheckpoint(chain);
    const leases = await Promise.all([claimTreasuryCheckpointLease(run.runId), claimTreasuryCheckpointLease(run.runId)]);
    expect(leases.filter(Boolean)).toHaveLength(1);
    expect(await getTreasuryIncomingCheckpoint(run.runId)).toMatchObject({ fencingToken: 1 });
  });

  it('đồng hồ process đi trước không chiếm được lease Mongo còn hạn', async () => {
    const run = await createTreasuryIncomingCheckpoint(chain); await claimTreasuryCheckpointLease(run.runId);
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2100-01-01T00:00:00Z'));
    try { expect(await claimTreasuryCheckpointLease(run.runId)).toBeNull(); }
    finally { vi.useRealTimers(); }
  });

  it('đổi cấu hình sau khi trang đọc xong không được commit', async () => {
    await seed(); const run = await createTreasuryIncomingCheckpoint(chain); const lease = (await claimTreasuryCheckpointLease(run.runId))!;
    const original = pages.readTreasuryIncomingPage;
    vi.spyOn(pages, 'readTreasuryIncomingPage').mockImplementationOnce(async (...args) => {
      const result = await original(...args); vi.stubEnv('PAYOS_CHECKSUM_KEY', 'rotated'); return result;
    });
    await expect(advanceTreasuryIncomingCheckpoint(lease)).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
    expect(await TreasuryIncomingCheckpointPageModel.countDocuments()).toBe(0);
    expect(await TreasuryIncomingCheckpointModel.findOne({ runId: run.runId }).lean()).toMatchObject({ revision: 0, sourceCount: 0 });
  });

  it('snapshot chain có trường tổng cung chỉ lưu anchor, không chép tổng vào từng trang', async () => {
    const snapshot = { ...chain, dctSupplyVnd: '999', observedAt: new Date(), issues: [] };
    const run = await createTreasuryIncomingCheckpoint(snapshot);
    expect(run.chain).toEqual(chain); expect((await getTreasuryIncomingCheckpoint(run.runId)).chain).toEqual(chain);
  });

  it.each([
    { chainId: 1 }, { blockNumber: -1 }, { blockHash: 'invalid' },
    { vaultAddress: '0x0000000000000000000000000000000000000000' },
    { tokenAddress: chain.executorAddress }, { executorAddress: chain.tokenAddress }
  ])('mốc chain sai bị từ chối trước khi tạo run: %j', async change => {
    await expect(createTreasuryIncomingCheckpoint({ ...chain, ...change })).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
    expect(await TreasuryIncomingCheckpointModel.countDocuments()).toBe(0);
  });

  it('anchor/cutoff không đổi được qua cập nhật model thường; sửa raw DB bị phát hiện', async () => {
    const run = await createTreasuryIncomingCheckpoint(chain);
    await TreasuryIncomingCheckpointModel.updateOne({ runId: run.runId }, { $set: { cutoff: new Date(0), 'chain.blockNumber': 999 } });
    expect(await getTreasuryIncomingCheckpoint(run.runId)).toMatchObject({ cutoff: run.cutoff, chain: run.chain });
    await TreasuryIncomingCheckpointModel.collection.updateOne({ runId: run.runId }, { $set: { 'chain.blockNumber': 999 } });
    await expect(getTreasuryIncomingCheckpoint(run.runId)).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
  });
});
