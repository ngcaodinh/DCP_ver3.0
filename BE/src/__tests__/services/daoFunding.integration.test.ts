import { createHmac, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Interface } from 'ethers';

const mocks = vi.hoisted(() => ({ user: vi.fn(), context: vi.fn(), link: vi.fn(), paymentStatus: vi.fn(), receipt: vi.fn(), deposit: vi.fn(), guest: vi.fn(), donation: vi.fn() }));
vi.mock('../../models/authModel', () => ({ findUserById: mocks.user }));
vi.mock('../../models/depositModel', () => ({ findDepositTransactionByOrderCode: mocks.deposit }));
vi.mock('../../repositories/guestDepositRepository', () => ({ findGuestDepositByOrderCodeRepo: mocks.guest }));
vi.mock('../../repositories/guestPayosDonationRepository', () => ({ findGuestPayosDonationByOrderCode: mocks.donation }));
vi.mock('../../services/emergencyChain.service', async original => ({ ...await original<typeof import('../../services/emergencyChain.service')>(), getEmergencyChainContext: mocks.context, getEmergencyReceipt: mocks.receipt }));
vi.mock('../../services/payosService', async original => ({ ...await original<typeof import('../../services/payosService')>(), createPayosPaymentLink: mocks.link, getPayosPaymentLinkStatus: mocks.paymentStatus }));

import { DaoFundingModel, type DaoFundingRecord } from '../../models/daoFundingModel';
import { DaoTreasuryLedgerModel } from '../../models/daoTreasuryLedgerModel';
import { TreasuryPaymentEvidenceModel } from '../../models/treasuryPaymentEvidenceModel';
import { confirmDaoBankDeposit, confirmDaoFunding, createDaoFunding, listDaoFunding, prepareDaoFunding, recoverDaoPaymentLink } from '../../services/daoFunding.service';
import { EMERGENCY_VAULT_ABI } from '../../services/emergencyChain.service';

let mongo: MongoMemoryServer;
const vaultAddress = '0x1111111111111111111111111111111111111111';
const operator = { id: 'admin', role: 'admin', accountStatus: 'ACTIVE', governanceWalletAddress: '0x2222222222222222222222222222222222222222' };
const context = { chainId: 80002, vaultAddress, vault: { hasRole: vi.fn(), processedFundingMemo: vi.fn() } };
const abi = new Interface(EMERGENCY_VAULT_ABI);
const testKey = 'dao-funding-test-checksum';

/** Ký HMAC thật theo fixture webhook PayOS, không giả kết quả verify checksum. */
function bankProof(record: DaoFundingRecord, overrides: Record<string, unknown> = {}) {
  const data = { orderCode: Number(record.orderCode), amount: record.amountVnd, accountNumber: '00112233',
    reference: `BANK-${record.fundingId}`, paymentLinkId: 'link-1', currency: 'VND', code: '00', ...overrides };
  const signed = Object.entries(data).sort(([left], [right]) => left.localeCompare(right)).map(([key, value]) => `${key}=${String(value)}`).join('&');
  return { data, signature: createHmac('sha256', testKey).update(signed).digest('hex') };
}

/** Tạo ý định qua service thật để kiểm các bước sau trên đúng binding đã lưu. */
async function funding(): Promise<DaoFundingRecord> {
  const result = await createDaoFunding('admin', randomUUID(), 100_000);
  return (await DaoFundingModel.findOne({ fundingId: result.fundingId }).lean<DaoFundingRecord>().exec())!;
}

