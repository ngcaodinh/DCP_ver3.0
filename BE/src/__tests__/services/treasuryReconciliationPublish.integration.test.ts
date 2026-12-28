import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { id } from 'ethers';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
const mocks = vi.hoisted(() => ({ bank: vi.fn(), chain: vi.fn(), page: vi.fn() }));
vi.mock('../../services/payosService', () => ({ getPayosPayoutAccountBalance: mocks.bank }));
vi.mock('../../services/treasuryChainSnapshot.service', () => ({ readTreasuryChainSnapshot: mocks.chain }));
vi.mock('../../services/treasuryPayoutPage.service', async importOriginal => ({ ...await importOriginal<typeof import('../../services/treasuryPayoutPage.service')>(), readTreasuryPayoutPage: mocks.page }));
import { TreasuryIncomingCheckpointModel, TreasuryIncomingCheckpointPageModel, TreasuryPayoutCheckpointPageModel } from '../../models/treasuryReconciliationCheckpointModel';
import { TreasuryReconciliationSnapshotModel } from '../../models/treasuryReconciliationSnapshotModel';
import { acquireTreasuryReconciliationRun } from '../../services/treasuryReconciliationRun.service';
import { advanceTreasuryIncomingCheckpoint, getTreasuryIncomingCheckpoint, claimTreasuryCheckpointLease,
  releaseTreasuryCheckpointLease } from '../../services/treasuryIncomingCheckpoint.service';
import { advanceTreasuryMintCheckpoint } from '../../services/treasuryMintCheckpoint.service';
import { advanceTreasuryPayoutCheckpoint } from '../../services/treasuryPayoutCheckpoint.service';
import { publishTreasuryReconciliationRun } from '../../services/treasuryReconciliationPublish.service';
import { getPublicTreasuryReconciliationSnapshot, refreshTreasuryReconciliationSnapshot } from '../../services/treasuryReconciliationSnapshot.service';
import { claimTechnicalSignerExecutionLock } from '../../models/technicalSignerExecutionLockModel';
import { ApplicationError } from '../../utils/applicationError';
import type { TreasuryChainAnchor } from '../../services/treasuryChainSnapshot.service';

let mongo: MongoMemoryReplSet;
const account = 'private-account';
const chain: TreasuryChainAnchor = { chainId: 80002, vaultAddress: '0x1111111111111111111111111111111111111111',
  tokenAddress: '0x2222222222222222222222222222222222222222', executorAddress: '0x3333333333333333333333333333333333333333',
  blockNumber: 100, blockHash: id('block100') };
let observedAt: Date;

/** Service tiến độ/transaction thật; bộ đọc chain/PayOS/page thay bằng dữ liệu đã kiểm để cô lập publish. */
async function prepared() {
  const acquired = (await acquireTreasuryReconciliationRun(chain))!;
  for (let step = 0; step < 30; step += 1) {
    const run = await getTreasuryIncomingCheckpoint(acquired.checkpoint.runId);
    if (run.phase === 'PAYOUT_COMPLETE') return { run, lease: acquired.lease };
    if (run.phase === 'INCOMING') await advanceTreasuryIncomingCheckpoint(acquired.lease);
    else if (['INCOMING_COMPLETE', 'MINT'].includes(run.phase)) await advanceTreasuryMintCheckpoint(acquired.lease);
    else await advanceTreasuryPayoutCheckpoint(acquired.lease);
  }
  throw new Error('Fixture chưa đọc đủ pha.');
}
async function expectUnpublished(runId: string) {
  expect(await TreasuryIncomingCheckpointModel.findOne({ runId }).lean()).toMatchObject({ active: true, closeReason: null });
  expect(await TreasuryReconciliationSnapshotModel.countDocuments()).toBe(0);
}

