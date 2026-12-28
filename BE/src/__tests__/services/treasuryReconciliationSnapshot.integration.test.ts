import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { id } from 'ethers';
const mocks = vi.hoisted(() => ({ bank: vi.fn(), incoming: vi.fn(), chain: vi.fn(), payouts: vi.fn() }));
vi.mock('../../services/payosService', () => ({ getPayosPayoutAccountBalance: mocks.bank }));
vi.mock('../../services/treasuryIncomingSnapshot.service', () => ({ readTreasuryIncomingSnapshot: mocks.incoming }));
vi.mock('../../services/treasuryChainSnapshot.service', () => ({ readTreasuryChainSnapshot: mocks.chain }));
vi.mock('../../services/treasuryPayoutSnapshot.service', () => ({ readTreasuryPayoutSnapshot: mocks.payouts }));
import { TreasuryReconciliationSnapshotModel } from '../../models/treasuryReconciliationSnapshotModel';
import { refreshTreasuryReconciliationSnapshot, getPublicTreasuryReconciliationSnapshot } from '../../services/treasuryReconciliationSnapshot.service';
import { handleGetTreasuryReconciliation } from '../../controllers/treasuryTransparencyController';
import type { Request, Response } from 'express';

let mongo: MongoMemoryServer;
const vaultAddress = '0x1111111111111111111111111111111111111111';
const accountHash = id('private-bank-account');
const bank = { balanceVnd: '700000', treasuryAccountHash: accountHash, observedAt: new Date() };
const incoming = { treasuryAccountHash: accountHash, daoCapitalVnd: '500000', observedAt: new Date(), evidenceComplete: true, mintSources: [], issues: [] };
const chain = { chainId: 80002, vaultAddress, blockNumber: 100, blockHash: id('block'), observedAt: new Date(), dctSupplyVnd: '200000', vaultLimitVnd: '500000', unmintedDepositsVnd: '0', issues: [] };
const payouts = { treasuryAccountHash: accountHash, observedAt: new Date(), unfinalizedPayoutsVnd: '0', issues: [] };

