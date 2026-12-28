import { createHmac, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { AbiCoder, Wallet, getAddress, id } from 'ethers';

const mocks = vi.hoisted(() => ({ user: vi.fn(), users: vi.fn(), context: vi.fn(), deposit: vi.fn(), guest: vi.fn(), donation: vi.fn() }));
vi.mock('../../models/authModel', () => ({ findUserById: mocks.user, findUsersByIds: mocks.users }));
vi.mock('../../services/emergencyChain.service', () => ({ getEmergencyChainContext: mocks.context }));
vi.mock('../../models/depositModel', () => ({ findDepositTransactionByOrderCode: mocks.deposit }));
vi.mock('../../repositories/guestDepositRepository', () => ({ findGuestDepositByOrderCodeRepo: mocks.guest }));
vi.mock('../../repositories/guestPayosDonationRepository', () => ({ findGuestPayosDonationByOrderCode: mocks.donation }));

import { DaoFundingModel } from '../../models/daoFundingModel';
import { DaoTreasuryLedgerModel, TreasuryCorrectionModel, TreasuryCorrectionSignatureModel, type DaoTreasuryLedgerRecord } from '../../models/daoTreasuryLedgerModel';
import { recordDaoTreasuryFunding } from '../../services/daoTreasuryLedger.service';
import { applyTreasuryCorrection, createTreasuryCorrection, getTreasuryCorrection, listTreasuryCorrections,
  prepareTreasuryCorrectionSignature, submitTreasuryCorrectionSignature } from '../../services/treasuryCorrection.service';

let mongo: MongoMemoryServer;
const wallets = Array.from({ length: 8 }, () => Wallet.createRandom());
const roles = ['executive_chair', 'executive_member', 'executive_member', 'executive_member', 'executive_member', 'regulatory', 'admin', 'regulatory'];
const users = wallets.map((wallet, index) => ({ id: `user-${index}`, role: roles[index], accountStatus: 'ACTIVE', isSybil: false, governanceWalletAddress: wallet.address }));
const vaultAddress = '0x1111111111111111111111111111111111111111';
const governance = { getSeats: vi.fn(), committeeEpoch: vi.fn(), paused: vi.fn() };
const vault = { hasRole: vi.fn() };
const context = { chainId: 80002, vaultAddress, provider: { getBlockNumber: vi.fn(), call: vi.fn() }, governance, vault };
const testKey = 'treasury-correction-local-test';
let fundingId: string;
const reason = 'Khôi phục bản ghi sổ bị sai từ chứng từ ngân hàng đã xác minh.';

/** Tạo chứng từ HMAC thật, sổ tự động rồi mô phỏng sai số dữ liệu để kiểm quy trình sửa. */
async function seedSource(wrong = true): Promise<void> {
  fundingId = randomUUID();
  const data = { orderCode: 8123456789000000, amount: 100000, accountNumber: '00112233', reference: 'BANK-LOCAL-1', paymentLinkId: 'link-1', currency: 'VND', code: '00' };
  const canonical = Object.entries(data).sort(([left], [right]) => left.localeCompare(right));
  const signature = createHmac('sha256', testKey).update(canonical.map(([key, value]) => `${key}=${String(value)}`).join('&')).digest('hex');
  await DaoFundingModel.create({ fundingId, orderCode: String(data.orderCode), amountVnd: data.amount, createdBy: 'user-6', chainId: 80002,
    vaultAddress, treasuryAccountHash: id(data.accountNumber), fundingMemo: id(fundingId), createdAt: new Date(), bankConfirmedAt: new Date(),
    bankTransactionKey: id(JSON.stringify(['PAYOS', data.accountNumber, data.reference])), bankEvidenceHash: id(JSON.stringify(canonical)), bankEvidence: { data, signature } });
  await recordDaoTreasuryFunding(fundingId);
  if (wrong) await DaoTreasuryLedgerModel.updateOne({ fundingId }, { $set: { 'revisions.0.amountVnd': '100001' } });
}

/** Lập hồ sơ từ nguồn đã có; server tự quyết định số sau sửa theo chứng từ. */
async function correction(): Promise<string> {
  const correctionId = randomUUID();
  await createTreasuryCorrection('user-6', { correctionId, fundingId, reason });
  return correctionId;
}

/** Sáu ví EOA ký payload server thật; không mock kết quả kiểm chữ ký. */
async function sign(correctionId: string, indices = [0, 1, 2, 3, 4, 5]): Promise<void> {
  for (const index of indices) {
    const payload = await prepareTreasuryCorrectionSignature(`user-${index}`, correctionId);
    await submitTreasuryCorrectionSignature(`user-${index}`, correctionId, payload.signingRequestId,
      await wallets[index].signTypedData(payload.domain, payload.types, payload.value));
  }
}

describe('C1 sửa sổ DAO: đủ năm ghế + Regulatory độc lập', () => {
  beforeAll(async () => {
    mongo = await MongoMemoryServer.create(); await mongoose.connect(mongo.getUri());
    await Promise.all([DaoFundingModel.init(), DaoTreasuryLedgerModel.init(), TreasuryCorrectionModel.init(), TreasuryCorrectionSignatureModel.init()]);
    vi.stubEnv('PAYOS_CHECKSUM_KEY', testKey); vi.stubEnv('PAYOS_TREASURY_ACCOUNT_NUMBER', '00112233');
  });
  afterAll(async () => { vi.unstubAllEnvs(); await mongoose.disconnect(); await mongo.stop(); });
  beforeEach(async () => {
    vi.resetAllMocks();
    await Promise.all([DaoFundingModel.deleteMany({}), DaoTreasuryLedgerModel.deleteMany({}), TreasuryCorrectionModel.deleteMany({}), TreasuryCorrectionSignatureModel.deleteMany({})]);
    mocks.user.mockImplementation(async userId => users.find(user => user.id === userId));
    mocks.users.mockImplementation(async (ids: string[]) => (await Promise.all(ids.map(userId => mocks.user(userId)))).filter(Boolean));
    mocks.context.mockResolvedValue(context); mocks.deposit.mockResolvedValue(null); mocks.guest.mockResolvedValue(null); mocks.donation.mockResolvedValue(null);
    governance.getSeats.mockResolvedValue([wallets.slice(0, 5).map(wallet => wallet.address), [1n, 2n, 2n, 2n, 2n]]);
    governance.committeeEpoch.mockResolvedValue(7n); governance.paused.mockResolvedValue(false); context.provider.getBlockNumber.mockResolvedValue(100);
    vault.hasRole.mockImplementation(async (role, signer) => role === id('REGULATORY_APPROVER_ROLE') && [wallets[5].address, wallets[7].address].includes(signer));
    await seedSource();
  });

  it('sáu chữ ký thật sửa một lần, giữ bản cũ và bộ chữ ký kể cả sau TTL challenge', async () => {
    const correctionId = await correction(); await sign(correctionId);
    expect(await getTreasuryCorrection('user-0', correctionId)).toMatchObject({ beforeAmountVnd: '100001', amountVnd: '100000', regulatorySigned: true, committeeSigners: wallets.slice(0, 5).map(wallet => wallet.address) });
    await Promise.all([applyTreasuryCorrection('user-6', correctionId), applyTreasuryCorrection('user-6', correctionId)]);
    const ledger = await DaoTreasuryLedgerModel.findOne({ fundingId }).lean<DaoTreasuryLedgerRecord>();
    expect(ledger?.revision).toBe(1); expect(ledger?.revisions.map(item => item.amountVnd)).toEqual(['100001', '100000']);
    expect(ledger?.revisions[1].signatures).toHaveLength(6);
    await TreasuryCorrectionSignatureModel.deleteMany({});
    expect(await getTreasuryCorrection('user-0', correctionId)).toMatchObject({ status: 'APPLIED', regulatorySigned: true });
    await recordDaoTreasuryFunding(fundingId);
    expect(await DaoTreasuryLedgerModel.countDocuments()).toBe(1);
  });

  it.each([0, 1, 2, 3, 4, 5])('thiếu người thứ %i không áp dụng bản sửa', async missing => {
    const correctionId = await correction(); await sign(correctionId, [0, 1, 2, 3, 4, 5].filter(index => index !== missing));
    await expect(applyTreasuryCorrection('user-6', correctionId)).rejects.toMatchObject({ errorCode: 'SIGNATURES_REQUIRED' });
    expect((await DaoTreasuryLedgerModel.findOne({ fundingId }).lean<DaoTreasuryLedgerRecord>())?.revision).toBe(0);
  });

  it.each([null, 4, 5])('hơn 50 phiếu cũ không che quorum hiện hành, người thiếu: %s', async missing => {
    const correctionId = await correction();
    const payload = await prepareTreasuryCorrectionSignature('user-5', correctionId);
    const template = await TreasuryCorrectionSignatureModel.findOne({ signingRequestId: payload.signingRequestId }).select('-_id -__v').lean();
    const formerUsers = Array.from({ length: 60 }, (_, index) => ({ ...users[5], id: `former-regulatory-${index}`,
      governanceWalletAddress: getAddress(`0x${(index + 1).toString(16).padStart(40, '0')}`) }));
    mocks.user.mockImplementation(async userId => [...users, ...formerUsers].find(user => user.id === userId));
    let active = 0; let peak = 0;
    vault.hasRole.mockImplementation(async (role, signer) => {
      active += 1; peak = Math.max(peak, active);
      await new Promise<void>(resolve => setImmediate(resolve));
      active -= 1;
      return role === id('REGULATORY_APPROVER_ROLE') && [wallets[5].address, wallets[7].address].includes(signer);
    });
    await TreasuryCorrectionSignatureModel.collection.insertMany(formerUsers.map(user => ({
      ...template, signingRequestId: randomUUID(), userId: user.id,
      signer: user.governanceWalletAddress, signature: '0x1234'
    })));
    await sign(correctionId, [0, 1, 2, 3, 4, 5].filter(index => index !== missing));
    expect(await getTreasuryCorrection('user-0', correctionId)).toMatchObject({
      committeeSigners: wallets.slice(0, 5).filter((_wallet, index) => index !== missing).map(wallet => wallet.address), regulatorySigned: missing !== 5
    });
    if (missing === null) await applyTreasuryCorrection('user-6', correctionId);
    else await expect(applyTreasuryCorrection('user-6', correctionId)).rejects.toMatchObject({ errorCode: 'SIGNATURES_REQUIRED' });
    const ledger = await DaoTreasuryLedgerModel.findOne({ fundingId }).lean<DaoTreasuryLedgerRecord>();
    expect(ledger?.revision).toBe(missing === null ? 1 : 0);
    if (missing === null) expect(ledger?.revisions[1].signatures.map(item => item.userId).sort()).toEqual(users.slice(0, 6).map(user => user.id).sort());
    expect(mocks.users.mock.calls.every(([ids]) => ids.length <= 25)).toBe(true);
    expect(peak).toBeGreaterThan(1); expect(peak).toBeLessThanOrEqual(5);
  });

  it('tự ghi nguồn hợp lệ idempotent, không tự ghi đè nguồn đang lệch', async () => {
    await expect(recordDaoTreasuryFunding(fundingId)).rejects.toMatchObject({ errorCode: 'RECONCILIATION_REQUIRED' });
    await DaoTreasuryLedgerModel.deleteMany({});
    await Promise.all([recordDaoTreasuryFunding(fundingId), recordDaoTreasuryFunding(fundingId)]);
    expect(await DaoTreasuryLedgerModel.countDocuments()).toBe(1);
    await expect(correction()).rejects.toMatchObject({ errorCode: 'NO_CORRECTION_REQUIRED' });
  });

  it('quá thời gian xác minh báo lỗi thay vì công bố tiến độ dở hoặc áp dụng sổ', async () => {
    const correctionId = await correction(); await sign(correctionId);
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    vault.hasRole.mockImplementation(async () => { now += 31000; return true; });
    try {
      await expect(getTreasuryCorrection('user-0', correctionId)).rejects.toMatchObject({ statusCode: 503, errorCode: 'SIGNING_UNAVAILABLE' });
      await expect(applyTreasuryCorrection('user-6', correctionId)).rejects.toMatchObject({ statusCode: 503, errorCode: 'SIGNING_UNAVAILABLE' });
      expect((await DaoTreasuryLedgerModel.findOne({ fundingId }).lean<DaoTreasuryLedgerRecord>())?.revision).toBe(0);
    } finally { clock.mockRestore(); }
  });

  it('Regulatory trùng ghế không được ký và admin không thể đóng vai người ký', async () => {
    const correctionId = await correction();
    mocks.user.mockImplementation(async userId => userId === 'user-5' ? { ...users[5], governanceWalletAddress: wallets[1].address } : users.find(user => user.id === userId));
    await expect(prepareTreasuryCorrectionSignature('user-5', correctionId)).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
    await expect(prepareTreasuryCorrectionSignature('user-6', correctionId)).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
  });

  it.each(['epoch', 'paused', 'blocked', 'wallet', 'role', 'expired', 'regulatory'])('đổi %s loại phiếu trước khi áp dụng và không hiển thị đủ sai', async change => {
    const correctionId = await correction(); await sign(correctionId);
    if (change === 'epoch') governance.committeeEpoch.mockResolvedValue(8n);
    if (change === 'paused') governance.paused.mockResolvedValue(true);
    if (change === 'regulatory') vault.hasRole.mockResolvedValue(false);
    if (change === 'expired') await TreasuryCorrectionSignatureModel.updateMany({}, { $set: { expiresAt: new Date(0) } });
    if (['blocked', 'wallet', 'role'].includes(change)) mocks.user.mockImplementation(async userId => userId === 'user-2'
      ? { ...users[2], ...(change === 'blocked' ? { accountStatus: 'BLOCKED' } : change === 'wallet' ? { governanceWalletAddress: wallets[7].address } : { role: 'admin' }) }
      : users.find(user => user.id === userId));
    await expect(applyTreasuryCorrection('user-6', correctionId)).rejects.toBeInstanceOf(Error);
    const view = await getTreasuryCorrection('user-0', correctionId);
    expect(view.paused || view.committeeSigners.length < 5 || !view.regulatorySigned).toBe(true);
  });

  it('chống sai domain, replay và nộp hộ challenge của người khác', async () => {
    const correctionId = await correction(); const payload = await prepareTreasuryCorrectionSignature('user-0', correctionId);
    const signature = await wallets[0].signTypedData(payload.domain, payload.types, payload.value);
    await expect(submitTreasuryCorrectionSignature('user-1', correctionId, payload.signingRequestId, signature)).rejects.toMatchObject({ errorCode: 'SIGNING_REQUEST_INVALID' });
    const wrong = await wallets[0].signTypedData({ ...payload.domain, name: 'EmergencyReserveVault' }, payload.types, payload.value);
    await expect(submitTreasuryCorrectionSignature('user-0', correctionId, payload.signingRequestId, wrong)).rejects.toMatchObject({ errorCode: 'INVALID_SIGNATURE' });
    await submitTreasuryCorrectionSignature('user-0', correctionId, payload.signingRequestId, signature);
    await expect(submitTreasuryCorrectionSignature('user-0', correctionId, payload.signingRequestId, signature)).rejects.toMatchObject({ errorCode: 'SIGNING_REQUEST_INVALID' });
  });

  it('đổi chứng từ hoặc cho nguồn thuộc dự án bị chặn dù đã đủ sáu chữ ký', async () => {
    const correctionId = await correction(); await sign(correctionId);
    mocks.donation.mockResolvedValue({ orderCode: '8123456789000000' });
    await expect(applyTreasuryCorrection('user-6', correctionId)).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    mocks.donation.mockResolvedValue(null);
    await DaoFundingModel.updateOne({ fundingId }, { $set: { 'bankEvidence.data.amount': 200000 } });
    await expect(applyTreasuryCorrection('user-6', correctionId)).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
  });

  it('hai hồ sơ cùng phiên bản chỉ một bản được áp dụng, bản còn lại báo nguồn đã đổi', async () => {
    const first = await correction(); const second = await correction(); await sign(first); await sign(second);
    const results = await Promise.allSettled([applyTreasuryCorrection('user-6', first), applyTreasuryCorrection('user-6', second)]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const ledger = await DaoTreasuryLedgerModel.findOne({ fundingId }).lean<DaoTreasuryLedgerRecord>();
    expect(ledger?.revisions).toHaveLength(2);
    const loser = ledger?.revisions[1].correctionId === first ? second : first;
    expect(await getTreasuryCorrection('user-0', loser)).toMatchObject({ status: 'SUPERSEDED' });
  });

  it('không nhận nội dung tùy ý, bảo vệ quyền lập/áp dụng/đọc và danh sách không lộ chứng từ', async () => {
    await expect(createTreasuryCorrection('user-0', { correctionId: randomUUID(), fundingId, reason })).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
    const input = { correctionId: randomUUID(), fundingId, reason, amountVnd: '999999' };
    await expect(createTreasuryCorrection('user-6', input)).rejects.toMatchObject({ errorCode: 'VALIDATION_ERROR' });
    const correctionId = await correction();
    await expect(applyTreasuryCorrection('user-5', correctionId)).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
    await expect(getTreasuryCorrection('outsider', correctionId)).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
    const list = await listTreasuryCorrections('user-5', 1);
    expect(Object.keys(list.items[0]).sort()).toEqual(['amountVnd', 'correctionId', 'createdAt', 'fundingId']);
    expect(await getTreasuryCorrection('user-0', correctionId)).not.toHaveProperty('bankEvidence');
  });

  it('ERC-1271 cần magic value đúng và phải còn hợp lệ lúc áp dụng', async () => {
    const correctionId = await correction(); await sign(correctionId, [0, 1, 2, 3, 4]);
    const payload = await prepareTreasuryCorrectionSignature('user-5', correctionId);
    context.provider.call.mockResolvedValue(AbiCoder.defaultAbiCoder().encode(['bytes4'], ['0xffffffff']));
    await expect(submitTreasuryCorrectionSignature('user-5', correctionId, payload.signingRequestId, '0x1234')).rejects.toMatchObject({ errorCode: 'INVALID_SIGNATURE' });
    context.provider.call.mockResolvedValue(AbiCoder.defaultAbiCoder().encode(['bytes4'], ['0x1626ba7e']));
    await submitTreasuryCorrectionSignature('user-5', correctionId, payload.signingRequestId, '0x1234');
    expect(await getTreasuryCorrection('user-0', correctionId)).toMatchObject({ regulatorySigned: true });
    context.provider.call.mockResolvedValue(AbiCoder.defaultAbiCoder().encode(['bytes4'], ['0xffffffff']));
    await expect(applyTreasuryCorrection('user-6', correctionId)).rejects.toMatchObject({ errorCode: 'SIGNATURES_REQUIRED' });
    context.provider.call.mockResolvedValue(AbiCoder.defaultAbiCoder().encode(['bytes4'], ['0x1626ba7e']));
    await applyTreasuryCorrection('user-6', correctionId);
    expect((await DaoTreasuryLedgerModel.findOne({ fundingId }).lean<DaoTreasuryLedgerRecord>())?.revision).toBe(1);
  });

  it('thay nhiệm kỳ trong lúc RPC kiểm phiếu không được ghi bản sửa', async () => {
    const correctionId = await correction(); await sign(correctionId);
    vault.hasRole.mockImplementation(async () => { governance.committeeEpoch.mockResolvedValue(8n); return true; });
    await expect(applyTreasuryCorrection('user-6', correctionId)).rejects.toBeInstanceOf(Error);
    expect((await DaoTreasuryLedgerModel.findOne({ fundingId }).lean<DaoTreasuryLedgerRecord>())?.revision).toBe(0);
  });

  it('đổi nội dung hồ sơ sau ký hoặc dùng chữ ký của hồ sơ khác đều bị chặn', async () => {
    const first = await correction(); const second = await correction(); await sign(first);
    const payload = await prepareTreasuryCorrectionSignature('user-0', second);
    await expect(submitTreasuryCorrectionSignature('user-0', first, payload.signingRequestId, await wallets[0].signTypedData(payload.domain, payload.types, payload.value)))
      .rejects.toMatchObject({ errorCode: 'SIGNING_REQUEST_INVALID' });
    await TreasuryCorrectionModel.updateOne({ correctionId: first }, { $set: { reason: 'Nội dung khác sau khi các thành viên đã ký.' } });
    await expect(applyTreasuryCorrection('user-6', first)).rejects.toMatchObject({ errorCode: 'CONFLICT' });
  });

  it('cùng UUID lập đồng thời chỉ có một hồ sơ, đổi lý do không dùng lại mã đó', async () => {
    const input = { correctionId: randomUUID(), fundingId, reason };
    await Promise.all([createTreasuryCorrection('user-6', input), createTreasuryCorrection('user-6', input)]);
    expect(await TreasuryCorrectionModel.countDocuments()).toBe(1);
    await expect(createTreasuryCorrection('user-6', { ...input, reason: reason + ' thay đổi' })).rejects.toMatchObject({ errorCode: 'CONFLICT' });
  });
});
