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
import { TreasuryPaymentEvidenceModel, type TreasuryPaymentFlow } from '../../models/treasuryPaymentEvidenceModel';
import { retainTreasuryPaymentEvidence } from '../../services/treasuryPaymentEvidence.service';
import { recordDaoTreasuryFunding } from '../../services/daoTreasuryLedger.service';
import { readTreasuryIncomingSnapshot } from '../../services/treasuryIncomingSnapshot.service';
import { TreasuryMongoSnapshotReader, type TreasuryMongoSnapshotAnchor } from '../../services/treasuryMongoSnapshot.service';
import { readTreasuryIncomingPage, type TreasuryIncomingCursor, type TreasuryIncomingPage, type TreasuryIncomingScope } from '../../services/treasuryIncomingPage.service';
import * as incomingPages from '../../services/treasuryIncomingPage.service';

let mongo: MongoMemoryReplSet;
const key = 'treasury-incoming-local-test';
const account = '00112233';
const vaultAddress = '0x1111111111111111111111111111111111111111';
const walletAddress = '0x2222222222222222222222222222222222222222';
const models = [DaoFundingModel, DaoTreasuryLedgerModel, OperatingFundingModel, DepositTransactionModel, GuestDepositTransactionModel, GuestPayosDonationModel, TreasuryPaymentEvidenceModel];
const flows: TreasuryPaymentFlow[] = ['DAO_FUNDING', 'ACCOUNT_DEPOSIT', 'GUEST_DEPOSIT', 'GUEST_DONATION', 'OPERATING_FUNDING'];

/** Lưu nguồn tối thiểu đúng từng schema nghiệp vụ và chứng từ HMAC thật để kiểm truy vấn cross-collection. */
async function seed(flow: TreasuryPaymentFlow, orderCode = 12345, amount = 100000) {
  const sourceId = `${flow}-${orderCode}`;
  const data = { orderCode, amount, code: '00', currency: 'VND', accountNumber: account, reference: `BANK-${orderCode}` };
  const canonical = Object.entries(data).sort(([left], [right]) => left.localeCompare(right));
  const signature = createHmac('sha256', key).update(canonical.map(([name, value]) => `${name}=${String(value)}`).join('&')).digest('hex');
  const createdAt = new Date(Date.now() - 1000);
  const row = { id: sourceId, orderCode: String(orderCode), amount, amountVnd: amount, tokenAmount: amount, walletAddress,
    status: 'PAYMENT_CONFIRMED', createdAt, paymentConfirmedAt: createdAt, payosTransactionId: data.reference,
    mintTxHash: null, onChainTransactionHash: null };
  if (flow === 'DAO_FUNDING') {
    await DaoFundingModel.create({ fundingId: sourceId, orderCode: String(orderCode), amountVnd: amount, createdBy: 'admin', chainId: 80002,
      vaultAddress, treasuryAccountHash: id(account), fundingMemo: id(sourceId), createdAt, bankConfirmedAt: createdAt,
      bankTransactionKey: id(JSON.stringify(['PAYOS', account, data.reference])), bankEvidenceHash: id(JSON.stringify(canonical)), bankEvidence: { data, signature } });
    await recordDaoTreasuryFunding(sourceId);
  } else if (flow === 'OPERATING_FUNDING') {
    await OperatingFundingModel.create({ fundingId: sourceId, orderCode: String(orderCode), amountVnd: amount,
      ownerKind: 'ORGANIZATION', ownerId: 'org-1', createdBy: 'org-1', treasuryAccountHash: id(account), createdAt, bankConfirmedAt: createdAt,
      bankTransactionKey: id(JSON.stringify(['PAYOS', account, data.reference])), bankEvidenceHash: id(JSON.stringify(canonical)) });
  } else {
    const model = flow === 'ACCOUNT_DEPOSIT' ? DepositTransactionModel : flow === 'GUEST_DEPOSIT' ? GuestDepositTransactionModel : GuestPayosDonationModel;
    await model.collection.insertOne(row);
  }
  await retainTreasuryPaymentEvidence({ flow, sourceId, orderCode: String(orderCode), amountVnd: amount, data, signature });
  return sourceId;
}

