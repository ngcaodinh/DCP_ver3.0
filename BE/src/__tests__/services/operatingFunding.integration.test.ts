import { createHmac, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

const mocks = vi.hoisted(() => ({ user: vi.fn(), link: vi.fn(), payment: vi.fn(), deposit: vi.fn(), guest: vi.fn(), donation: vi.fn(), dao: vi.fn() }));
vi.mock('../../models/authModel', () => ({ findUserById: mocks.user }));
vi.mock('../../models/depositModel', () => ({ findDepositTransactionByOrderCode: mocks.deposit }));
vi.mock('../../models/daoFundingModel', () => ({ findDaoFundingByOrderCode: mocks.dao }));
vi.mock('../../repositories/guestDepositRepository', () => ({ findGuestDepositByOrderCodeRepo: mocks.guest }));
vi.mock('../../repositories/guestPayosDonationRepository', () => ({ findGuestPayosDonationByOrderCode: mocks.donation }));
vi.mock('../../services/payosService', async original => ({ ...await original<typeof import('../../services/payosService')>(), createPayosPaymentLink: mocks.link, getPayosPaymentLinkStatus: mocks.payment }));

import { OperatingFundingModel, type OperatingFundingRecord } from '../../models/operatingFundingModel';
import { TreasuryPaymentEvidenceModel } from '../../models/treasuryPaymentEvidenceModel';
import { retainTreasuryPaymentEvidence } from '../../services/treasuryPaymentEvidence.service';
import { confirmOperatingBankDeposit, createOperatingFunding, listOperatingFunding, recoverOperatingPaymentLink } from '../../services/operatingFunding.service';

const checksumKey = 'operating-funding-test-checksum';
const account = '00112233';
let mongo: MongoMemoryServer;

/** Ký chứng từ nguồn bằng HMAC thật; thay dữ liệu rồi ký lại để phân biệt lỗi binding với lỗi checksum. */
function bankProof(record: OperatingFundingRecord, overrides: Record<string, unknown> = {}) {
  const data = { orderCode: Number(record.orderCode), amount: record.amountVnd, accountNumber: account,
    reference: `BANK-${record.fundingId}`, paymentLinkId: 'link-1', currency: 'VND', code: '00', ...overrides };
  const signed = Object.entries(data).sort(([left], [right]) => left.localeCompare(right)).map(([key, value]) => `${key}=${String(value)}`).join('&');
  return { data, signature: createHmac('sha256', checksumKey).update(signed).digest('hex') };
}

/** Tạo ý định qua service thật để test không tự dựng trạng thái tiền đã về. */
async function funding(userId = 'org-1'): Promise<OperatingFundingRecord> {
  const result = await createOperatingFunding(userId, randomUUID(), 100_000);
  return (await OperatingFundingModel.findOne({ fundingId: result.fundingId }).lean<OperatingFundingRecord>().exec())!;
}

describe('C1-F nguồn nạp kinh phí vận hành riêng', () => {
  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri());
    await Promise.all([OperatingFundingModel.init(), TreasuryPaymentEvidenceModel.init()]);
    vi.stubEnv('PAYOS_CHECKSUM_KEY', checksumKey);
  });
  afterAll(async () => { vi.unstubAllEnvs(); await mongoose.disconnect(); await mongo?.stop(); });
  beforeEach(async () => {
    vi.restoreAllMocks(); vi.resetAllMocks();
    await Promise.all([OperatingFundingModel.deleteMany({}), TreasuryPaymentEvidenceModel.deleteMany({})]);
    vi.stubEnv('PAYOS_TREASURY_ACCOUNT_NUMBER', account);
    mocks.user.mockImplementation(async (userId: string) => ({ id: userId, role: userId === 'admin' ? 'admin' : 'organizations', accountStatus: 'ACTIVE' }));
    for (const lookup of [mocks.dao, mocks.deposit, mocks.guest, mocks.donation]) lookup.mockResolvedValue(null);
    mocks.link.mockImplementation(async ({ orderCode }: { orderCode: string }) => ({ orderCode, paymentUrl: `https://pay.payos.vn/web/${orderCode}` }));
  });

  it('ghi nguồn ORGANIZATION đúng chủ và một lần khi callback chạy đồng thời; DTO không lộ chứng từ', async () => {
    const record = await funding();
    expect(record).toMatchObject({ ownerKind: 'ORGANIZATION', ownerId: 'org-1', bankConfirmedAt: null });
    await Promise.all([confirmOperatingBankDeposit(bankProof(record)), confirmOperatingBankDeposit(bankProof(record))]);
    expect(await OperatingFundingModel.countDocuments({ bankConfirmedAt: { $ne: null } })).toBe(1);
    expect(await TreasuryPaymentEvidenceModel.countDocuments({ flow: 'OPERATING_FUNDING', sourceId: record.fundingId })).toBe(1);
    const view = (await listOperatingFunding('org-1', 1)).items[0];
    expect(view).toMatchObject({ amountVnd: 100_000, bankConfirmedAt: expect.any(Date) });
    expect(Object.keys(view).sort()).toEqual(['amountVnd', 'bankConfirmedAt', 'createdAt', 'fundingId', 'ownerKind', 'paymentUrl']);
    expect(await TreasuryPaymentEvidenceModel.findOne({}).lean()).not.toHaveProperty('proof');
  });

  it('admin nạp nguồn SYSTEM; tổ chức khác không thấy hoặc khôi phục link của nhau', async () => {
    const first = await funding();
    const system = await funding('admin');
    expect(system).toMatchObject({ ownerKind: 'SYSTEM', ownerId: 'SYSTEM' });
    expect((await listOperatingFunding('org-2', 1)).items).toEqual([]);
    expect((await listOperatingFunding('org-1', 1)).items.map(item => item.fundingId)).toEqual([first.fundingId]);
    expect((await listOperatingFunding('admin', 1)).items.map(item => item.fundingId)).toEqual([system.fundingId]);
    await expect(recoverOperatingPaymentLink('org-2', first.fundingId)).rejects.toMatchObject({ errorCode: 'NOT_FOUND' });
    await expect(createOperatingFunding('org-2', first.fundingId, first.amountVnd)).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(mocks.payment).not.toHaveBeenCalled();
  });

  it.each(['executive_chair', 'executive_member', 'regulatory', 'donor', 'blocked', 'sybil', 'missing'])('không tạo nguồn khi actor %s', async failure => {
    mocks.user.mockResolvedValue(failure === 'missing' ? null : { id: 'actor', role: ['blocked', 'sybil'].includes(failure) ? 'organizations' : failure,
      accountStatus: failure === 'blocked' ? 'BLOCKED' : 'ACTIVE', isSybil: failure === 'sybil' });
    await expect(createOperatingFunding('actor', randomUUID(), 100_000)).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
    expect(mocks.link).not.toHaveBeenCalled();
    expect(await OperatingFundingModel.countDocuments()).toBe(0);
  });

  it('retry cùng UUID chỉ tạo một link và không cho đổi nội dung', async () => {
    const fundingId = randomUUID();
    const results = await Promise.all([createOperatingFunding('org-1', fundingId, 100_000), createOperatingFunding('org-1', fundingId, 100_000)]);
    expect(results.map(item => item.fundingId)).toEqual([fundingId, fundingId]);
    expect(mocks.link).toHaveBeenCalledOnce();
    await expect(createOperatingFunding('org-1', fundingId, 100_001)).rejects.toMatchObject({ errorCode: 'CONFLICT' });
  });

  it('POST timeout giữ ý định; GET phục hồi cùng orderCode không coi link PAID là chứng từ', async () => {
    const fundingId = randomUUID(); mocks.link.mockRejectedValue(new Error('timeout'));
    await expect(createOperatingFunding('org-1', fundingId, 100_000)).rejects.toThrow('timeout');
    expect(await createOperatingFunding('org-1', fundingId, 100_000)).toMatchObject({ paymentUrl: null, bankConfirmedAt: null });
    const record = (await OperatingFundingModel.findOne({ fundingId }).lean<OperatingFundingRecord>().exec())!;
    const payment = { orderCode: record.orderCode, amountVnd: record.amountVnd, paymentLinkId: 'a'.repeat(32), status: 'PAID' };
    mocks.payment.mockResolvedValue(payment);
    await expect(recoverOperatingPaymentLink('org-1', fundingId)).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
    expect(await TreasuryPaymentEvidenceModel.countDocuments()).toBe(0);
    mocks.payment.mockResolvedValue({ ...payment, status: 'PENDING' });
    expect(await recoverOperatingPaymentLink('org-1', fundingId)).toMatchObject({ paymentUrl: `https://pay.payos.vn/web/${'a'.repeat(32)}`, bankConfirmedAt: null });
    expect(mocks.payment).toHaveBeenCalledWith(record.orderCode, expect.any(AbortSignal));
    expect(mocks.link).toHaveBeenCalledOnce();
  });

  it.each(['signature', 'amount', 'account', 'currency', 'status'])('chứng từ sai %s không ghi tiền hoặc giữ nguồn', async failure => {
    const record = await funding();
    const overrides: Record<string, unknown> = failure === 'amount' ? { amount: record.amountVnd + 1 } : failure === 'account' ? { accountNumber: 'other' }
      : failure === 'currency' ? { currency: 'USD' } : failure === 'status' ? { code: '01' } : {};
    const proof = bankProof(record, overrides);
    if (failure === 'signature') proof.signature = '0'.repeat(64);
    await expect(confirmOperatingBankDeposit(proof)).rejects.toBeInstanceOf(Error);
    expect(await OperatingFundingModel.countDocuments({ bankConfirmedAt: { $ne: null } })).toBe(0);
    expect(await TreasuryPaymentEvidenceModel.countDocuments()).toBe(0);
  });

  it('cùng giao dịch ngân hàng không cấp tiền cho hai khoản nạp', async () => {
    const first = await funding(); const second = await funding('org-2');
    await confirmOperatingBankDeposit(bankProof(first, { reference: 'same-bank-transfer' }));
    await expect(confirmOperatingBankDeposit(bankProof(second, { reference: 'same-bank-transfer' }))).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(await OperatingFundingModel.countDocuments({ bankConfirmedAt: { $ne: null } })).toBe(1);
    expect(await TreasuryPaymentEvidenceModel.countDocuments()).toBe(1);
  });

  it('nguồn đã giữ cho nạp DCT không thể trở thành kinh phí kể cả lookup chủ nguồn chưa thấy', async () => {
    const record = await funding(); const proof = bankProof(record);
    await retainTreasuryPaymentEvidence({ flow: 'ACCOUNT_DEPOSIT', sourceId: 'deposit-other', orderCode: record.orderCode, amountVnd: record.amountVnd, ...proof });
    await expect(confirmOperatingBankDeposit(proof)).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(await OperatingFundingModel.countDocuments({ bankConfirmedAt: { $ne: null } })).toBe(0);
    expect(await TreasuryPaymentEvidenceModel.countDocuments({ flow: 'ACCOUNT_DEPOSIT' })).toBe(1);
  });

  it('lỗi ghi trạng thái sau lưu proof có thể retry, không ghi thêm nguồn', async () => {
    const record = await funding();
    vi.spyOn(OperatingFundingModel, 'updateOne').mockImplementationOnce(() => { throw new Error('projection unavailable'); });
    await expect(confirmOperatingBankDeposit(bankProof(record))).rejects.toThrow('projection unavailable');
    expect(await TreasuryPaymentEvidenceModel.countDocuments()).toBe(1);
    expect(await OperatingFundingModel.countDocuments({ bankConfirmedAt: { $ne: null } })).toBe(0);
    await confirmOperatingBankDeposit(bankProof(record));
    expect(await TreasuryPaymentEvidenceModel.countDocuments()).toBe(1);
    expect(await OperatingFundingModel.countDocuments({ bankConfirmedAt: { $ne: null } })).toBe(1);
  });

  it.each(['uuid', 'amount', 'page', 'account', 'collision', 'url'])('không tiếp tục khi đầu vào hoặc cấu hình sai: %s', async failure => {
    if (failure === 'account') vi.stubEnv('PAYOS_TREASURY_ACCOUNT_NUMBER', '');
    if (failure === 'collision') mocks.dao.mockResolvedValue({ fundingId: 'another-flow' });
    if (failure === 'url') mocks.link.mockImplementation(async ({ orderCode }: { orderCode: string }) => ({ orderCode, paymentUrl: 'https://evil.test/pay' }));
    const operation = failure === 'page' ? listOperatingFunding('org-1', 0) : createOperatingFunding('org-1', failure === 'uuid' ? 'invalid' : randomUUID(), failure === 'amount' ? 10000.5 : 100_000);
    await expect(operation).rejects.toBeInstanceOf(Error);
    if (failure !== 'url') expect(mocks.link).not.toHaveBeenCalled();
    expect(await OperatingFundingModel.countDocuments({ bankConfirmedAt: { $ne: null } })).toBe(0);
  });
});