describe('G4 publish snapshot và đóng run trong cùng transaction', () => {
  beforeAll(async () => {
    mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } }); await mongoose.connect(mongo.getUri());
    await Promise.all(Object.values(mongoose.models).map(model => model.init()));
  });
  afterAll(async () => { vi.unstubAllEnvs(); await mongoose.disconnect(); await mongo.stop(); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });
  beforeEach(async () => {
    vi.resetAllMocks(); observedAt = new Date(Math.floor(Date.now() / 1000) * 1000);
    vi.stubEnv('PAYOS_TREASURY_ACCOUNT_NUMBER', account); vi.stubEnv('PAYOS_CHECKSUM_KEY', 'publish-test-key');
    vi.stubEnv('BLOCKCHAIN_CHAIN_ID', String(chain.chainId)); vi.stubEnv('EMERGENCY_RESERVE_VAULT_ADDRESS', chain.vaultAddress);
    vi.stubEnv('CHARITY_TOKEN_CONTRACT_ADDRESS', chain.tokenAddress); vi.stubEnv('DISBURSEMENT_EXECUTOR_ADDRESS', chain.executorAddress);
    await Promise.all(Object.values(mongoose.models).map(model => model.deleteMany({})));
    mocks.chain.mockImplementation(async () => ({ ...chain, observedAt, dctSupplyVnd: '200000', vaultLimitVnd: '500000',
      unmintedDepositsVnd: '0', mintEvidenceComplete: true, issues: [] }));
    mocks.bank.mockImplementation(async () => ({ treasuryAccountHash: id(account), observedAt: new Date(), balanceVnd: '700000' }));
    mocks.page.mockImplementation(async (_chain, _reader, cursor) => ({
      nextCursor: { phase: cursor ? 'DONE' : 'CERF', scopeKey: id('page-scope'), afterId: null }, done: Boolean(cursor),
      sourceCount: 0, scannedCount: 0, startedAt: new Date(), observedAt: new Date(), treasuryAccountHash: id(account),
      unfinalizedPayoutsVnd: '0', transfers: [], issues: []
    }));
  });

  it('đủ pha mới công bố nguồn, đóng run và giữ bằng chứng; DTO không lộ mã run/tài khoản', async () => {
    const { run, lease } = await prepared();
    expect(await publishTreasuryReconciliationRun(lease)).toBe(true);
    expect(mocks.chain).toHaveBeenLastCalledWith([], expect.any(Number), expect.objectContaining(chain));
    expect(await TreasuryIncomingCheckpointModel.findOne({ runId: run.runId }).lean()).toMatchObject({ active: false,
      closeReason: 'PUBLISHED', closedAt: expect.any(Date), revision: run.revision + 1, leaseId: null });
    const dto = await getPublicTreasuryReconciliationSnapshot();
    expect(dto).toMatchObject({ available: true, status: 'INCOMPLETE', bankBalanceVnd: '700000', daoCapitalVnd: '0', dctSupplyVnd: '200000',
      vaultLimitVnd: '500000', unmintedDepositsVnd: '0', unfinalizedPayoutsVnd: '0', differenceVnd: null, expectedBankBalanceVnd: null,
      observationWindow: { from: expect.any(Date), to: expect.any(Date) }, issues: ['ACTUAL_FEES_UNVERIFIED', 'BANK_STATEMENT_COVERAGE_UNVERIFIED'] });
    for (const privateValue of [run.runId, run.scopeKey, account, id(account), 'leaseId', 'bindingKey']) expect(JSON.stringify(dto)).not.toContain(privateValue);
    expect(await TreasuryIncomingCheckpointPageModel.countDocuments({ runId: run.runId })).toBe(run.incomingPageCount);
    expect(await TreasuryPayoutCheckpointPageModel.countDocuments({ runId: run.runId })).toBe(2);
    await expect(publishTreasuryReconciliationRun(lease)).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(await TreasuryReconciliationSnapshotModel.countDocuments()).toBe(1);
  });

  it('lỗi ghi snapshot rollback close run; retry không mất kết quả', async () => {
    const { run, lease } = await prepared();
    vi.spyOn(TreasuryReconciliationSnapshotModel, 'updateOne').mockImplementationOnce(() => { throw new Error('write crash'); });
    await expect(publishTreasuryReconciliationRun(lease)).rejects.toThrow('write crash');
    await expectUnpublished(run.runId);
    expect((await getTreasuryIncomingCheckpoint(run.runId)).revision).toBe(run.revision);
    expect(await publishTreasuryReconciliationRun(lease)).toBe(true);
  });

  it('đọc đủ pha rồi nối lại Mongo với lease mới vẫn công bố đúng run', async () => {
    const { run, lease } = await prepared(); await releaseTreasuryCheckpointLease(lease);
    await mongoose.disconnect(); await mongoose.connect(mongo.getUri());
    const resumed = (await acquireTreasuryReconciliationRun({ ...chain, blockNumber: 200, blockHash: id('block200') }))!;
    expect(await publishTreasuryReconciliationRun(resumed.lease)).toBe(true);
    expect(await TreasuryReconciliationSnapshotModel.findOne({}).lean()).toMatchObject({ runId: run.runId, blockNumber: 100, blockHash: chain.blockHash });
  });

  it('publisher cũ thay snapshot không giữ run/window của lần công bố trước', async () => {
    const { lease } = await prepared(); await publishTreasuryReconciliationRun(lease);
    expect(await TreasuryReconciliationSnapshotModel.findOne({}).lean()).toHaveProperty('runId');
    await refreshTreasuryReconciliationSnapshot();
    const replaced = await TreasuryReconciliationSnapshotModel.findOne({}).lean();
    expect(replaced).toMatchObject({ fencingToken: 2 });
    expect(replaced).not.toHaveProperty('runId'); expect(replaced).not.toHaveProperty('observationWindow');
    expect(await getPublicTreasuryReconciliationSnapshot()).not.toHaveProperty('observationWindow');
  });

  it('lỗi đóng run không ghi snapshot', async () => {
    const { run, lease } = await prepared();
    vi.spyOn(TreasuryIncomingCheckpointModel, 'updateOne').mockImplementationOnce(() => { throw new Error('close crash'); });
    await expect(publishTreasuryReconciliationRun(lease)).rejects.toThrow('close crash');
    await expectUnpublished(run.runId);
  });

  it('hai publisher cùng run chỉ một lần đọc ngân hàng và commit', async () => {
    const { run, lease } = await prepared();
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    mocks.bank.mockImplementationOnce(async () => { await gate; return { treasuryAccountHash: id(account), observedAt: new Date(), balanceVnd: '1' }; });
    const first = publishTreasuryReconciliationRun(lease);
    await vi.waitFor(() => expect(mocks.bank).toHaveBeenCalledOnce());
    expect(await publishTreasuryReconciliationRun(lease)).toBe(false);
    release(); expect(await first).toBe(true);
    expect(await TreasuryReconciliationSnapshotModel.findOne({}).lean()).toMatchObject({ runId: run.runId, bankBalanceVnd: '1' });
  });

  it.each(['expired', 'replaced', 'revision'])('run %s trong lúc đọc provider không được đóng/công bố', async failure => {
    const { run, lease } = await prepared();
    mocks.bank.mockImplementationOnce(async () => {
      if (failure === 'revision') await TreasuryIncomingCheckpointModel.updateOne({ runId: run.runId }, { $inc: { revision: 1 } });
      else {
        await TreasuryIncomingCheckpointModel.updateOne({ runId: run.runId }, { $set: { leaseExpiresAt: new Date(0) } });
        if (failure === 'replaced') await claimTreasuryCheckpointLease(run.runId);
      }
      return { treasuryAccountHash: id(account), observedAt: new Date(), balanceVnd: '700000' };
    });
    await expect(publishTreasuryReconciliationRun(lease)).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    await expectUnpublished(run.runId);
  });

  it('mất khóa công bố không hồi sinh lease hoặc đóng run', async () => {
    const { run, lease } = await prepared();
    mocks.bank.mockImplementationOnce(async () => {
      await mongoose.model('TechnicalSignerExecutionLock').updateOne({}, { $set: { leaseId: 'new-holder' }, $inc: { fencingToken: 1 } });
      return { treasuryAccountHash: id(account), observedAt: new Date(), balanceVnd: '700000' };
    });
    await expect(publishTreasuryReconciliationRun(lease)).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    await expectUnpublished(run.runId);
    expect(await mongoose.model('TechnicalSignerExecutionLock').findOne({}).lean()).toMatchObject({ leaseId: 'new-holder' });
  });

  it.each(['incoming', 'payout'])('thiếu trang %s không công bố dù phase đã DONE', async kind => {
    const { run, lease } = await prepared();
    const model = kind === 'incoming' ? TreasuryIncomingCheckpointPageModel : TreasuryPayoutCheckpointPageModel;
    await model.deleteOne({ runId: run.runId, ordinal: 0 });
    await expect(publishTreasuryReconciliationRun(lease)).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
    await expectUnpublished(run.runId);
  });

  it.each(['phase', 'mint_offset', 'payout_cursor'])('tiến độ %s chưa đủ bị chặn trước provider', async kind => {
    const { run, lease } = await prepared();
    const field = kind === 'phase' ? { phase: 'MINT_COMPLETE' } : kind === 'mint_offset' ? { 'mint.offset': 25 } : { 'payout.cursor.phase': 'CERF' };
    await TreasuryIncomingCheckpointModel.updateOne({ runId: run.runId }, { $set: field });
    await expect(publishTreasuryReconciliationRun(lease)).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
    expect(mocks.bank).not.toHaveBeenCalled(); await expectUnpublished(run.runId);
  });

  it.each(['timeout', 'wrong_account', 'invalid_amount'])('số dư %s không giữ số giả, vẫn công bố INCOMPLETE', async kind => {
    const { lease } = await prepared();
    if (kind === 'timeout') mocks.bank.mockRejectedValueOnce(new Error('private payload'));
    else mocks.bank.mockResolvedValueOnce({ treasuryAccountHash: kind === 'wrong_account' ? id('other-account') : id(account),
      balanceVnd: kind === 'invalid_amount' ? '-1' : '700000', observedAt: new Date() });
    expect(await publishTreasuryReconciliationRun(lease)).toBe(true);
    expect(await getPublicTreasuryReconciliationSnapshot()).toMatchObject({ status: 'INCOMPLETE', bankBalanceVnd: null,
      issues: expect.arrayContaining(['BANK_BALANCE_UNAVAILABLE']) });
  });

  it('issue nguồn vào/mint/tiền ra không bị xóa hoặc biến tổng thiếu thành 0', async () => {
    const { run, lease } = await prepared();
    await TreasuryIncomingCheckpointModel.updateOne({ runId: run.runId }, { $set: { issues: ['LEGACY_PROOF_MISSING'],
      'mint.issues': ['MINT_RECEIPT_UNVERIFIED'], 'payout.issues': ['PAYOUT_STATUS_UNCERTAIN'] } });
    expect(await publishTreasuryReconciliationRun(lease)).toBe(true);
    expect(await getPublicTreasuryReconciliationSnapshot()).toMatchObject({ daoCapitalVnd: null, unmintedDepositsVnd: null,
      unfinalizedPayoutsVnd: null, issues: expect.arrayContaining(['LEGACY_PROOF_MISSING', 'MINT_RECEIPT_UNVERIFIED', 'PAYOUT_STATUS_UNCERTAIN']) });
  });

  it('khoảng quan sát bao gồm thời điểm đầu tiền ra, không chỉ trang cuối', async () => {
    const { run, lease } = await prepared(); const early = new Date(Date.now() - 180000);
    await TreasuryIncomingCheckpointModel.updateOne({ runId: run.runId }, { $set: { 'payout.observedFromAt': early } });
    await publishTreasuryReconciliationRun(lease);
    expect(await getPublicTreasuryReconciliationSnapshot()).toMatchObject({ observationWindow: { from: early }, issues: expect.arrayContaining(['OBSERVATIONS_OUT_OF_SYNC']) });
  });

  it('snapshot trở nên STALE theo tuổi run khi đọc công khai', async () => {
    const { lease } = await prepared(); await publishTreasuryReconciliationRun(lease);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 300001);
    expect(await getPublicTreasuryReconciliationSnapshot()).toMatchObject({ status: 'STALE', differenceVnd: null });
  });

  it('run đọc lâu hơn 5 phút được lưu STALE ngay lúc công bố', async () => {
    const { lease } = await prepared();
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(Date.now() + 300001));
    expect(await publishTreasuryReconciliationRun(lease)).toBe(true);
    expect(await TreasuryReconciliationSnapshotModel.findOne({}).lean()).toMatchObject({ status: 'STALE', differenceVnd: null,
      issues: expect.arrayContaining(['OBSERVATIONS_OUT_OF_SYNC']) });
  });

  it.each(['chain_error', 'supply_changed', 'config_changed', 'deadline'])('%s không công bố và giữ run để xử lý', async failure => {
    const { run, lease } = await prepared();
    if (failure === 'chain_error') mocks.chain.mockRejectedValueOnce(new ApplicationError('reorg', 409, 'CHAIN_UNCONFIRMED'));
    if (failure === 'supply_changed') mocks.chain.mockResolvedValueOnce({ ...chain, observedAt, dctSupplyVnd: '999', vaultLimitVnd: '500000', issues: [] });
    if (failure === 'config_changed') mocks.bank.mockImplementationOnce(async () => {
      vi.stubEnv('PAYOS_TRANSFER_API_KEY', 'changed'); return { treasuryAccountHash: id(account), observedAt: new Date(), balanceVnd: '700000' };
    });
    const deadline = Date.now() + 10000;
    if (failure === 'deadline') mocks.bank.mockImplementationOnce(async () => {
      vi.spyOn(Date, 'now').mockReturnValue(deadline + 1); return { treasuryAccountHash: id(account), observedAt: new Date(), balanceVnd: '700000' };
    });
    await expect(publishTreasuryReconciliationRun(lease, deadline)).rejects.toBeInstanceOf(ApplicationError);
    await expectUnpublished(run.runId);
  });

  it('fencing công bố dùng scope xuyên run, không dùng lại token lease của run mới', async () => {
    const first = await prepared(); await publishTreasuryReconciliationRun(first.lease);
    const second = await prepared(); expect(second.lease.fencingToken).toBe(1);
    mocks.bank.mockResolvedValueOnce({ treasuryAccountHash: id(account), observedAt: new Date(), balanceVnd: '800000' });
    await publishTreasuryReconciliationRun(second.lease);
    expect(await TreasuryReconciliationSnapshotModel.findOne({}).lean()).toMatchObject({ runId: second.run.runId, fencingToken: 2, bankBalanceVnd: '800000' });
    expect(await TreasuryIncomingCheckpointModel.countDocuments({ closeReason: 'PUBLISHED' })).toBe(2);
  });

  it('snapshot fencing cao hơn không bị ghi đè và rollback đóng run', async () => {
    const { run, lease } = await prepared();
    await TreasuryReconciliationSnapshotModel.collection.insertOne({ scopeKey: run.scopeKey, fencingToken: 100, marker: 'newer' });
    await expect(publishTreasuryReconciliationRun(lease)).rejects.toMatchObject({ code: 11000 });
    expect(await getTreasuryIncomingCheckpoint(run.runId)).toMatchObject({ active: true, closeReason: null });
    expect(await TreasuryReconciliationSnapshotModel.findOne({}).lean()).toMatchObject({ fencingToken: 100, marker: 'newer' });
  });

  it('khóa publisher hiện hành ngăn đọc ngân hàng và không đóng run', async () => {
    const { run, lease } = await prepared();
    await claimTechnicalSignerExecutionLock('existing-publisher', new Date(Date.now() + 180000), `treasury-reconciliation:${run.scopeKey}`);
    expect(await publishTreasuryReconciliationRun(lease)).toBe(false); expect(mocks.bank).not.toHaveBeenCalled();
    await expectUnpublished(run.runId);
  });
});
