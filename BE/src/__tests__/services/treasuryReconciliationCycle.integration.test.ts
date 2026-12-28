import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { id } from 'ethers';
const mocks = vi.hoisted(() => ({ context: vi.fn(), contract: vi.fn(), payout: vi.fn(), bank: vi.fn(), log: vi.fn() }));
vi.mock('../../services/emergencyChain.service', () => ({ getEmergencyChainContext: mocks.context }));
vi.mock('../../services/payosService', async importOriginal => ({ ...await importOriginal<typeof import('../../services/payosService')>(),
  getPayosTransferStatusByReferenceId: mocks.payout, getPayosPayoutAccountBalance: mocks.bank }));
vi.mock('../../config/logger', () => ({ getLogger: () => ({ error: mocks.log }) }));
vi.mock('ethers', async importOriginal => ({ ...await importOriginal<typeof import('ethers')>(),
  Contract: function (address: string) { return mocks.contract(address); } }));
import { DisbursementMongoModel } from '../../models/disbursementModel';
import { TreasuryIncomingCheckpointModel, TreasuryPayoutCheckpointPageModel, TreasuryPayoutSeenSourceModel } from '../../models/treasuryReconciliationCheckpointModel';
import { TreasuryReconciliationSnapshotModel } from '../../models/treasuryReconciliationSnapshotModel';
import { advanceTreasuryReconciliationCycle } from '../../services/treasuryReconciliationCycle.service';
import { getPublicTreasuryReconciliationSnapshot } from '../../services/treasuryReconciliationSnapshot.service';
import { TreasuryMongoSnapshotReader } from '../../services/treasuryMongoSnapshot.service';
import { startTreasuryReconciliationWorker, stopTreasuryReconciliationWorker } from '../../workers/treasuryReconciliationWorker';

let mongo: MongoMemoryReplSet;
const account = 'private-treasury'; const wallet = '0x4444444444444444444444444444444444444444';
const chain = { chainId: 80002, vaultAddress: '0x1111111111111111111111111111111111111111',
  tokenAddress: '0x2222222222222222222222222222222222222222', executorAddress: '0x3333333333333333333333333333333333333333' };
const token = { decimals: vi.fn(), totalSupply: vi.fn(), isProcessedOrderCode: vi.fn() };
const executor = { target: chain.executorAddress, getAddress: vi.fn(), charityToken: vi.fn(), getRequest: vi.fn() };
const vault = { vaultBalance: vi.fn(), getRequest: vi.fn() };
const provider = { getBlockNumber: vi.fn(), getBlock: vi.fn(), getTransactionReceipt: vi.fn() };
const context = { chainId: chain.chainId, vaultAddress: chain.vaultAddress, confirmations: 12, executor, vault, provider };
let blockTime: number;

async function normal(count: number) {
  await DisbursementMongoModel.collection.insertMany(Array.from({ length: count }, (_, index) => ({ requestId: `normal-${index + 1}`,
    chainId: chain.chainId, executorAddress: chain.executorAddress, onChainRequestId: index + 1, onChainProjectId: 7,
    beneficiaryWalletAddress: wallet, beneficiaryBankAccount: { bankName: 'VIETCOMBANK', bankAccountNumber: 'private-recipient' },
    amount: 60000, status: 'EXECUTING', payosTransferAttemptCount: 1, transferIdempotencyKey: `normal-${index + 1}` })));
}
async function untilPayout() {
  expect(await advanceTreasuryReconciliationCycle()).toMatchObject({ status: 'PROGRESSED', steps: 12 });
  const run = await TreasuryIncomingCheckpointModel.findOne({ active: true }).lean();
  expect(run).toMatchObject({ phase: 'MINT_COMPLETE', leaseId: null });
  return run!;
}