/** Chốt cutoff mới sau khi ghi fixture, giống một chu kỳ job chỉ đọc các nguồn đã đến. */
function snapshot() { return readTreasuryIncomingSnapshot({ chainId: 80002, vaultAddress, cutoff: new Date() }); }

/** Tạo nhiều proof cùng receivedAt và chủ nguồn thật để kiểm biên keyset, không mock bộ đọc trang. */
async function seedManyDeposits(count: number): Promise<void> {
  await seed('ACCOUNT_DEPOSIT');
  const first = (await TreasuryPaymentEvidenceModel.findOne({}).select('+proof').lean())!;
  const receivedAt = new Date(Date.now() - 1);
  await TreasuryPaymentEvidenceModel.updateOne({}, { $set: { receivedAt } });
  const records = Array.from({ length: count - 1 }, (_, index) => {
    const orderCode = 20000 + index;
    const data = { ...first.proof.data, orderCode, reference: `BANK-${orderCode}` };
    const canonical = Object.entries(data).sort(([left], [right]) => left.localeCompare(right));
    const signature = createHmac('sha256', key).update(canonical.map(([name, value]) => `${name}=${String(value)}`).join('&')).digest('hex');
    return { ...first, _id: undefined, sourceKey: id(JSON.stringify(['PAYOS', account, data.reference])), orderCode: String(orderCode),
      sourceId: `source-${index}`, evidenceHash: id(JSON.stringify(canonical)), proof: { data, signature }, receivedAt };
  });
  if (!records.length) return;
  await TreasuryPaymentEvidenceModel.insertMany(records);
  await DepositTransactionModel.collection.insertMany(records.map(record => ({ id: record.sourceId, orderCode: record.orderCode, amountVnd: 100000,
    tokenAmount: 100000, walletAddress, createdAt: receivedAt, status: 'PAYMENT_CONFIRMED', paymentConfirmedAt: receivedAt, onChainTransactionHash: null })));
}

/** Gom hữu hạn trang cho test; lỗi nếu không tới DONE thay vì treo do cursor không tiến. */
async function remainingPages(scope: TreasuryIncomingScope, reader: TreasuryMongoSnapshotReader, cursor?: TreasuryIncomingCursor): Promise<TreasuryIncomingPage[]> {
  const pages: TreasuryIncomingPage[] = [];
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const page = await readTreasuryIncomingPage(scope, reader, cursor);
    pages.push(page);
    if (page.done) return pages;
    cursor = JSON.parse(JSON.stringify(page.nextCursor)) as TreasuryIncomingCursor;
  }
  throw new Error('Cursor không hoàn tất trong phạm vi fixture.');
}