describe('C1: tiền nạp DAO được xác thực trước cấp hạn mức', () => {
  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri()); await Promise.all([DaoFundingModel.init(), TreasuryPaymentEvidenceModel.init()]);
    vi.stubEnv('PAYOS_CHECKSUM_KEY', testKey); vi.stubEnv('PAYOS_TREASURY_ACCOUNT_NUMBER', '00112233');
  });
  afterAll(async () => { vi.unstubAllEnvs(); await mongoose.disconnect(); await mongo?.stop(); });
  beforeEach(async () => {
    vi.resetAllMocks(); await Promise.all([DaoFundingModel.deleteMany({}), TreasuryPaymentEvidenceModel.deleteMany({})]);
    vi.stubEnv('PAYOS_TREASURY_ACCOUNT_NUMBER', '00112233');
    mocks.user.mockResolvedValue(operator); mocks.context.mockResolvedValue(context);
    context.vault.hasRole.mockResolvedValue(true); context.vault.processedFundingMemo.mockResolvedValue(false);
    mocks.deposit.mockResolvedValue(null); mocks.guest.mockResolvedValue(null); mocks.donation.mockResolvedValue(null);
    mocks.link.mockImplementation(async ({ orderCode }: { orderCode: string }) => ({ orderCode, paymentUrl: `https://pay.payos.vn/web/${orderCode}` }));
  });

  it('tiền chưa về không cấp hạn mức; callback thật mở đúng amount/memo và không cộng thêm khi replay', async () => {
    const record = await funding();
    await expect(prepareDaoFunding('admin', record.fundingId)).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
    await Promise.all([confirmDaoBankDeposit(bankProof(record)), confirmDaoBankDeposit(bankProof(record))]);
    const transaction = await prepareDaoFunding('admin', record.fundingId);
    expect(transaction).toMatchObject({ chainId: 80002, to: vaultAddress, value: '0' });
    expect(abi.parseTransaction({ data: transaction.data })!.args).toEqual([100_000n, record.fundingMemo]);
    expect(await DaoFundingModel.countDocuments({ bankConfirmedAt: { $ne: null } })).toBe(1);
    const view = await listDaoFunding('admin', 1);
    expect(view.items[0]).not.toHaveProperty('bankTransactionKey');
    expect(view.items[0]).not.toHaveProperty('bankEvidenceHash');
    expect(view.items[0]).not.toHaveProperty('bankEvidence');
    expect(await DaoFundingModel.findOne({ fundingId: record.fundingId }).lean()).not.toHaveProperty('bankEvidence');
    expect(await DaoFundingModel.findOne({ fundingId: record.fundingId }).select('+bankEvidence').lean()).toMatchObject({ bankEvidence: bankProof(record) });
  });

  it('cùng UUID không tạo link lần hai; sửa amount không dùng lại ý định', async () => {
    const fundingId = randomUUID();
    const first = await createDaoFunding('admin', fundingId, 100_000);
    expect(await createDaoFunding('admin', fundingId, 100_000)).toEqual(first);
    expect(mocks.link).toHaveBeenCalledOnce();
    await expect(createDaoFunding('admin', fundingId, 100_001)).rejects.toMatchObject({ errorCode: 'CONFLICT' });
  });

  it('timeout PayOS giữ ý định và retry không phát POST mới', async () => {
    const fundingId = randomUUID(); mocks.link.mockRejectedValue(new Error('timeout'));
    await expect(createDaoFunding('admin', fundingId, 100_000)).rejects.toThrow('timeout');
    expect(await createDaoFunding('admin', fundingId, 100_000)).toMatchObject({ fundingId, paymentUrl: null, bankConfirmedAt: null });
    expect(mocks.link).toHaveBeenCalledOnce();
  });

  it('mất phản hồi tạo link thì GET cùng orderCode khôi phục checkout, không tạo hoặc ghi tiền lần nữa', async () => {
    const fundingId = randomUUID(); mocks.link.mockRejectedValue(new Error('timeout'));
    await expect(createDaoFunding('admin', fundingId, 100_000)).rejects.toThrow('timeout');
    const record = (await DaoFundingModel.findOne({ fundingId }).lean<DaoFundingRecord>().exec())!;
    mocks.paymentStatus.mockResolvedValue({ orderCode: record.orderCode, amountVnd: 100_000, paymentLinkId: 'a'.repeat(32), status: 'PENDING' });
    expect(await recoverDaoPaymentLink('admin', fundingId)).toMatchObject({ paymentUrl: `https://pay.payos.vn/web/${'a'.repeat(32)}`, bankConfirmedAt: null });
    await recoverDaoPaymentLink('admin', fundingId);
    expect(mocks.paymentStatus).toHaveBeenCalledOnce();
    expect(mocks.paymentStatus).toHaveBeenCalledWith(record.orderCode, expect.any(AbortSignal));
    expect(mocks.link).toHaveBeenCalledOnce();
    await expect(prepareDaoFunding('admin', fundingId)).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
  });

  it.each(['amount', 'order', 'link_id', 'paid', 'cancelled', 'timeout', 'revoked'])('khôi phục link không bỏ qua đối soát khi %s', async failure => {
    const record = await funding();
    await DaoFundingModel.updateOne({ fundingId: record.fundingId }, { $set: { paymentUrl: null } });
    const snapshot = { orderCode: record.orderCode, amountVnd: record.amountVnd, paymentLinkId: 'a'.repeat(32), status: 'PENDING' };
    if (failure === 'amount') snapshot.amountVnd += 1;
    if (failure === 'order') snapshot.orderCode = '1';
    if (failure === 'link_id') snapshot.paymentLinkId = '../other';
    if (failure === 'paid') snapshot.status = 'PAID';
    if (failure === 'cancelled') snapshot.status = 'CANCELLED';
    mocks.paymentStatus.mockImplementation(async () => {
      if (failure === 'timeout') throw new Error('timeout');
      if (failure === 'revoked') context.vault.hasRole.mockResolvedValue(false);
      return snapshot;
    });
    await expect(recoverDaoPaymentLink('admin', record.fundingId)).rejects.toBeInstanceOf(Error);
    expect(await DaoFundingModel.findOne({ fundingId: record.fundingId }).lean()).toMatchObject({ paymentUrl: null, bankConfirmedAt: null });
    expect(mocks.link).toHaveBeenCalledOnce();
  });

  it('callback đến trong lúc tìm link giữ chứng từ và không yêu cầu thanh toán lại', async () => {
    const record = await funding();
    await DaoFundingModel.updateOne({ fundingId: record.fundingId }, { $set: { paymentUrl: null } });
    mocks.paymentStatus.mockImplementation(async () => {
      await confirmDaoBankDeposit(bankProof(record));
      return { orderCode: record.orderCode, amountVnd: record.amountVnd, paymentLinkId: 'a'.repeat(32), status: 'PAID' };
    });
    expect(await recoverDaoPaymentLink('admin', record.fundingId)).toMatchObject({ paymentUrl: null, bankConfirmedAt: expect.any(Date) });
    expect(mocks.link).toHaveBeenCalledOnce();
  });

  it('hai lần tạo đồng thời cùng UUID chỉ phát một POST PayOS', async () => {
    const fundingId = randomUUID();
    const results = await Promise.all([createDaoFunding('admin', fundingId, 100_000), createDaoFunding('admin', fundingId, 100_000)]);
    expect(results.map(item => item.fundingId)).toEqual([fundingId, fundingId]);
    expect(mocks.link).toHaveBeenCalledOnce();
    expect(await DaoFundingModel.countDocuments()).toBe(1);
  });

  it.each(['amount', 'uuid', 'page'])('đầu vào sai %s không phát yêu cầu tiền', async mode => {
    if (mode === 'page') await expect(listDaoFunding('admin', -1)).rejects.toMatchObject({ errorCode: 'VALIDATION_ERROR' });
    else await expect(createDaoFunding('admin', mode === 'uuid' ? 'invalid' : randomUUID(), mode === 'amount' ? 10000.5 : 10000)).rejects.toMatchObject({ errorCode: 'VALIDATION_ERROR' });
    expect(mocks.link).not.toHaveBeenCalled();
  });

  it.each(['wrong_order', 'wrong_host'])('link provider sai %s không được trả cho người nạp', async mode => {
    mocks.link.mockImplementation(async ({ orderCode }: { orderCode: string }) => ({ orderCode: mode === 'wrong_order' ? '1' : orderCode, paymentUrl: mode === 'wrong_host' ? 'https://evil.test' : 'https://pay.payos.vn/web/id' }));
    await expect(funding()).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
    expect(await DaoFundingModel.countDocuments({ paymentUrl: { $ne: null } })).toBe(0);
  });

  it.each(['role', 'inactive', 'sybil', 'onchain'])('thiếu quyền %s không tạo khoản nạp', async mode => {
    if (mode === 'role') mocks.user.mockResolvedValue({ ...operator, role: 'organizations' });
    if (mode === 'inactive') mocks.user.mockResolvedValue({ ...operator, accountStatus: 'SUSPENDED' });
    if (mode === 'sybil') mocks.user.mockResolvedValue({ ...operator, isSybil: true });
    if (mode === 'onchain') context.vault.hasRole.mockResolvedValue(false);
    await expect(funding()).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
    expect(mocks.link).not.toHaveBeenCalled();
  });

  it.each(['signature', 'amount', 'account', 'currency', 'failed', 'order'])('chứng từ sai %s không ghi tiền thực', async mode => {
    const record = await funding();
    const changes: Record<string, Record<string, unknown>> = { amount: { amount: 99_999 }, account: { accountNumber: 'other' }, currency: { currency: 'USD' }, failed: { code: '01' }, order: { orderCode: 1 } };
    const proof = bankProof(record, changes[mode]);
    if (mode === 'signature') proof.signature = '0'.repeat(64);
    await expect(confirmDaoBankDeposit(proof)).rejects.toBeInstanceOf(Error);
    expect(await DaoFundingModel.countDocuments({ bankConfirmedAt: { $ne: null } })).toBe(0);
  });

  it('một reference ngân hàng không thể ghi vào hai khoản DAO kể cả callback đồng thời', async () => {
    const first = await funding(); const second = await funding();
    const outcomes = await Promise.allSettled([confirmDaoBankDeposit(bankProof(first, { reference: 'SAME' })), confirmDaoBankDeposit(bankProof(second, { reference: 'SAME' }))]);
    expect(outcomes.filter(item => item.status === 'fulfilled')).toHaveLength(1);
    expect(await DaoFundingModel.countDocuments({ bankConfirmedAt: { $ne: null } })).toBe(1);
  });

  it('orderCode thuộc dự án hoặc DCT không ghi nguồn DAO', async () => {
    const record = await funding(); mocks.donation.mockResolvedValue({ orderCode: record.orderCode });
    await expect(confirmDaoBankDeposit(bankProof(record))).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(await DaoFundingModel.countDocuments({ bankConfirmedAt: { $ne: null } })).toBe(0);
  });

  it('đổi tài khoản chung không dùng lại tiền của tài khoản cũ để cấp hạn mức', async () => {
    const record = await funding(); await confirmDaoBankDeposit(bankProof(record));
    vi.stubEnv('PAYOS_TREASURY_ACCOUNT_NUMBER', 'another-account');
    await expect(prepareDaoFunding('admin', record.fundingId)).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
    await expect(createDaoFunding('admin', record.fundingId, record.amountVnd)).rejects.toMatchObject({ errorCode: 'CONFLICT' });
  });

  it('memo đã được nạp không cấp calldata lần nữa; receipt đúng được xác nhận idempotent', async () => {
    const record = await funding(); await confirmDaoBankDeposit(bankProof(record));
    context.vault.processedFundingMemo.mockResolvedValue(true);
    await expect(prepareDaoFunding('admin', record.fundingId)).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    const event = abi.encodeEventLog(abi.getEvent('VaultFunded')!, [operator.governanceWalletAddress, 100_000, record.fundingMemo, 500_000]);
    mocks.receipt.mockResolvedValue({ logs: [{ ...event, address: vaultAddress }] });
    const hash = `0x${'a'.repeat(64)}`;
    await confirmDaoFunding('admin', record.fundingId, hash);
    await confirmDaoFunding('admin', record.fundingId, hash);
    expect(await DaoFundingModel.findOne({ fundingId: record.fundingId }).lean()).toMatchObject({ transactionHash: hash });
    await expect(confirmDaoFunding('admin', record.fundingId, `0x${'b'.repeat(64)}`)).rejects.toMatchObject({ errorCode: 'CONFLICT' });
  });

  it('cờ đã nhận tiền không thay chứng từ gốc, sổ lệch chặn cấp hạn mức cho tới khi sửa đủ chữ ký', async () => {
    const record = await funding(); await confirmDaoBankDeposit(bankProof(record));
    await DaoTreasuryLedgerModel.updateOne({ fundingId: record.fundingId }, { $set: { 'revisions.0.amountVnd': '99999' } });
    await expect(prepareDaoFunding('admin', record.fundingId)).rejects.toMatchObject({ errorCode: 'RECONCILIATION_REQUIRED' });
    await DaoTreasuryLedgerModel.updateOne({ fundingId: record.fundingId }, { $set: { 'revisions.0.amountVnd': '100000' } });
    await DaoFundingModel.updateOne({ fundingId: record.fundingId }, { $unset: { bankEvidence: '' } });
    await expect(prepareDaoFunding('admin', record.fundingId)).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
  });

  it.each(['memo', 'amount', 'address', 'deployment'])('receipt hoặc binding sai %s không chốt', async mode => {
    const record = await funding(); await confirmDaoBankDeposit(bankProof(record));
    context.vault.processedFundingMemo.mockResolvedValue(true);
    if (mode === 'deployment') mocks.context.mockResolvedValue({ ...context, chainId: 137 });
    const event = abi.encodeEventLog(abi.getEvent('VaultFunded')!, [operator.governanceWalletAddress, mode === 'amount' ? 99_999 : 100_000, mode === 'memo' ? `0x${'b'.repeat(64)}` : record.fundingMemo, 500_000]);
    mocks.receipt.mockResolvedValue({ logs: [{ ...event, address: mode === 'address' ? operator.governanceWalletAddress : vaultAddress }] });
    await expect(confirmDaoFunding('admin', record.fundingId, `0x${'a'.repeat(64)}`)).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
    expect(await DaoFundingModel.countDocuments({ transactionHash: { $ne: null } })).toBe(0);
  });
});
