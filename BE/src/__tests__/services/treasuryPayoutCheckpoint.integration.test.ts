import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { id } from 'ethers';
const mocks = vi.hoisted(() => ({ context: vi.fn(), contract: vi.fn(), payout: vi.fn() }));
vi.mock('../../services/emergencyChain.service', () => ({ getEmergencyChainContext: mocks.context }));
vi.mock('../../services/payosService', async importOriginal => ({ ...await importOriginal<typeof import('../../services/payosService')>(), getPayosTransferStatusByReferenceId: mocks.payout }));
vi.mock('ethers', async importOriginal => ({ ...await importOriginal<typeof import('ethers')>(),
  Contract: function (address: string) { return mocks.contract(address); } }));
import { DisbursementMongoModel } from '../../models/disbursementModel';
import { EmergencyDisbursementMongoModel } from '../../models/emergencyDisbursementModel';
import { bindEmergencyExecution, claimEmergencyPayout, updateEmergencyExecution } from '../../models/emergencyExecutionModel';
import { createEmergencyVendor } from '../../models/emergencyVendorModel';
import { emergencyVendorCommitment } from '../../utils/emergencyEvidenceCommitment';
import { TreasuryIncomingCheckpointModel, TreasuryPayoutCheckpointPageModel, TreasuryPayoutSeenSourceModel } from '../../models/treasuryReconciliationCheckpointModel';
import { createTreasuryIncomingCheckpoint, getTreasuryIncomingCheckpoint, claimTreasuryCheckpointLease, releaseTreasuryCheckpointLease,
  advanceTreasuryIncomingCheckpoint, type TreasuryCheckpointLease } from '../../services/treasuryIncomingCheckpoint.service';
import { advanceTreasuryMintCheckpoint } from '../../services/treasuryMintCheckpoint.service';
import { advanceTreasuryPayoutCheckpoint } from '../../services/treasuryPayoutCheckpoint.service';
import { TreasuryMongoSnapshotReader } from '../../services/treasuryMongoSnapshot.service';
import type { TreasuryChainAnchor } from '../../services/treasuryChainSnapshot.service';

let mongo: MongoMemoryReplSet;
const account = 'private-treasury';
const wallet = '0x4444444444444444444444444444444444444444';
const chain: TreasuryChainAnchor = { chainId: 80002, vaultAddress: '0x1111111111111111111111111111111111111111',
  tokenAddress: '0x2222222222222222222222222222222222222222', executorAddress: '0x3333333333333333333333333333333333333333', blockNumber: 100, blockHash: id('block100') };
const token = { decimals: vi.fn(), totalSupply: vi.fn(), isProcessedOrderCode: vi.fn() };
const executor = { target: chain.executorAddress, getAddress: vi.fn(), charityToken: vi.fn(), getRequest: vi.fn() };
const vault = { vaultBalance: vi.fn(), getRequest: vi.fn() };
const provider = { getBlockNumber: vi.fn(), getBlock: vi.fn(), getTransactionReceipt: vi.fn() };
const context = { chainId: chain.chainId, vaultAddress: chain.vaultAddress, confirmations: 12, executor, vault, provider };

