import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { Interface, id } from 'ethers';
const transport = vi.hoisted(() => ({ context: vi.fn(), contract: vi.fn() }));
vi.mock('../../services/emergencyChain.service', () => ({ getEmergencyChainContext: transport.context }));
vi.mock('ethers', async importOriginal => ({ ...await importOriginal<typeof import('ethers')>(),
  Contract: function (address: string) { return transport.contract(address); } }));
import { DaoFundingModel } from '../../models/daoFundingModel';
import { DaoTreasuryLedgerModel } from '../../models/daoTreasuryLedgerModel';
import { OperatingFundingModel } from '../../models/operatingFundingModel';
import { DepositTransactionModel } from '../../models/depositModel';
import { GuestDepositTransactionModel } from '../../models/guestDepositModel';
import { GuestPayosDonationModel } from '../../models/guestPayosDonationModel';
import { TreasuryPaymentEvidenceModel } from '../../models/treasuryPaymentEvidenceModel';
import { TreasuryIncomingCheckpointModel, TreasuryIncomingCheckpointPageModel } from '../../models/treasuryReconciliationCheckpointModel';
import { createTreasuryIncomingCheckpoint, claimTreasuryCheckpointLease, releaseTreasuryCheckpointLease,
  advanceTreasuryIncomingCheckpoint, getTreasuryIncomingCheckpoint, type TreasuryCheckpointLease } from '../../services/treasuryIncomingCheckpoint.service';
import { advanceTreasuryMintCheckpoint } from '../../services/treasuryMintCheckpoint.service';
import type { TreasuryChainAnchor } from '../../services/treasuryChainSnapshot.service';

let mongo: MongoMemoryReplSet;
const account = 'mint-checkpoint-bank'; const checksum = 'mint-checkpoint-test-key';
const chain: TreasuryChainAnchor = { chainId: 80002, vaultAddress: '0x1111111111111111111111111111111111111111',
  tokenAddress: '0x2222222222222222222222222222222222222222', executorAddress: '0x3333333333333333333333333333333333333333', blockNumber: 100, blockHash: id('block100') };
const wallet = '0x4444444444444444444444444444444444444444';
const events = new Interface(['event MintedByBackend(address indexed receiver,uint256 amount,string orderCode)']);
const token = { decimals: vi.fn(), totalSupply: vi.fn(), isProcessedOrderCode: vi.fn() };
const vault = { vaultBalance: vi.fn() }; const binding = { charityToken: vi.fn() };
const provider = { getBlockNumber: vi.fn(), getBlock: vi.fn(), getTransactionReceipt: vi.fn() };
const models = [DaoFundingModel, DaoTreasuryLedgerModel, OperatingFundingModel, DepositTransactionModel, GuestDepositTransactionModel,
  GuestPayosDonationModel, TreasuryPaymentEvidenceModel, TreasuryIncomingCheckpointModel, TreasuryIncomingCheckpointPageModel];

/** Proof HMAC thật và receipt ABI thật; chỉ transport RPC được thay để kiểm từng tình huống chain. */
async function seed(count: number, amount = 1000) {
  if (!count) return;
  const receivedAt = new Date(Date.now() - 1000);
  const proofs = Array.from({ length: count }, (_, index) => {
    const data = { orderCode: 10000 + index, amount, code: '00', currency: 'VND', accountNumber: account, reference: `BANK-${index}` };
    const canonical = Object.entries(data).sort(([a], [b]) => a.localeCompare(b));
    const signature = createHmac('sha256', checksum).update(canonical.map(([name, value]) => `${name}=${String(value)}`).join('&')).digest('hex');
    return { sourceKey: id(JSON.stringify(['PAYOS', account, data.reference])), flow: 'ACCOUNT_DEPOSIT', sourceId: `source-${index}`,
      orderCode: String(data.orderCode), amountVnd: String(amount), treasuryAccountHash: id(account), evidenceHash: id(JSON.stringify(canonical)), receivedAt, proof: { data, signature } };
  });
  await TreasuryPaymentEvidenceModel.insertMany(proofs);
  await DepositTransactionModel.collection.insertMany(proofs.map((proof, index) => ({ id: proof.sourceId, orderCode: proof.orderCode, amountVnd: amount,
    tokenAmount: amount, walletAddress: wallet, createdAt: receivedAt, paymentConfirmedAt: receivedAt, status: 'PAYMENT_CONFIRMED', onChainTransactionHash: id(`mint-${index}`) })));
}