describe('G4 bộ thu tiền vào xác minh chứng từ và phát hiện nguồn cũ thiếu bằng chứng', () => {
  beforeAll(async () => {
    mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } }); await mongoose.connect(mongo.getUri()); await Promise.all(models.map(model => model.init()));
    vi.stubEnv('PAYOS_CHECKSUM_KEY', key); vi.stubEnv('PAYOS_TREASURY_ACCOUNT_NUMBER', account);
  });
  afterAll(async () => { vi.unstubAllEnvs(); await mongoose.disconnect(); await mongo.stop(); });
  beforeEach(async () => { vi.restoreAllMocks(); await Promise.all(models.map(model => model.deleteMany({}))); });

  it('DAO 500.000 tách khỏi ba nguồn DCT, không lấy hạn mức Vault làm tiền DAO', async () => {
    await seed('DAO_FUNDING', 12340, 500000);
    await seed('ACCOUNT_DEPOSIT', 12341, 100000); await seed('GUEST_DEPOSIT', 12342, 60000); await seed('GUEST_DONATION', 12343, 40000);
    const result = await snapshot();
    expect(result).toMatchObject({ daoCapitalVnd: '500000', evidenceComplete: true, issues: [], sourceCount: 4 });
    expect(result.mintSources.map(source => source.amountVnd).sort()).toEqual(['100000', '40000', '60000']);
    expect(JSON.stringify(result)).not.toContain('signature'); expect(JSON.stringify(result)).not.toContain(account);
    expect(await snapshot()).toMatchObject({ daoCapitalVnd: '500000', sourceCount: 4 });
    expect(await DaoTreasuryLedgerModel.countDocuments()).toBe(1);
  });

  it.each(flows)('nguồn cũ %s không có bản ký không bị coi là không có tiền', async flow => {
    await seed(flow); await TreasuryPaymentEvidenceModel.deleteMany({});
    expect(await snapshot()).toMatchObject({ daoCapitalVnd: null, evidenceComplete: false, issues: ['LEGACY_PROOF_MISSING'] });
  });

  it('nguồn kinh phí đã xác nhận không cộng vào vốn DAO hoặc danh sách cần mint', async () => {
    await seed('DAO_FUNDING', 12340, 500000);
    await seed('ACCOUNT_DEPOSIT', 12341, 100000);
    await seed('OPERATING_FUNDING', 12342, 20000);
    await seed('OPERATING_FUNDING', 12343, 30000);
    await OperatingFundingModel.collection.updateOne({ orderCode: '12343' }, { $set: { ownerKind: 'SYSTEM', ownerId: 'SYSTEM', createdBy: 'admin' } });
    const result = await snapshot();
    expect(result).toMatchObject({ daoCapitalVnd: '500000', evidenceComplete: true, sourceCount: 4, issues: [] });
    expect(result.mintSources).toHaveLength(1);
    expect(result.mintSources[0]).toMatchObject({ flow: 'ACCOUNT_DEPOSIT', amountVnd: '100000' });
    expect(JSON.stringify(result)).not.toContain('org-1');
  });

  it.each(['owner', 'account', 'proof', 'unconfirmed', 'duplicate-owner'])('nguồn kinh phí sai %s không được coi là đủ bằng chứng', async failure => {
    await seed('OPERATING_FUNDING');
    if (failure === 'duplicate-owner') await DepositTransactionModel.collection.insertOne({ id: 'other', orderCode: '12345', amountVnd: 100000, tokenAmount: 100000 });
    else await OperatingFundingModel.collection.updateOne({}, { $set: failure === 'owner' ? { ownerId: 'org-other' }
      : failure === 'account' ? { treasuryAccountHash: id('other') } : failure === 'proof' ? { bankEvidenceHash: id('other') } : { bankConfirmedAt: null } });
    expect(await snapshot()).toMatchObject({ daoCapitalVnd: null, evidenceComplete: false, mintSources: [], issues: ['SOURCE_OWNER_MISMATCH'] });
  });

  it.each([{ amountVnd: '100001' }, { orderCode: '77777' }, { sourceKey: id('other') }, { evidenceHash: id('other') }, { 'proof.signature': '0'.repeat(64) }, { 'proof.data.amount': 100001 }])('metadata hoặc HMAC bị sửa %j không dùng vào phép tính', async changes => {
    await seed('ACCOUNT_DEPOSIT'); await TreasuryPaymentEvidenceModel.updateOne({}, { $set: changes });
    expect(await snapshot()).toMatchObject({ daoCapitalVnd: null, evidenceComplete: false, mintSources: [], issues: expect.arrayContaining(['SOURCE_PROOF_INVALID']) });
  });

  it('một order đồng thời thuộc DAO và DCT bị chặn dù từng chữ ký ngân hàng hợp lệ', async () => {
    await seed('DAO_FUNDING');
    await DepositTransactionModel.collection.insertOne({ id: 'other', orderCode: '12345', amountVnd: 100000, tokenAmount: 100000 });
    expect(await snapshot()).toMatchObject({ daoCapitalVnd: null, evidenceComplete: false, issues: expect.arrayContaining(['SOURCE_OWNER_MISMATCH']) });
  });

  it.each(['matching', 'chain', 'token', 'partial'])('deployment đã lưu của nguồn nạp thường: %s', async binding => {
    vi.stubEnv('CHARITY_TOKEN_CONTRACT_ADDRESS', vaultAddress);
    await seed('ACCOUNT_DEPOSIT');
    await DepositTransactionModel.updateOne({ orderCode: '12345' }, { $set: {
      mintChainId: binding === 'chain' ? 1 : 80002,
      mintTokenAddress: binding === 'token' ? walletAddress : binding === 'partial' ? null : vaultAddress
    } });
    const result = await snapshot();
    expect(result.evidenceComplete).toBe(binding === 'matching');
    if (binding !== 'matching') expect(result).toMatchObject({ mintSources: [], issues: ['SOURCE_OWNER_MISMATCH'] });
  });

  it.each(['amount', 'wallet_source', 'token_amount'])('nguồn DCT bị đổi %s không được suy ra từ proof cũ', async change => {
    await seed('ACCOUNT_DEPOSIT');
    await DepositTransactionModel.updateOne({}, { $set: change === 'amount' ? { amountVnd: 100001 } : change === 'token_amount' ? { tokenAmount: 99999 } : { id: 'other' } });
    expect(await snapshot()).toMatchObject({ evidenceComplete: false, mintSources: [], issues: expect.arrayContaining(['SOURCE_OWNER_MISMATCH']) });
  });

  it.each(['amount', 'history', 'chain', 'vault', 'missing'])('sổ DAO lệch %s chỉ báo lỗi, không tự sửa', async failure => {
    await seed('DAO_FUNDING');
    if (failure === 'missing') await DaoTreasuryLedgerModel.deleteMany({});
    else await DaoTreasuryLedgerModel.updateOne({}, { $set: failure === 'amount' ? { 'revisions.0.amountVnd': '100001' }
      : failure === 'history' ? { revision: 5 } : failure === 'chain' ? { chainId: 1 } : { vaultAddress: walletAddress } });
    expect(await snapshot()).toMatchObject({ daoCapitalVnd: null, evidenceComplete: false, issues: ['DAO_LEDGER_MISMATCH'] });
    if (failure === 'amount') expect(await DaoTreasuryLedgerModel.findOne({}).lean()).toMatchObject({ revisions: [expect.objectContaining({ amountVnd: '100001' })] });
  });

  it('callback đến sau cutoff được báo thiếu trong chu kỳ này, không lấy chứng từ tương lai', async () => {
    await seed('ACCOUNT_DEPOSIT'); await TreasuryPaymentEvidenceModel.updateOne({}, { $set: { receivedAt: new Date(Date.now() + 10000) } });
    expect(await snapshot()).toMatchObject({ evidenceComplete: false, sourceCount: 0, issues: ['LEGACY_PROOF_MISSING'] });
  });

  it('ý định chưa thanh toán không bắt buộc có chứng từ, nhưng chưa đủ để kết luận cả tài khoản khớp', async () => {
    await DepositTransactionModel.collection.insertOne({ id: 'unpaid', orderCode: '12345', createdAt: new Date(), status: 'PENDING_PAYMENT', paymentConfirmedAt: null, onChainTransactionHash: null });
    expect(await snapshot()).toMatchObject({ daoCapitalVnd: '0', evidenceComplete: true, sourceCount: 0, mintSources: [] });
  });
  it('hơn 500 nguồn qua nhiều trang, cùng receivedAt không thiếu hoặc trùng nguồn ở biên trang', async () => {
    await seedManyDeposits(501);
    const result = await snapshot();
    expect(result).toMatchObject({ daoCapitalVnd: '0', sourceCount: 501, evidenceComplete: true, issues: [] });
    expect(result.mintSources).toHaveLength(501); expect(new Set(result.mintSources.map(item => item.sourceKey)).size).toBe(501);
  });
  it('đơn thay đổi sau khi worker đọc proof vẫn dùng chung snapshot; chu kỳ sau mới thấy bản thay đổi', async () => {
    await seed('ACCOUNT_DEPOSIT');
    const session = await mongoose.startSession({ snapshot: true, causalConsistency: false });
    try {
      await TreasuryPaymentEvidenceModel.findOne({}).session(session).exec();
      await DepositTransactionModel.updateOne({}, { $set: { amountVnd: 100001 } });
      expect(await readTreasuryIncomingSnapshot({ chainId: 80002, vaultAddress, cutoff: new Date() }, Date.now() + 45000, session))
        .toMatchObject({ evidenceComplete: true, sourceCount: 1, issues: [], mongoAnchor: null });
      expect(session.hasEnded).toBe(false);
    } finally { await session.endSession(); }
    expect(await snapshot()).toMatchObject({ evidenceComplete: false, issues: ['SOURCE_OWNER_MISMATCH'] });
  });

  it('mốc nguồn vào qua phiên mới giữ cả proof/owner/sổ DAO cũ khi dữ liệu bị sửa, xóa và thêm', async () => {
    await seed('DAO_FUNDING', 12340, 500000); await seed('ACCOUNT_DEPOSIT', 12341, 100000);
    const initial = await snapshot();
    const restored = JSON.parse(JSON.stringify(initial.mongoAnchor)) as TreasuryMongoSnapshotAnchor;
    await DaoTreasuryLedgerModel.updateOne({}, { $set: { 'revisions.0.amountVnd': '900000' } });
    await DepositTransactionModel.updateOne({}, { $set: { amountVnd: 777777 } });
    await TreasuryPaymentEvidenceModel.deleteOne({ orderCode: '12341' });
    await seed('GUEST_DEPOSIT', 12342, 200000);
    const resumed = await readTreasuryIncomingSnapshot({ chainId: 80002, vaultAddress, cutoff: initial.cutoff }, Date.now() + 45000, undefined, restored);
    expect(resumed).toMatchObject({ daoCapitalVnd: '500000', sourceCount: 2, evidenceComplete: true, issues: [], mongoAnchor: restored });
    expect(resumed.mintSources).toEqual(initial.mintSources);
    expect(resumed.observedAt).toEqual(initial.observedAt);
    expect(resumed.observedAt.getTime()).toBe(restored.seconds * 1000);
    expect(await snapshot()).toMatchObject({ daoCapitalVnd: null, evidenceComplete: false, issues: expect.arrayContaining(['DAO_LEDGER_MISMATCH', 'LEGACY_PROOF_MISSING']) });
  });

  it('chứng từ bổ sung sau mốc không xóa lỗi thiếu proof ở mốc cũ', async () => {
    await seed('ACCOUNT_DEPOSIT');
    const proof = (await TreasuryPaymentEvidenceModel.findOne({}).select('+proof').lean())!;
    await TreasuryPaymentEvidenceModel.deleteMany({});
    const initial = await snapshot();
    await TreasuryPaymentEvidenceModel.collection.insertOne(proof);
    const resumed = await readTreasuryIncomingSnapshot({ chainId: 80002, vaultAddress, cutoff: initial.cutoff }, Date.now() + 45000, undefined, initial.mongoAnchor!);
    expect(resumed).toMatchObject({ sourceCount: 0, evidenceComplete: false, issues: ['LEGACY_PROOF_MISSING'] });
    expect(await snapshot()).toMatchObject({ sourceCount: 1, evidenceComplete: true, issues: [] });
  });

  it('mốc nguồn không còn trong lịch sử không được trả tổng hiện tại', async () => {
    await seed('DAO_FUNDING');
    await expect(readTreasuryIncomingSnapshot({ chainId: 80002, vaultAddress, cutoff: new Date() }, Date.now() + 45000, undefined,
      { databaseName: mongoose.connection.db!.databaseName, seconds: 1, increment: 1 })).rejects.toMatchObject({ code: 239, codeName: 'SnapshotTooOld' });
  });
  it('tiếp tục từ JSON cursor sau đóng phiên, retry trả cùng trang và không thiếu/trùng 501 nguồn', async () => {
    await seedManyDeposits(501);
    const scope = { chainId: 80002, vaultAddress, cutoff: new Date() };
    const initialReader = await TreasuryMongoSnapshotReader.open();
    const first = await readTreasuryIncomingPage(scope, initialReader);
    expect(first).toMatchObject({ sourceCount: 250, done: false, issues: [], nextCursor: { phase: 'PROOFS' } });
    const anchor = JSON.parse(JSON.stringify(initialReader.anchor)) as TreasuryMongoSnapshotAnchor;
    const cursor = JSON.parse(JSON.stringify(first.nextCursor)) as TreasuryIncomingCursor;
    await initialReader.close();
    await DepositTransactionModel.updateMany({}, { $set: { amountVnd: 999999 } });
    const resumedReader = await TreasuryMongoSnapshotReader.open({ anchor });
    try {
      expect(await readTreasuryIncomingPage(scope, resumedReader)).toEqual(first);
      const pages = [first, ...await remainingPages(scope, resumedReader, cursor)];
      expect(pages.reduce((total, page) => total + page.sourceCount, 0)).toBe(501);
      expect(pages.reduce((total, page) => total + page.ownerCount, 0)).toBe(501);
      const keys = pages.flatMap(page => page.mintSources.map(source => source.sourceKey));
      expect(keys).toHaveLength(501); expect(new Set(keys).size).toBe(501);
      expect(keys).toEqual([...keys].sort());
      expect(pages.flatMap(page => page.issues)).toEqual([]);
      expect(pages.slice(0, -1).every(page => !page.done)).toBe(true);
      expect(pages.at(-1)?.nextCursor.phase).toBe('DONE');
    } finally { await resumedReader.close(); }
    expect(await snapshot()).toMatchObject({ evidenceComplete: false, issues: ['SOURCE_OWNER_MISMATCH'] });
  });

  it('đúng 250 proof cần kiểm trang kế rồi còn kiểm chủ nguồn, chưa kết luận hoàn tất ở biên', async () => {
    await seedManyDeposits(250);
    const reader = await TreasuryMongoSnapshotReader.open();
    try {
      const scope = { chainId: 80002, vaultAddress, cutoff: new Date() };
      const first = await readTreasuryIncomingPage(scope, reader);
      const second = await readTreasuryIncomingPage(scope, reader, first.nextCursor);
      expect(first).toMatchObject({ sourceCount: 250, done: false, nextCursor: { phase: 'PROOFS' } });
      expect(second).toMatchObject({ sourceCount: 0, done: false, nextCursor: { phase: 'MISSING_PROOFS', flow: 'DAO_FUNDING' } });
      const rest = await remainingPages(scope, reader, second.nextCursor);
      expect(rest.reduce((total, page) => total + page.ownerCount, 0)).toBe(250);
      expect(rest.at(-1)?.done).toBe(true);
    } finally { await reader.close(); }
  });

  it('nguồn rỗng vẫn kiểm đủ năm luồng chủ tiền trước DONE', async () => {
    const reader = await TreasuryMongoSnapshotReader.open();
    try {
      const pages = await remainingPages({ chainId: 80002, vaultAddress, cutoff: new Date() }, reader);
      expect(pages.filter(page => page.nextCursor.phase === 'MISSING_PROOFS').map(page => page.nextCursor.phase === 'MISSING_PROOFS' && page.nextCursor.flow))
        .toEqual(['DAO_FUNDING', 'OPERATING_FUNDING', 'ACCOUNT_DEPOSIT', 'GUEST_DEPOSIT', 'GUEST_DONATION']);
      expect(pages.slice(0, -1).every(page => !page.done)).toBe(true);
      expect(pages.at(-1)).toMatchObject({ done: true, sourceCount: 0, ownerCount: 0, daoCapitalVnd: '0', issues: [] });
    } finally { await reader.close(); }
  });

  it('thiếu proof ở hồ sơ 501 được phát hiện sau hai trang đầy, không chỉ kiểm trang đầu', async () => {
    await seedManyDeposits(501);
    await TreasuryPaymentEvidenceModel.deleteOne({ orderCode: '20499' });
    const reader = await TreasuryMongoSnapshotReader.open();
    try {
      const pages = await remainingPages({ chainId: 80002, vaultAddress, cutoff: new Date() }, reader);
      expect(pages.reduce((total, page) => total + page.sourceCount, 0)).toBe(500);
      expect(pages.filter(page => page.ownerCount > 0).map(page => page.ownerCount)).toEqual([250, 250, 1]);
      expect(pages.filter(page => page.issues.includes('LEGACY_PROOF_MISSING'))).toEqual([expect.objectContaining({ ownerCount: 1, daoCapitalVnd: null })]);
    } finally { await reader.close(); }
    expect(await snapshot()).toMatchObject({ sourceCount: 500, evidenceComplete: false, daoCapitalVnd: null, issues: ['LEGACY_PROOF_MISSING'] });
  });

  it('500 hồ sơ chưa trả hoặc sau cutoff vẫn cho cursor tiến tới hồ sơ thiếu proof cuối cùng', async () => {
    const cutoff = new Date();
    const rows = Array.from({ length: 500 }, (_, index) => ({ id: `ignored-${index}`, orderCode: String(20000 + index),
      createdAt: index < 250 ? cutoff : new Date(cutoff.getTime() + 10000), status: index < 250 ? 'PENDING_PAYMENT' : 'PAYMENT_CONFIRMED',
      paymentConfirmedAt: index < 250 ? null : cutoff, onChainTransactionHash: null }));
    await DepositTransactionModel.collection.insertMany([...rows, { id: 'last-missing', orderCode: '30000', createdAt: cutoff,
      status: 'PAYMENT_CONFIRMED', paymentConfirmedAt: cutoff, onChainTransactionHash: null }]);
    const reader = await TreasuryMongoSnapshotReader.open();
    try {
      const pages = await remainingPages({ chainId: 80002, vaultAddress, cutoff }, reader);
      expect(pages.filter(page => page.ownerCount > 0).map(page => page.ownerCount)).toEqual([250, 250, 1]);
      expect(pages.filter(page => page.issues.length)).toEqual([expect.objectContaining({ ownerCount: 1, issues: ['LEGACY_PROOF_MISSING'] })]);
    } finally { await reader.close(); }
  });

  it.each(['phase', 'scope', 'flow', 'id', 'future', 'extra', 'null'])('cursor hỏng %s bị chặn trước query', async failure => {
    const reader = await TreasuryMongoSnapshotReader.open();
    try {
      const scope = { chainId: 80002, vaultAddress, cutoff: new Date() };
      const first = await readTreasuryIncomingPage(scope, reader);
      const invalid = failure === 'null' ? null : failure === 'future'
        ? { phase: 'PROOFS', scopeKey: first.nextCursor.scopeKey, after: { receivedAt: new Date(scope.cutoff.getTime() + 1000).toISOString(), sourceKey: id('source') } }
        : { ...first.nextCursor, ...(failure === 'phase' ? { phase: 'UNKNOWN' } : failure === 'scope' ? { scopeKey: id('other') }
          : failure === 'flow' ? { flow: 'UNKNOWN' } : failure === 'id' ? { afterId: 'invalid' } : { injected: true }) };
      const find = vi.spyOn(reader, 'find'); const aggregate = vi.spyOn(reader, 'aggregate');
      await expect(readTreasuryIncomingPage(scope, reader, invalid as TreasuryIncomingCursor)).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
      expect(find).not.toHaveBeenCalled(); expect(aggregate).not.toHaveBeenCalled();
    } finally { await reader.close(); }
  });

  it.each(['chain', 'vault', 'cutoff', 'account', 'token', 'checksum'])('cursor không được dùng lại khi đổi %s', async field => {
    const reader = await TreasuryMongoSnapshotReader.open();
    const originalAccount = process.env.PAYOS_TREASURY_ACCOUNT_NUMBER;
    const originalToken = process.env.CHARITY_TOKEN_CONTRACT_ADDRESS;
    const originalChecksum = process.env.PAYOS_CHECKSUM_KEY;
    try {
      const scope = { chainId: 80002, vaultAddress, cutoff: new Date() };
      const first = await readTreasuryIncomingPage(scope, reader);
      const changed = field === 'chain' ? { ...scope, chainId: 1 } : field === 'vault' ? { ...scope, vaultAddress: walletAddress }
        : field === 'cutoff' ? { ...scope, cutoff: new Date(scope.cutoff.getTime() - 1) } : scope;
      if (field === 'account') vi.stubEnv('PAYOS_TREASURY_ACCOUNT_NUMBER', 'different-account');
      if (field === 'token') vi.stubEnv('CHARITY_TOKEN_CONTRACT_ADDRESS', walletAddress);
      if (field === 'checksum') vi.stubEnv('PAYOS_CHECKSUM_KEY', 'different-checksum');
      await expect(readTreasuryIncomingPage(changed, reader, first.nextCursor)).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
    } finally {
      vi.stubEnv('PAYOS_TREASURY_ACCOUNT_NUMBER', originalAccount); vi.stubEnv('CHARITY_TOKEN_CONTRACT_ADDRESS', originalToken);
      vi.stubEnv('PAYOS_CHECKSUM_KEY', originalChecksum); await reader.close();
    }
  });

  it('snapshot Mongo mới và session tạm khác không nhận cursor của mốc cũ', async () => {
    const scope = { chainId: 80002, vaultAddress, cutoff: new Date() };
    const oldReader = await TreasuryMongoSnapshotReader.open();
    const first = await readTreasuryIncomingPage(scope, oldReader);
    await oldReader.close();
    await seed('ACCOUNT_DEPOSIT');
    const newReader = await TreasuryMongoSnapshotReader.open();
    try { await expect(readTreasuryIncomingPage(scope, newReader, first.nextCursor)).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' }); }
    finally { await newReader.close(); }
    const session = await mongoose.startSession({ snapshot: true, causalConsistency: false });
    try {
      const sharedOne = await TreasuryMongoSnapshotReader.open({ sharedSession: session });
      const sharedTwo = await TreasuryMongoSnapshotReader.open({ sharedSession: session });
      const transient = await readTreasuryIncomingPage(scope, sharedOne);
      await expect(readTreasuryIncomingPage(scope, sharedTwo, transient.nextCursor)).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
      await sharedOne.close(); await sharedTwo.close();
    } finally { await session.endSession(); }
  });

  it('khóa BSON khác ObjectId không bị bỏ qua âm thầm khi chuyển trang', async () => {
    await mongoose.connection.db!.command({ insert: DepositTransactionModel.collection.name, documents: [
      { _id: 'legacy-string', id: 'legacy', orderCode: '12345', createdAt: new Date(), status: 'PAYMENT_CONFIRMED' }
    ] });
    const reader = await TreasuryMongoSnapshotReader.open();
    try {
      await expect(remainingPages({ chainId: 80002, vaultAddress, cutoff: new Date() }, reader)).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
    } finally { await reader.close(); }
  });

  it('hết giờ sau trang có 250 nguồn vẫn không công bố tổng hoặc danh sách mint một phần', async () => {
    await seedManyDeposits(501);
    const cutoff = new Date();
    const deadline = Date.now() + 45000;
    const realPage = incomingPages.readTreasuryIncomingPage;
    const now = vi.spyOn(Date, 'now');
    vi.spyOn(incomingPages, 'readTreasuryIncomingPage').mockImplementation(async (...args) => {
      const page = await realPage(...args);
      now.mockReturnValue(deadline + 1);
      return page;
    });
    try {
      expect(await readTreasuryIncomingSnapshot({ chainId: 80002, vaultAddress, cutoff }, deadline))
        .toMatchObject({ sourceCount: 250, daoCapitalVnd: null, mintSources: [], evidenceComplete: false, issues: ['SOURCE_READ_DEADLINE'] });
    } finally { vi.restoreAllMocks(); }
  });

  it('hết thời gian đọc không công bố tổng hoặc danh sách mint một phần', async () => {
    await seed('ACCOUNT_DEPOSIT');
    expect(await readTreasuryIncomingSnapshot({ chainId: 80002, vaultAddress, cutoff: new Date() }, Date.now() - 1))
      .toMatchObject({ daoCapitalVnd: null, mintSources: [], sourceCount: 0, evidenceComplete: false, issues: ['SOURCE_READ_DEADLINE'] });
  });
});