/** PayOS tuple thật của bộ kiểm nội bộ; chỉ transport GET được thay. */
function payout(referenceId: string, transactionId = `provider-${referenceId}`, state = 'SUCCEEDED', amount = 60000) {
  return { found: true, rawPayload: { code: '00', data: { payouts: [{ referenceId, transactions: [
    { referenceId, transactionId, amount, toBin: '970436', toAccountNumber: 'private-recipient', state }
  ] }], pagination: { total: 1, hasMore: false } } } };
}
async function normal(count: number, amount = 60000) {
  if (!count) return;
  await DisbursementMongoModel.collection.insertMany(Array.from({ length: count }, (_, index) => ({ requestId: `normal-${index + 1}`,
    chainId: chain.chainId, executorAddress: chain.executorAddress, onChainRequestId: index + 1, onChainProjectId: 7,
    beneficiaryWalletAddress: wallet, beneficiaryBankAccount: { bankName: 'VIETCOMBANK', bankAccountNumber: 'private-recipient' },
    amount, status: 'EXECUTING', payosTransferAttemptCount: 1, transferIdempotencyKey: `normal-${index + 1}` })));
}
async function emergency() {
  const vendor = await createEmergencyVendor({ vendorId: 'vendor', legalName: 'Vendor', taxIdentificationNumber: 'tax-id', bankCode: '970436',
    bankAccountNumber: 'private-recipient', accountHolderName: 'Holder', vendorType: 'supplier', verifiedBy: 'regulatory', verifiedAt: new Date(), isActive: true });
  const vendorRef = emergencyVendorCommitment('emergency-1', vendor);
  await EmergencyDisbursementMongoModel.collection.insertOne({ emergencyRequestId: 'emergency-1', vndmsAttestationId: 'attestation-1', projectId: '7', amount: 60000, vendorId: 'vendor' });
  await bindEmergencyExecution({ emergencyRequestId: 'emergency-1', chainId: chain.chainId, vaultAddress: chain.vaultAddress, onChainRequestId: '1', vendorRef, creationTransactionHash: id('create') });
  await updateEmergencyExecution('emergency-1', { approvalTransactionHash: id('approve') }); await claimEmergencyPayout('emergency-1');
  vault.getRequest.mockResolvedValue({ exists: true, projectId: 7n, amount: 60000n, vendorRef, executed: false, approved: true });
}

/** Đi qua cả hai pha trước bằng service thật, không sửa phase để bỏ điều kiện kiểm chứng. */
async function prepare(count = 30, amount = 60000) {
  await normal(count, amount); const created = await createTreasuryIncomingCheckpoint(chain); const lease = (await claimTreasuryCheckpointLease(created.runId))!;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const run = await getTreasuryIncomingCheckpoint(created.runId);
    if (run.phase === 'MINT_COMPLETE') return { run, lease };
    if (run.phase === 'INCOMING') await advanceTreasuryIncomingCheckpoint(lease);
    else await advanceTreasuryMintCheckpoint(lease);
  }
  throw new Error('Các pha trước không hoàn tất trong fixture.');
}
async function finish(lease: TreasuryCheckpointLease) {
  for (let attempt = 0; attempt < 15; attempt += 1) {
    const run = await advanceTreasuryPayoutCheckpoint(JSON.parse(JSON.stringify(lease)));
    if (run.phase === 'PAYOUT_COMPLETE') return run;
  }
  throw new Error('Tiền ra không hoàn tất trong fixture.');
}