describe('G4 job snapshot không công bố khớp khi còn thiếu phạm vi sao kê', () => {
  beforeAll(async () => {
    mongo = await MongoMemoryServer.create(); await mongoose.connect(mongo.getUri());
    await Promise.all([TreasuryReconciliationSnapshotModel.init(), mongoose.model('TechnicalSignerExecutionLock').init()]);
    vi.stubEnv('PAYOS_TREASURY_ACCOUNT_NUMBER', 'private-bank-account'); vi.stubEnv('BLOCKCHAIN_CHAIN_ID', '80002');
    vi.stubEnv('EMERGENCY_RESERVE_VAULT_ADDRESS', vaultAddress); vi.stubEnv('CHARITY_TOKEN_CONTRACT_ADDRESS', '0x2222222222222222222222222222222222222222');
    vi.stubEnv('DISBURSEMENT_EXECUTOR_ADDRESS', '0x3333333333333333333333333333333333333333');
  });
  afterAll(async () => { vi.unstubAllEnvs(); await mongoose.disconnect(); await mongo.stop(); });
  beforeEach(async () => {
    vi.resetAllMocks(); await Promise.all([TreasuryReconciliationSnapshotModel.deleteMany({}), mongoose.model('TechnicalSignerExecutionLock').deleteMany({})]);
    mocks.bank.mockResolvedValue(bank); mocks.incoming.mockResolvedValue(incoming); mocks.chain.mockResolvedValue(chain); mocks.payouts.mockResolvedValue(payouts);
  });
  afterEach(() => { vi.useRealTimers(); vi.stubEnv('PAYOS_TREASURY_ACCOUNT_NUMBER', 'private-bank-account'); });

  it('700=500+200 chỉ công khai nguồn; thiếu sao kê/phí thì chưa kết luận hoặc xuất difference 0', async () => {
    await refreshTreasuryReconciliationSnapshot();
    const result = await getPublicTreasuryReconciliationSnapshot();
    expect(result).toMatchObject({ available: true, status: 'INCOMPLETE', bankBalanceVnd: '700000', daoCapitalVnd: '500000', dctSupplyVnd: '200000', differenceVnd: null,
      issues: ['ACTUAL_FEES_UNVERIFIED', 'BANK_STATEMENT_COVERAGE_UNVERIFIED'] });
    expect(result).not.toHaveProperty('scopeKey'); expect(JSON.stringify(result)).not.toContain(accountHash);
    expect(JSON.stringify(result)).not.toContain('private-bank');
  });
  it.each(['bank', 'incoming', 'chain', 'payouts'] as const)('nguồn %s timeout vẫn xuất thiếu dữ liệu, không giữ số cũ như mới', async source => {
    await refreshTreasuryReconciliationSnapshot(); mocks[source].mockRejectedValue(new Error('private provider data'));
    await refreshTreasuryReconciliationSnapshot();
    const result = await getPublicTreasuryReconciliationSnapshot(); expect(result.status).toBe('INCOMPLETE');
    const field = { bank: 'bankBalanceVnd', incoming: 'daoCapitalVnd', chain: 'dctSupplyVnd', payouts: 'unfinalizedPayoutsVnd' }[source];
    expect(result).toHaveProperty(field, null); expect(JSON.stringify(result)).not.toContain('private provider');
  });
  it('nguồn vào thiếu không được công bố tiền chưa mint bằng 0 từ danh sách rỗng', async () => {
    mocks.incoming.mockResolvedValue({ ...incoming, evidenceComplete: false, daoCapitalVnd: null, issues: ['LEGACY_PROOF_MISSING'] });
    await refreshTreasuryReconciliationSnapshot(); expect(await getPublicTreasuryReconciliationSnapshot()).toMatchObject({ unmintedDepositsVnd: null });
  });
  it('không có job hoặc đã đổi tài khoản thì không đọc snapshot phạm vi cũ', async () => {
    expect(await getPublicTreasuryReconciliationSnapshot()).toEqual({ available: false, status: 'INCOMPLETE' });
    await refreshTreasuryReconciliationSnapshot(); vi.stubEnv('PAYOS_TREASURY_ACCOUNT_NUMBER', 'new-account');
    expect(await getPublicTreasuryReconciliationSnapshot()).toEqual({ available: false, status: 'INCOMPLETE' });
  });
  it('đổi scope giữa job thì hủy công bố', async () => {
    mocks.payouts.mockImplementation(async () => { vi.stubEnv('PAYOS_TREASURY_ACCOUNT_NUMBER', 'new-account'); return payouts; });
    await refreshTreasuryReconciliationSnapshot(); expect(await TreasuryReconciliationSnapshotModel.countDocuments()).toBe(0);
  });
  it('snapshot quá 5 phút hiển thị STALE ngay cả khi worker dừng', async () => {
    await refreshTreasuryReconciliationSnapshot(); await TreasuryReconciliationSnapshotModel.updateOne({}, { $set: { startedAt: new Date(Date.now() - 300001) } });
    expect(await getPublicTreasuryReconciliationSnapshot()).toMatchObject({ status: 'STALE', differenceVnd: null });
  });
  it('chain khác thời điểm phải có lý do, không công bố phép cộng đồng thời giả', async () => {
    mocks.chain.mockResolvedValue({ ...chain, observedAt: new Date(Date.now() - 180000) });
    await refreshTreasuryReconciliationSnapshot(); expect(await getPublicTreasuryReconciliationSnapshot()).toMatchObject({ issues: expect.arrayContaining(['OBSERVATIONS_OUT_OF_SYNC']) });
  });
  it('job cũ kết thúc sau job mới không ghi đè read model mới', async () => {
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date());
    let release!: (value: typeof bank) => void;
    mocks.bank.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const older = refreshTreasuryReconciliationSnapshot();
    await vi.waitFor(() => expect(mocks.bank).toHaveBeenCalledOnce());
    vi.setSystemTime(new Date(Date.now() + 180001)); mocks.bank.mockResolvedValue({ ...bank, balanceVnd: '640000' });
    await refreshTreasuryReconciliationSnapshot(); release(bank); await older;
    expect(await getPublicTreasuryReconciliationSnapshot()).toMatchObject({ bankBalanceVnd: '640000' });
    expect(await TreasuryReconciliationSnapshotModel.countDocuments()).toBe(1);
  });
  it('hai process cùng scope chỉ một bên được đọc provider khi lease còn hạn', async () => {
    let release!: (value: typeof bank) => void;
    mocks.bank.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const first = refreshTreasuryReconciliationSnapshot();
    await vi.waitFor(() => expect(mocks.bank).toHaveBeenCalledOnce());
    await refreshTreasuryReconciliationSnapshot(); expect(mocks.bank).toHaveBeenCalledOnce();
    release(bank); await first;
    expect(await mongoose.model('TechnicalSignerExecutionLock').findOne({}).lean()).toMatchObject({ leaseId: null, leaseExpiresAt: null });
  });
  it('fencing token cho holder mới công bố dù đồng hồ process lùi một giây', async () => {
    await refreshTreasuryReconciliationSnapshot();
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(Date.now() - 1000));
    mocks.bank.mockResolvedValue({ ...bank, balanceVnd: '640000' });
    await refreshTreasuryReconciliationSnapshot();
    expect(await getPublicTreasuryReconciliationSnapshot()).toMatchObject({ bankBalanceVnd: '640000' });
    expect(await TreasuryReconciliationSnapshotModel.findOne({}).lean()).toMatchObject({ fencingToken: 2 });
  });
  it('public đọc read model, bỏ qua input yêu cầu force/complete và không gọi lại provider', async () => {
    await refreshTreasuryReconciliationSnapshot(); vi.clearAllMocks();
    const response = { setHeader: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() };
    await handleGetTreasuryReconciliation({ query: { force: 'true', evidenceComplete: 'true' } } as unknown as Request, response as unknown as Response);
    expect(response.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({ success: true, data: expect.objectContaining({ status: 'INCOMPLETE', differenceVnd: null }) }));
    expect(mocks.bank).not.toHaveBeenCalled(); expect(mocks.chain).not.toHaveBeenCalled(); expect(mocks.payouts).not.toHaveBeenCalled();
  });
});