/** Hoàn tất nguồn vào bằng service thật để pha mint không nhận trang giả từ test. */
async function prepare(count = 30, amount = 1000) {
  await seed(count, amount); const run = await createTreasuryIncomingCheckpoint(chain);
  const lease = (await claimTreasuryCheckpointLease(run.runId))!;
  for (let index = 0; index < 30; index += 1) {
    const result = await advanceTreasuryIncomingCheckpoint(lease);
    if (result.phase === 'INCOMING_COMPLETE') return { run: result, lease };
  }
  throw new Error('Nguồn không hoàn tất trong fixture.');
}

/** Giới hạn số bước để lỗi cursor không tạo test treo. */
async function finish(lease: TreasuryCheckpointLease) {
  for (let index = 0; index < 40; index += 1) {
    const result = await advanceTreasuryMintCheckpoint(JSON.parse(JSON.stringify(lease)));
    if (result.phase === 'MINT_COMPLETE') return result;
  }
  throw new Error('Mint không hoàn tất trong fixture.');
}

describe('G4 checkpoint mint cùng block qua nhiều nhóm và lần chạy', () => {
  beforeAll(async () => {
    mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } }); await mongoose.connect(mongo.getUri());
    await Promise.all(models.map(model => model.init()));
  });
  afterAll(async () => { vi.unstubAllEnvs(); await mongoose.disconnect(); await mongo.stop(); });
  beforeEach(async () => {
    vi.restoreAllMocks(); vi.resetAllMocks(); vi.unstubAllEnvs();
    vi.stubEnv('PAYOS_TREASURY_ACCOUNT_NUMBER', account); vi.stubEnv('PAYOS_CHECKSUM_KEY', checksum);
    vi.stubEnv('BLOCKCHAIN_CHAIN_ID', String(chain.chainId)); vi.stubEnv('EMERGENCY_RESERVE_VAULT_ADDRESS', chain.vaultAddress);
    vi.stubEnv('CHARITY_TOKEN_CONTRACT_ADDRESS', chain.tokenAddress); vi.stubEnv('DISBURSEMENT_EXECUTOR_ADDRESS', chain.executorAddress);
    await Promise.all(models.map(model => model.deleteMany({})));
    transport.context.mockResolvedValue({ chainId: chain.chainId, vaultAddress: chain.vaultAddress, confirmations: 12, executor: { target: chain.executorAddress }, provider });
    transport.contract.mockImplementation(address => address === chain.tokenAddress ? token : address === chain.vaultAddress ? vault : binding);
    binding.charityToken.mockResolvedValue(chain.tokenAddress); token.decimals.mockResolvedValue(0n); token.totalSupply.mockResolvedValue(10000n);
    vault.vaultBalance.mockResolvedValue(500000n); token.isProcessedOrderCode.mockResolvedValue(false);
    provider.getBlockNumber.mockResolvedValue(111); provider.getBlock.mockImplementation(async (number: number) => ({ hash: id(`block${number}`), timestamp: 1790550000 }));
    provider.getTransactionReceipt.mockResolvedValue(null);
  });

  it('251 nguồn, 10 đã mint: chia nhóm 25, nối lại Mongo/lease/head mới giữ block 100 và tổng đúng', async () => {
    const { run, lease } = await prepare(251);
    const mintedOrders = new Set(Array.from({ length: 10 }, (_, index) => id(String(10000 + index))));
    token.isProcessedOrderCode.mockImplementation(async (order: string) => mintedOrders.has(order));
    provider.getTransactionReceipt.mockImplementation(async (hash: string) => {
      const index = Array.from({ length: 10 }, (_, i) => i).find(i => id(`mint-${i}`) === hash)!;
      return { hash, status: 1, blockNumber: 98, blockHash: id('block98'), logs: [{ address: chain.tokenAddress,
        ...events.encodeEventLog(events.getEvent('MintedByBackend')!, [wallet, 1000n, String(10000 + index)]) }] };
    });
    const first = await advanceTreasuryMintCheckpoint(lease);
    expect(first).toMatchObject({ phase: 'MINT', mint: { pageOrdinal: 0, offset: 25, dctSupplyVnd: '10000' } });
    expect(token.isProcessedOrderCode).toHaveBeenCalledTimes(25);
    await releaseTreasuryCheckpointLease(lease); await mongoose.disconnect(); await mongoose.connect(mongo.getUri());
    provider.getBlockNumber.mockResolvedValue(200);
    const resumed = (await claimTreasuryCheckpointLease(run.runId))!;
    const completed = await finish(resumed);
    expect(completed).toMatchObject({ phase: 'MINT_COMPLETE', sourceCount: 251, incomingPageCount: run.incomingPageCount,
      mint: { pageOrdinal: run.incomingPageCount, offset: 0, unmintedDepositsVnd: '241000', dctSupplyVnd: '10000', vaultLimitVnd: '500000', issues: [] } });
    expect(token.isProcessedOrderCode).toHaveBeenCalledTimes(251);
    expect(token.isProcessedOrderCode.mock.calls.every(call => call[1].blockTag === 100)).toBe(true);
    const stored = await TreasuryIncomingCheckpointPageModel.find({ runId: run.runId }).lean();
    expect(stored.flatMap(page => page.mintChecks).reduce((sum, check) => sum + check.count, 0)).toBe(251);
    expect(stored.every(page => page.mintChecks.length <= 10)).toBe(true);
    const revision = completed.revision; await advanceTreasuryMintCheckpoint(resumed); await advanceTreasuryIncomingCheckpoint(resumed);
    expect((await getTreasuryIncomingCheckpoint(run.runId)).revision).toBe(revision);
  });

  it('không có nguồn vẫn kiểm chain và hoàn tất các trang rỗng, tiền chưa mint bằng 0', async () => {
    const { lease } = await prepare(0);
    expect(await finish(lease)).toMatchObject({ phase: 'MINT_COMPLETE', mint: { unmintedDepositsVnd: '0', dctSupplyVnd: '10000' } });
    expect(token.isProcessedOrderCode).not.toHaveBeenCalled(); expect(token.totalSupply).toHaveBeenCalled();
  });

  it('chưa quét đủ nguồn không được chạy mint', async () => {
    const run = await createTreasuryIncomingCheckpoint(chain); const lease = (await claimTreasuryCheckpointLease(run.runId))!;
    await expect(advanceTreasuryMintCheckpoint(lease)).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
    expect(transport.context).not.toHaveBeenCalled();
  });

  it.each(['rpc', 'reorg', 'confirmations', 'deadline'])('%s không tiến cursor hoặc ghi tổng một phần', async failure => {
    const { run, lease } = await prepare();
    if (failure === 'rpc') token.isProcessedOrderCode.mockRejectedValue(new Error('RPC unavailable'));
    if (failure === 'reorg') provider.getBlock.mockResolvedValue({ hash: id('other-fork'), timestamp: 1790550000 });
    if (failure === 'confirmations') provider.getBlockNumber.mockResolvedValue(100);
    const deadline = Date.now() + 10000;
    let restoreClock = () => {};
    if (failure === 'deadline') {
      const clock = vi.spyOn(Date, 'now');
      restoreClock = () => { clock.mockRestore(); };
      token.isProcessedOrderCode.mockImplementation(async () => { clock.mockReturnValue(deadline + 1); return false; });
    }
    await expect(advanceTreasuryMintCheckpoint(lease, deadline)).rejects.toBeInstanceOf(Error);
    expect(await getTreasuryIncomingCheckpoint(run.runId)).toMatchObject({ phase: 'INCOMING_COMPLETE', revision: run.revision, mint: { offset: 0, unmintedDepositsVnd: '0' } });
    expect((await TreasuryIncomingCheckpointPageModel.findOne({ runId: run.runId, ordinal: 0 }).lean()).mintChecks).toEqual([]);
    restoreClock(); token.isProcessedOrderCode.mockResolvedValue(false); provider.getBlockNumber.mockResolvedValue(111);
    provider.getBlock.mockImplementation(async (number: number) => ({ hash: id(`block${number}`), timestamp: 1790550000 }));
    expect(await finish(lease)).toMatchObject({ mint: { unmintedDepositsVnd: '30000', issues: [] } });
  });

  it('lỗi ghi kết quả nhóm rollback tổng và cursor, retry không cộng đôi', async () => {
    const { run, lease } = await prepare();
    vi.spyOn(TreasuryIncomingCheckpointPageModel, 'updateOne').mockImplementationOnce(() => { throw new Error('simulated crash'); });
    await expect(advanceTreasuryMintCheckpoint(lease)).rejects.toThrow('simulated crash');
    expect(await getTreasuryIncomingCheckpoint(run.runId)).toMatchObject({ revision: run.revision, mint: { offset: 0, unmintedDepositsVnd: '0' } });
    expect(await finish(lease)).toMatchObject({ mint: { unmintedDepositsVnd: '30000' } });
  });

  it('hai lời gọi cùng revision chỉ cộng một nhóm', async () => {
    const { run, lease } = await prepare();
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; }); let arrivals = 0;
    token.totalSupply.mockImplementation(async () => { arrivals += 1; if (arrivals === 2) release(); await gate; return 10000n; });
    const results = await Promise.allSettled([advanceTreasuryMintCheckpoint(lease), advanceTreasuryMintCheckpoint(lease)]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(await getTreasuryIncomingCheckpoint(run.runId)).toMatchObject({ revision: run.revision + 1, mint: { offset: 25, unmintedDepositsVnd: '25000' } });
    expect((await TreasuryIncomingCheckpointPageModel.findOne({ runId: run.runId, ordinal: 0 }).lean()).mintChecks).toHaveLength(1);
  });

  it('receipt chưa xác minh ở nhóm trước giữ tổng null sau các nhóm sạch', async () => {
    const { lease } = await prepare();
    token.isProcessedOrderCode.mockResolvedValueOnce(true);
    expect(await advanceTreasuryMintCheckpoint(lease)).toMatchObject({ mint: { unmintedDepositsVnd: null, issues: ['MINT_RECEIPT_UNVERIFIED'] } });
    expect(await finish(lease)).toMatchObject({ mint: { unmintedDepositsVnd: null, issues: ['MINT_RECEIPT_UNVERIFIED'] } });
  });

  it('nguồn vào thiếu proof không được kết luận tiền chưa mint đầy đủ', async () => {
    await DepositTransactionModel.collection.insertOne({ id: 'legacy', orderCode: '80000', status: 'PAYMENT_CONFIRMED', createdAt: new Date(Date.now() - 1000) });
    const { lease } = await prepare(1);
    expect(await finish(lease)).toMatchObject({ issues: ['LEGACY_PROOF_MISSING'], mint: { unmintedDepositsVnd: null } });
  });

  it.each(['supply', 'limit', 'timestamp'])('cùng block nhưng %s đổi không cộng thêm nhóm', async field => {
    const { run, lease } = await prepare(); await advanceTreasuryMintCheckpoint(lease);
    if (field === 'supply') token.totalSupply.mockResolvedValue(20000n);
    if (field === 'limit') vault.vaultBalance.mockResolvedValue(600000n);
    if (field === 'timestamp') provider.getBlock.mockImplementation(async (number: number) => ({ hash: id(`block${number}`), timestamp: 1790550001 }));
    await expect(advanceTreasuryMintCheckpoint(lease)).rejects.toMatchObject({ errorCode: 'CHAIN_UNCONFIRMED' });
    expect(await getTreasuryIncomingCheckpoint(run.runId)).toMatchObject({ mint: { offset: 25, unmintedDepositsVnd: '25000' } });
  });

  it('mất lease trong RPC không được commit nhóm', async () => {
    const { run, lease } = await prepare();
    token.totalSupply.mockImplementationOnce(async () => {
      await TreasuryIncomingCheckpointModel.updateOne({ runId: run.runId }, { $set: { leaseExpiresAt: new Date(0) } });
      await claimTreasuryCheckpointLease(run.runId); return 10000n;
    });
    await expect(advanceTreasuryMintCheckpoint(lease)).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(await getTreasuryIncomingCheckpoint(run.runId)).toMatchObject({ revision: run.revision, mint: { offset: 0 } });
  });

  it('trang bị sửa khi đang đọc RPC làm rollback checkpoint', async () => {
    const { run, lease } = await prepare();
    token.totalSupply.mockImplementationOnce(async () => {
      await TreasuryIncomingCheckpointPageModel.collection.updateOne({ runId: run.runId, ordinal: 0 }, { $set: { 'result.mintSources.0.amountVnd': '9999' } }); return 10000n;
    });
    await expect(advanceTreasuryMintCheckpoint(lease)).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(await getTreasuryIncomingCheckpoint(run.runId)).toMatchObject({ revision: run.revision, mint: { offset: 0 } });
  });

  it('tổng vượt Number.MAX_SAFE_INTEGER vẫn giữ nguyên VNĐ qua lưu/đọc checkpoint', async () => {
    const { lease } = await prepare(3, Number.MAX_SAFE_INTEGER);
    expect(await finish(lease)).toMatchObject({ mint: { unmintedDepositsVnd: '27021597764222973' } });
  });

  it.each(['old_holder', 'expired'])('lease %s không được ghi nhóm mint', async failure => {
    const { run, lease } = await prepare();
    await TreasuryIncomingCheckpointModel.updateOne({ runId: run.runId }, { $set: { leaseExpiresAt: new Date(0) } });
    if (failure === 'old_holder') await claimTreasuryCheckpointLease(run.runId);
    await expect(advanceTreasuryMintCheckpoint(lease)).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(await getTreasuryIncomingCheckpoint(run.runId)).toMatchObject({ revision: run.revision, mint: { offset: 0 } });
  });

  it('deadline đã hết bị chặn trước RPC, không làm thay đổi run', async () => {
    const { run, lease } = await prepare(0);
    await expect(advanceTreasuryMintCheckpoint(lease, Date.now() - 1)).rejects.toMatchObject({ errorCode: 'TRANSACTION_TIMEOUT' });
    expect(transport.context).not.toHaveBeenCalled();
    expect((await getTreasuryIncomingCheckpoint(run.runId)).revision).toBe(run.revision);
  });

  it.each(['missing', 'count', 'offset', 'checks'])('trang/tiến độ %s sai bị chặn trước RPC', async failure => {
    const { run, lease } = await prepare();
    if (failure === 'missing') await TreasuryIncomingCheckpointPageModel.deleteOne({ runId: run.runId, ordinal: 0 });
    if (failure === 'count') await TreasuryIncomingCheckpointModel.updateOne({ runId: run.runId }, { $set: { incomingPageCount: 0 } });
    if (failure === 'offset') await TreasuryIncomingCheckpointModel.updateOne({ runId: run.runId }, { $set: { 'mint.offset': 1 } });
    if (failure === 'checks') await TreasuryIncomingCheckpointPageModel.collection.updateOne({ runId: run.runId, ordinal: 0 }, { $set: { mintChecks: [{ offset: 0, count: 25 }] } });
    await expect(advanceTreasuryMintCheckpoint(lease)).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
    expect(transport.context).not.toHaveBeenCalled();
  });
});