describe('G4 checkpoint tiền ra commit cùng tổng/cursor/mã ngân hàng', () => {
  beforeAll(async () => {
    mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } }); await mongoose.connect(mongo.getUri());
    await Promise.all(Object.values(mongoose.models).map(model => model.init()));
  });
  afterAll(async () => { vi.unstubAllEnvs(); await mongoose.disconnect(); await mongo.stop(); });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
  beforeEach(async () => {
    vi.resetAllMocks();
    vi.stubEnv('PAYOS_TREASURY_ACCOUNT_NUMBER', account); vi.stubEnv('PAYOS_CHECKSUM_KEY', 'checkpoint-test-key');
    vi.stubEnv('BLOCKCHAIN_CHAIN_ID', String(chain.chainId)); vi.stubEnv('EMERGENCY_RESERVE_VAULT_ADDRESS', chain.vaultAddress);
    vi.stubEnv('CHARITY_TOKEN_CONTRACT_ADDRESS', chain.tokenAddress); vi.stubEnv('DISBURSEMENT_EXECUTOR_ADDRESS', chain.executorAddress);
    await Promise.all(Object.values(mongoose.models).map(model => model.deleteMany({})));
    mocks.context.mockResolvedValue(context);
    mocks.contract.mockImplementation(address => address === chain.tokenAddress ? token : address === chain.vaultAddress ? vault : executor);
    executor.getAddress.mockResolvedValue(chain.executorAddress); executor.charityToken.mockResolvedValue(chain.tokenAddress);
    executor.getRequest.mockResolvedValue({ exists: true, projectId: 7n, amount: 60000n, beneficiaryAddress: wallet, status: 2n, executedAt: 0n });
    token.decimals.mockResolvedValue(0n); token.totalSupply.mockResolvedValue(100000n); token.isProcessedOrderCode.mockResolvedValue(false);
    vault.vaultBalance.mockResolvedValue(500000n); provider.getBlockNumber.mockResolvedValue(111);
    provider.getBlock.mockImplementation(async (number: number) => ({ hash: id(`block${number}`), timestamp: 1790550000 }));
    mocks.payout.mockImplementation(async reference => payout(reference));
  });

  it('61 khoản, 5 đã finalize: nối lại Mongo/lease giữ mốc cũ và không cộng lại trang trước', async () => {
    const { run, lease } = await prepare(61);
    executor.getRequest.mockImplementation(async requestId => ({ exists: true, projectId: 7n, amount: 60000n, beneficiaryAddress: wallet,
      status: requestId <= 5 ? 4n : 2n, executedAt: requestId <= 5 ? 100n : 0n }));
    expect(await advanceTreasuryPayoutCheckpoint(lease)).toMatchObject({ phase: 'PAYOUT', payout: { pageCount: 1, sourceCount: 25, unfinalizedPayoutsVnd: '1200000' } });
    await releaseTreasuryCheckpointLease(lease); await mongoose.disconnect(); await mongoose.connect(mongo.getUri());
    await DisbursementMongoModel.updateMany({}, { $set: { amount: 60001 } });
    const resumed = (await claimTreasuryCheckpointLease(run.runId))!;
    const completed = await finish(resumed);
    expect(completed).toMatchObject({ phase: 'PAYOUT_COMPLETE', payout: { sourceCount: 61, scannedCount: 61, pageCount: 4, unfinalizedPayoutsVnd: '3360000', issues: [] } });
    expect(completed.payout.observedFromAt!.getTime()).toBeLessThanOrEqual(completed.payout.observedToAt!.getTime());
    expect(await TreasuryPayoutSeenSourceModel.countDocuments({ runId: run.runId })).toBe(61);
    const pages = await TreasuryPayoutCheckpointPageModel.find({ runId: run.runId }).sort({ ordinal: 1 }).lean();
    expect(pages.map(page => page.ordinal)).toEqual([0, 1, 2, 3]); expect(pages.every(page => page.result.transfers.length <= 25)).toBe(true);
    expect(JSON.stringify(pages)).not.toContain('private'); expect(JSON.stringify(pages)).not.toContain('provider-normal');
    const calls = mocks.payout.mock.calls.length;
    await advanceTreasuryIncomingCheckpoint(resumed); await advanceTreasuryMintCheckpoint(resumed); await advanceTreasuryPayoutCheckpoint(resumed);
    expect((await getTreasuryIncomingCheckpoint(run.runId)).revision).toBe(completed.revision); expect(mocks.payout).toHaveBeenCalledTimes(calls);
  });

  it.each(['same_page', 'next_page', 'cross_flow'])('trùng provider %s giữ tổng null và không ghi đè nguồn đã nhận', async kind => {
    if (kind === 'cross_flow') await emergency();
    const { run, lease } = await prepare(kind === 'next_page' ? 26 : kind === 'same_page' ? 2 : 1);
    mocks.payout.mockImplementation(async reference => payout(reference,
      ['normal-1', kind === 'next_page' ? 'normal-26' : kind === 'same_page' ? 'normal-2' : 'CERF-emergency-1'].includes(reference) ? 'duplicated-bank-id' : `bank-${reference}`));
    if (kind === 'cross_flow') executor.getRequest.mockResolvedValue({ exists: true, projectId: 7n, amount: 60000n, beneficiaryAddress: wallet, status: 4n, executedAt: 100n });
    const first = await advanceTreasuryPayoutCheckpoint(lease);
    const key = id(JSON.stringify(['PAYOS', id(account), 'duplicated-bank-id']));
    const original = await TreasuryPayoutSeenSourceModel.findOne({ runId: run.runId, providerKey: key }).lean();
    const completed = first.phase === 'PAYOUT_COMPLETE' ? first : await finish(lease);
    expect(completed).toMatchObject({ phase: 'PAYOUT_COMPLETE', payout: { unfinalizedPayoutsVnd: null, issues: ['PAYOUT_DUPLICATE_SOURCE'] } });
    expect(await TreasuryPayoutSeenSourceModel.findOne({ runId: run.runId, providerKey: key }).lean()).toEqual(original);
    expect(await TreasuryPayoutSeenSourceModel.countDocuments({ runId: run.runId, providerKey: key })).toBe(1);
  });

  it.each(['source_insert', 'page_insert'])('lỗi %s rollback cả tổng/cursor, mã đã nhận và trang; retry không cộng đôi', async failure => {
    const { run, lease } = await prepare();
    if (failure === 'source_insert') vi.spyOn(TreasuryPayoutSeenSourceModel, 'insertMany').mockImplementationOnce(() => { throw new Error('simulated crash'); });
    else vi.spyOn(TreasuryPayoutCheckpointPageModel, 'create').mockImplementationOnce(() => { throw new Error('simulated crash'); });
    await expect(advanceTreasuryPayoutCheckpoint(lease)).rejects.toThrow('simulated crash');
    expect(await getTreasuryIncomingCheckpoint(run.runId)).toMatchObject({ revision: run.revision, phase: 'MINT_COMPLETE', payout: { pageCount: 0, cursor: null, unfinalizedPayoutsVnd: '0' } });
    expect(await TreasuryPayoutSeenSourceModel.countDocuments()).toBe(0); expect(await TreasuryPayoutCheckpointPageModel.countDocuments()).toBe(0);
    expect(await finish(lease)).toMatchObject({ payout: { sourceCount: 30, unfinalizedPayoutsVnd: '1800000', issues: [] } });
    expect(await TreasuryPayoutSeenSourceModel.countDocuments()).toBe(30);
  });

  it('hai lần xử lý cùng revision chỉ commit một trang', async () => {
    const { run, lease } = await prepare();
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; }); let arrivals = 0;
    mocks.context.mockImplementation(async () => { arrivals += 1; if (arrivals === 2) release(); await gate; return context; });
    const results = await Promise.allSettled([advanceTreasuryPayoutCheckpoint(lease), advanceTreasuryPayoutCheckpoint(lease)]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(await getTreasuryIncomingCheckpoint(run.runId)).toMatchObject({ revision: run.revision + 1, payout: { pageCount: 1, sourceCount: 25, unfinalizedPayoutsVnd: '1500000' } });
    expect(await TreasuryPayoutSeenSourceModel.countDocuments()).toBe(25); expect(await TreasuryPayoutCheckpointPageModel.countDocuments()).toBe(1);
  });

  it('mất lease khi GET provider không commit dữ liệu cho holder cũ', async () => {
    const { run, lease } = await prepare();
    mocks.payout.mockImplementationOnce(async reference => {
      await TreasuryIncomingCheckpointModel.updateOne({ runId: run.runId }, { $set: { leaseExpiresAt: new Date(0) } });
      await claimTreasuryCheckpointLease(run.runId); return payout(reference);
    });
    await expect(advanceTreasuryPayoutCheckpoint(lease)).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(await getTreasuryIncomingCheckpoint(run.runId)).toMatchObject({ revision: run.revision, payout: { pageCount: 0 } });
    expect(await TreasuryPayoutSeenSourceModel.countDocuments()).toBe(0);
  });

  it('deadline giữa trang không nhận mã provider hoặc tăng cursor; retry đọc đủ trang', async () => {
    const { run, lease } = await prepare(); const deadline = Date.now() + 10000; const clock = vi.spyOn(Date, 'now');
    mocks.payout.mockImplementation(async reference => { clock.mockReturnValue(deadline + 1); return payout(reference); });
    try { await expect(advanceTreasuryPayoutCheckpoint(lease, deadline)).rejects.toMatchObject({ errorCode: 'TRANSACTION_TIMEOUT' }); }
    finally { clock.mockRestore(); }
    expect(await getTreasuryIncomingCheckpoint(run.runId)).toMatchObject({ revision: run.revision, payout: { pageCount: 0 } });
    expect(await TreasuryPayoutSeenSourceModel.countDocuments()).toBe(0);
    mocks.payout.mockImplementation(async reference => payout(reference));
    expect(await finish(lease)).toMatchObject({ payout: { unfinalizedPayoutsVnd: '1800000', issues: [] } });
  });

  it('FAILED không được suy thành chưa chi; issue giữ qua trang sạch phía sau', async () => {
    const { lease } = await prepare(26);
    mocks.payout.mockImplementationOnce(async reference => payout(reference, 'failed-id', 'FAILED'));
    expect(await finish(lease)).toMatchObject({ phase: 'PAYOUT_COMPLETE', payout: { sourceCount: 26, unfinalizedPayoutsVnd: null, issues: ['PAYOUT_STATUS_UNCERTAIN'] } });
    expect(await TreasuryPayoutSeenSourceModel.countDocuments()).toBe(25);
  });

  it.each(['PAYOS_TRANSFER_API_KEY', 'PAYOS_TREASURY_ACCOUNT_NUMBER'])('đổi %s giữa trang không ghép cấu hình mới', async name => {
    const { run, lease } = await prepare(); const first = await advanceTreasuryPayoutCheckpoint(lease);
    vi.stubEnv(name, 'changed');
    await expect(advanceTreasuryPayoutCheckpoint(lease)).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
    expect(await TreasuryIncomingCheckpointModel.findOne({ runId: run.runId }).lean()).toMatchObject({ revision: first.revision, payout: { pageCount: 1 } });
    expect(await TreasuryPayoutSeenSourceModel.countDocuments()).toBe(25);
  });

  it('lịch sử Mongo hết hạn không thay mốc hoặc tạo một trang rỗng thay thế', async () => {
    const { run, lease } = await prepare();
    vi.spyOn(TreasuryMongoSnapshotReader.prototype, 'aggregate').mockRejectedValueOnce(Object.assign(new Error('SnapshotTooOld'), { code: 239 }));
    await expect(advanceTreasuryPayoutCheckpoint(lease)).rejects.toMatchObject({ code: 239 });
    expect(await getTreasuryIncomingCheckpoint(run.runId)).toMatchObject({ revision: run.revision, mongo: run.mongo, payout: { pageCount: 0 } });
    expect(await TreasuryPayoutSeenSourceModel.countDocuments()).toBe(0);
  });

  it('nguồn đã gắn mã ngân hàng khác cũng bị báo trùng, không đổi mã cũ', async () => {
    const { run, lease } = await prepare(1); const sourceKey = id(JSON.stringify(['NORMAL', 'normal-1']));
    await TreasuryPayoutSeenSourceModel.create({ runId: run.runId, ordinal: 0, sourceKey, providerKey: id('old-provider'), unfinalizedAmountVnd: '60000' });
    expect(await finish(lease)).toMatchObject({ payout: { unfinalizedPayoutsVnd: null, issues: ['PAYOUT_DUPLICATE_SOURCE'] } });
    expect(await TreasuryPayoutSeenSourceModel.findOne({ runId: run.runId, sourceKey }).lean()).toMatchObject({ providerKey: id('old-provider') });
  });

  it('mỗi run kiểm lại cùng nguồn được, unique không chặn lịch sử các run khác', async () => {
    const first = await prepare(1); await finish(first.lease);
    // Chuẩn bị trạng thái run đã đóng; vòng đời đóng run sẽ được nối ở C.4c.
    await TreasuryIncomingCheckpointModel.updateOne({ runId: first.run.runId }, { $set: { active: false } });
    const second = await prepare(0);
    expect(await finish(second.lease)).toMatchObject({ payout: { sourceCount: 1, unfinalizedPayoutsVnd: '60000', issues: [] } });
    expect(await TreasuryPayoutSeenSourceModel.countDocuments()).toBe(2);
  });

  it('run rỗng hoàn tất với 0 nhưng vẫn giữ trang của cả hai pha tiền ra', async () => {
    const { lease } = await prepare(0);
    expect(await finish(lease)).toMatchObject({ payout: { pageCount: 2, sourceCount: 0, unfinalizedPayoutsVnd: '0' } });
    expect(await TreasuryPayoutSeenSourceModel.countDocuments()).toBe(0); expect(mocks.payout).not.toHaveBeenCalled();
  });

  it.each(['before_mint', 'missing_progress'])('tiến độ %s không được bỏ qua các pha', async failure => {
    const prepared = failure === 'before_mint' ? null : await prepare(0);
    const run = prepared?.run ?? await createTreasuryIncomingCheckpoint(chain);
    const lease = prepared?.lease ?? (await claimTreasuryCheckpointLease(run.runId))!;
    if (failure === 'missing_progress') await TreasuryIncomingCheckpointModel.collection.updateOne({ runId: run.runId }, { $unset: { payout: '' } });
    await expect(advanceTreasuryPayoutCheckpoint(lease)).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
    expect(await TreasuryPayoutCheckpointPageModel.countDocuments()).toBe(0);
  });

  it('tổng vượt giới hạn Number vẫn giữ chính xác từng đồng', async () => {
    const amount = Number.MAX_SAFE_INTEGER;
    const { lease } = await prepare(3, amount);
    executor.getRequest.mockResolvedValue({ exists: true, projectId: 7n, amount: BigInt(amount), beneficiaryAddress: wallet, status: 2n, executedAt: 0n });
    mocks.payout.mockImplementation(async reference => payout(reference, `provider-${reference}`, 'SUCCEEDED', amount));
    expect(await finish(lease)).toMatchObject({ payout: { sourceCount: 3, unfinalizedPayoutsVnd: '27021597764222973', issues: [] } });
  });

  it('model không cho đổi nguồn, mã ngân hàng hoặc số tiền của bản ghi đã nhận', async () => {
    const { run, lease } = await prepare(1); await finish(lease);
    const original = (await TreasuryPayoutSeenSourceModel.findOne({ runId: run.runId }).lean())!;
    await TreasuryPayoutSeenSourceModel.updateOne({ _id: original._id }, { $set: {
      sourceKey: id('replacement-source'), providerKey: id('replacement-provider'), ordinal: 99, unfinalizedAmountVnd: '1'
    } }).exec();
    expect(await TreasuryPayoutSeenSourceModel.findById(original._id).lean()).toEqual(original);
  });

  it('unique provider/source và ordinal thực sự chặn bản ghi trùng trong cùng run', async () => {
    const { run, lease } = await prepare(1); await finish(lease);
    const source = (await TreasuryPayoutSeenSourceModel.findOne({ runId: run.runId }).lean())!;
    await expect(TreasuryPayoutSeenSourceModel.create({ ...source, _id: undefined, sourceKey: id('other') })).rejects.toMatchObject({ code: 11000 });
    await expect(TreasuryPayoutSeenSourceModel.create({ ...source, _id: undefined, providerKey: id('other') })).rejects.toMatchObject({ code: 11000 });
    const page = (await TreasuryPayoutCheckpointPageModel.findOne({ runId: run.runId }).lean())!;
    await expect(TreasuryPayoutCheckpointPageModel.create({ ...page, _id: undefined })).rejects.toMatchObject({ code: 11000 });
  });
});