describe('G4 worker tiếp tục checkpoint qua chu kỳ và khởi động lại', () => {
  beforeAll(async () => {
    mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } }); await mongoose.connect(mongo.getUri());
    await Promise.all(Object.values(mongoose.models).map(model => model.init()));
  });
  afterAll(async () => { await stopTreasuryReconciliationWorker(); vi.unstubAllEnvs(); await mongoose.disconnect(); await mongo.stop(); });
  afterEach(async () => { await stopTreasuryReconciliationWorker(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });
  beforeEach(async () => {
    vi.resetAllMocks(); blockTime = Math.floor(Date.now() / 1000);
    vi.stubEnv('PAYOS_TREASURY_ACCOUNT_NUMBER', account); vi.stubEnv('PAYOS_CHECKSUM_KEY', 'cycle-test-key');
    vi.stubEnv('BLOCKCHAIN_CHAIN_ID', String(chain.chainId)); vi.stubEnv('EMERGENCY_RESERVE_VAULT_ADDRESS', chain.vaultAddress);
    vi.stubEnv('CHARITY_TOKEN_CONTRACT_ADDRESS', chain.tokenAddress); vi.stubEnv('DISBURSEMENT_EXECUTOR_ADDRESS', chain.executorAddress);
    vi.stubEnv('ENABLE_TREASURY_RECONCILIATION_WORKER', 'true');
    await Promise.all(Object.values(mongoose.models).map(model => model.deleteMany({})));
    mocks.context.mockResolvedValue(context);
    mocks.contract.mockImplementation(address => address === chain.tokenAddress ? token : address === chain.vaultAddress ? vault : executor);
    executor.getAddress.mockResolvedValue(chain.executorAddress); executor.charityToken.mockResolvedValue(chain.tokenAddress);
    executor.getRequest.mockResolvedValue({ exists: true, projectId: 7n, amount: 60000n, beneficiaryAddress: wallet, status: 2n, executedAt: 0n });
    token.decimals.mockResolvedValue(0n); token.totalSupply.mockResolvedValue(100000n); token.isProcessedOrderCode.mockResolvedValue(false);
    vault.vaultBalance.mockResolvedValue(500000n); provider.getBlockNumber.mockResolvedValue(111);
    provider.getBlock.mockImplementation(async number => ({ number, hash: id(`block${number}`), timestamp: blockTime }));
    mocks.payout.mockImplementation(async referenceId => ({ found: true, rawPayload: { code: '00', data: { payouts: [{ referenceId, transactions: [
      { referenceId, transactionId: `provider-${referenceId}`, amount: 60000, toBin: '970436', toAccountNumber: 'private-recipient', state: 'SUCCEEDED' }
    ] }], pagination: { total: 1, hasMore: false } } } }));
    mocks.bank.mockImplementation(async () => ({ balanceVnd: '20000000', treasuryAccountHash: id(account), observedAt: new Date() }));
  });

  it('301 khoản qua 3 chu kỳ: worker start/stop/start, nối lại Mongo và timer tiếp tục đúng mốc', async () => {
    await normal(301);
    startTreasuryReconciliationWorker(); await stopTreasuryReconciliationWorker();
    const first = (await TreasuryIncomingCheckpointModel.findOne({ active: true }).lean())!;
    expect(first).toMatchObject({ phase: 'MINT_COMPLETE', revision: 12, leaseId: null });
    expect(await TreasuryReconciliationSnapshotModel.countDocuments()).toBe(0);
    await mongoose.disconnect(); await mongoose.connect(mongo.getUri());
    await DisbursementMongoModel.updateMany({}, { $set: { amount: 60001 } });
    provider.getBlockNumber.mockResolvedValue(211);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    startTreasuryReconciliationWorker();
    await vi.waitFor(async () => expect(await TreasuryIncomingCheckpointModel.findOne({ runId: first.runId }).lean()).toMatchObject({
      phase: 'PAYOUT', leaseId: null, payout: { pageCount: 12, sourceCount: 300 }
    }), { timeout: 10000 });
    expect(await TreasuryReconciliationSnapshotModel.countDocuments()).toBe(0);
    await vi.advanceTimersByTimeAsync(60000); await stopTreasuryReconciliationWorker();
    expect(mocks.log).not.toHaveBeenCalled();
    expect(await TreasuryIncomingCheckpointModel.findOne({ runId: first.runId }).lean()).toMatchObject({ active: false, closeReason: 'PUBLISHED',
      chain: first.chain, mongo: first.mongo, payout: { sourceCount: 301, pageCount: 14, unfinalizedPayoutsVnd: '18060000' } });
    expect(await TreasuryPayoutCheckpointPageModel.countDocuments()).toBe(14); expect(await TreasuryPayoutSeenSourceModel.countDocuments()).toBe(301);
    expect(mocks.payout).toHaveBeenCalledTimes(301); expect(mocks.bank).toHaveBeenCalledOnce();
    const dto = await getPublicTreasuryReconciliationSnapshot();
    expect(dto).toMatchObject({ status: 'INCOMPLETE', blockNumber: 100, unfinalizedPayoutsVnd: '18060000', differenceVnd: null });
    expect(JSON.stringify(dto)).not.toContain('private'); expect(JSON.stringify(dto)).not.toContain(first.runId);
  }, 30000);

  it('hai cycle cùng tạo chỉ một bên tiến một trang, bên kia IDLE', async () => {
    const results = await Promise.all([advanceTreasuryReconciliationCycle({ maxSteps: 1 }), advanceTreasuryReconciliationCycle({ maxSteps: 1 })]);
    expect(results.map(result => result.status).sort()).toEqual(['IDLE', 'PROGRESSED']);
    expect(await TreasuryIncomingCheckpointModel.countDocuments()).toBe(1);
    expect(await TreasuryIncomingCheckpointModel.findOne({}).lean()).toMatchObject({ revision: 1, leaseId: null });
  });

  it('hết budget sau một trang vẫn commit trang đó rồi dừng mở bước mới', async () => {
    const now = Date.now(); const find = TreasuryMongoSnapshotReader.prototype.find;
    vi.spyOn(TreasuryMongoSnapshotReader.prototype, 'find').mockImplementationOnce(async function (this: TreasuryMongoSnapshotReader, ...args) {
      const result = await find.apply(this, args); vi.spyOn(Date, 'now').mockReturnValue(now + 90001); return result;
    });
    const result = await advanceTreasuryReconciliationCycle();
    expect(result).toEqual({ status: 'PROGRESSED', steps: 1 });
    expect(await TreasuryIncomingCheckpointModel.findOne({}).lean()).toMatchObject({ revision: 1, leaseId: null, incomingPageCount: 1 });
    expect(await TreasuryReconciliationSnapshotModel.countDocuments()).toBe(0);
  });

  it('hết budget trong lúc chọn anchor không mở run mới', async () => {
    const now = Date.now(); provider.getBlockNumber.mockImplementationOnce(async () => {
      vi.spyOn(Date, 'now').mockReturnValue(now + 90001); return 111;
    });
    expect(await advanceTreasuryReconciliationCycle()).toEqual({ status: 'IDLE', steps: 0 });
    expect(await TreasuryIncomingCheckpointModel.countDocuments()).toBe(0);
  });

  it.each(['timeout', 'null_block', 'insufficient_confirmations', 'wrong_deployment', 'wrong_block_number', 'invalid_hash'])('%s không bị suy thành reorg và không đổi mốc run', async failure => {
    const run = await untilPayout(); provider.getBlockNumber.mockResolvedValue(211);
    if (failure === 'null_block') provider.getBlock.mockImplementation(async number => number === 100 ? null : { number, hash: id(`block${number}`), timestamp: blockTime });
    if (failure === 'insufficient_confirmations') provider.getBlockNumber.mockResolvedValue(110);
    if (failure === 'wrong_block_number' || failure === 'invalid_hash') provider.getBlock.mockImplementation(async number => number === 100
      ? { number: failure === 'wrong_block_number' ? 101 : 100, hash: failure === 'invalid_hash' ? 'invalid' : id('changed'), timestamp: blockTime }
      : { number, hash: id(`block${number}`), timestamp: blockTime });
    if (failure === 'wrong_deployment') {
      provider.getBlock.mockImplementation(async number => number === 100 ? { number, hash: id('changed'), timestamp: blockTime } : { number, hash: id(`block${number}`), timestamp: blockTime });
      mocks.context.mockImplementation(async () => provider.getBlock.mock.calls.some(([number]) => number === 100)
        ? { ...context, chainId: 1 } : context);
      provider.getBlock.mockClear();
    }
    if (failure === 'timeout') {
      provider.getBlock.mockImplementation(async number => { if (number === 100) throw new Error('private network timeout'); return { number, hash: id(`block${number}`), timestamp: blockTime }; });
    }
    await expect(advanceTreasuryReconciliationCycle()).rejects.toBeInstanceOf(Error);
    expect(await TreasuryIncomingCheckpointModel.findOne({ runId: run.runId }).lean()).toMatchObject({ active: true, closeReason: null, leaseId: null, chain: run.chain });
    expect(await TreasuryReconciliationSnapshotModel.countDocuments()).toBe(0);
  });

  it('PayOS FAILED vẫn công bố thiếu bằng chứng, không vô hiệu run hoặc suy tiền chưa chi bằng 0', async () => {
    await normal(1); await untilPayout();
    mocks.payout.mockResolvedValue({ found: true, rawPayload: { code: '00', data: { payouts: [{ referenceId: 'normal-1', transactions: [
      { referenceId: 'normal-1', transactionId: 'provider-normal-1', amount: 60000, toBin: '970436', toAccountNumber: 'private-recipient', state: 'FAILED' }
    ] }], pagination: { total: 1, hasMore: false } } } });
    expect(await advanceTreasuryReconciliationCycle()).toMatchObject({ status: 'PUBLISHED' });
    expect(await getPublicTreasuryReconciliationSnapshot()).toMatchObject({ status: 'INCOMPLETE', unfinalizedPayoutsVnd: null,
      issues: expect.arrayContaining(['PAYOUT_STATUS_UNCERTAIN']) });
    expect(await TreasuryIncomingCheckpointModel.findOne({}).lean()).toMatchObject({ closeReason: 'PUBLISHED' });
  });

  it('hash đổi tại đúng block vô hiệu run, giữ trang; chu kỳ sau bắt đầu mốc mới', async () => {
    const run = await untilPayout(); provider.getBlockNumber.mockResolvedValue(211);
    provider.getBlock.mockImplementation(async number => ({ number, hash: number === 100 ? id('reorg100') : id(`block${number}`), timestamp: blockTime }));
    expect(await advanceTreasuryReconciliationCycle()).toMatchObject({ status: 'INVALIDATED' });
    expect(await TreasuryIncomingCheckpointModel.findOne({ runId: run.runId }).lean()).toMatchObject({ active: false, closeReason: 'CHAIN_REORG', chain: run.chain });
    expect(await TreasuryReconciliationSnapshotModel.countDocuments()).toBe(0);
    expect(await advanceTreasuryReconciliationCycle({ maxSteps: 1 })).toMatchObject({ status: 'PROGRESSED' });
    expect(await TreasuryIncomingCheckpointModel.findOne({ active: true }).lean()).toMatchObject({ chain: { blockNumber: 200 }, revision: 1 });
    expect(await TreasuryIncomingCheckpointModel.countDocuments()).toBe(2);
  });

  it.each(['snapshot_too_old', 'plain_code_239', 'snapshot_unavailable'])('lỗi Mongo %s chỉ vô hiệu khi có SnapshotTooOld thật', async kind => {
    const run = await untilPayout();
    const error = kind === 'plain_code_239' ? Object.assign(new Error('RPC error'), { code: 239 })
      : new mongoose.mongo.MongoServerError({ message: kind, code: kind === 'snapshot_too_old' ? 239 : 246 });
    vi.spyOn(TreasuryMongoSnapshotReader.prototype, 'aggregate').mockRejectedValueOnce(error);
    if (kind === 'snapshot_too_old') {
      expect(await advanceTreasuryReconciliationCycle()).toMatchObject({ status: 'INVALIDATED' });
      expect(await TreasuryIncomingCheckpointModel.findOne({ runId: run.runId }).lean()).toMatchObject({ active: false, closeReason: 'MONGO_SNAPSHOT_EXPIRED' });
    } else {
      await expect(advanceTreasuryReconciliationCycle()).rejects.toBe(error);
      expect(await TreasuryIncomingCheckpointModel.findOne({ runId: run.runId }).lean()).toMatchObject({ active: true, closeReason: null, leaseId: null });
      expect(await advanceTreasuryReconciliationCycle()).toMatchObject({ status: 'PUBLISHED' });
    }
  });

  it('đổi cấu hình đóng run cũ sau khi đã nhả lease; không kẹt cursor', async () => {
    const run = await untilPayout(); vi.stubEnv('PAYOS_TRANSFER_API_KEY', 'changed');
    expect(await advanceTreasuryReconciliationCycle()).toEqual({ status: 'IDLE', steps: 0 });
    expect(await TreasuryIncomingCheckpointModel.findOne({ runId: run.runId }).lean()).toMatchObject({ active: false, closeReason: 'CONFIGURATION_CHANGED' });
    expect(await advanceTreasuryReconciliationCycle({ maxSteps: 1 })).toMatchObject({ status: 'PROGRESSED' });
    expect(await TreasuryIncomingCheckpointModel.countDocuments()).toBe(2);
  });

  it.each([{ maxSteps: 0 }, { maxSteps: 13 }, { budgetMs: 0 }, { budgetMs: 90001 }])('giới hạn %j bị chặn trước RPC', async options => {
    await expect(advanceTreasuryReconciliationCycle(options)).rejects.toMatchObject({ errorCode: 'VALIDATION_ERROR' });
    expect(mocks.context).not.toHaveBeenCalled();
  });
});
