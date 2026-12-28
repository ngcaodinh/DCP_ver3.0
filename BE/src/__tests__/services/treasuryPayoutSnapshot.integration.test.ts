import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { id } from 'ethers';
const mocks = vi.hoisted(() => ({ context: vi.fn(), contract: vi.fn(), payout: vi.fn() }));
vi.mock('../../services/emergencyChain.service', () => ({ getEmergencyChainContext: mocks.context }));
vi.mock('../../services/payosService', async importOriginal => ({ ...await importOriginal<typeof import('../../services/payosService')>(), getPayosTransferStatusByReferenceId: mocks.payout }));
vi.mock('ethers', async importOriginal => ({ ...await importOriginal<typeof import('ethers')>(),
  // Mock transport của Contract, giữ nguyên bộ kiểm tuple ngân hàng thật.
  Contract: function () { return mocks.contract(); } }));
import { DisbursementMongoModel } from '../../models/disbursementModel';
import { EmergencyDisbursementMongoModel } from '../../models/emergencyDisbursementModel';
import { bindEmergencyExecution, claimEmergencyPayout, updateEmergencyExecution, type EmergencyExecutionRecord } from '../../models/emergencyExecutionModel';
import { createEmergencyVendor, type EmergencyVendorRecord } from '../../models/emergencyVendorModel';
import { emergencyVendorCommitment } from '../../utils/emergencyEvidenceCommitment';
import { readTreasuryPayoutSnapshot } from '../../services/treasuryPayoutSnapshot.service';
import type { TreasuryChainSnapshot } from '../../services/treasuryChainSnapshot.service';
import { readTreasuryIncomingSnapshot } from '../../services/treasuryIncomingSnapshot.service';
import { TreasuryMongoSnapshotReader } from '../../services/treasuryMongoSnapshot.service';
import { readTreasuryPayoutPage, type TreasuryPayoutCursor } from '../../services/treasuryPayoutPage.service';

let mongo: MongoMemoryReplSet;
const vaultAddress = '0x1111111111111111111111111111111111111111';
const executorAddress = '0x2222222222222222222222222222222222222222';
const wallet = '0x3333333333333333333333333333333333333333';
const chain: TreasuryChainSnapshot = { chainId: 80002, vaultAddress, executorAddress, tokenAddress: wallet, blockNumber: 100, blockHash: id('block100'), observedAt: new Date(),
  dctSupplyVnd: '200000', vaultLimitVnd: '500000', unmintedDepositsVnd: '0', mintEvidenceComplete: true, issues: [] };
const executor = { getRequest: vi.fn(), getAddress: vi.fn() };
const vault = { getRequest: vi.fn() };
const provider = { getBlock: vi.fn() };

/** Payout GET fixture đúng cấu trúc provider; trạng thái approval riêng không được coi là đã chuyển tiền. */
function payout(referenceId = 'normal-1', transactionId = 'bank-tx-1', state = 'SUCCEEDED') {
  return { found: true, rawPayload: { code: '00', data: { payouts: [{ referenceId, transactions: [
    { referenceId, transactionId, amount: 60000, toBin: '970436', toAccountNumber: 'private-beneficiary', state }
  ] }], pagination: { total: 1, hasMore: false } } } };
}
/** Hồ sơ giải ngân thường tối thiểu trong collection thật, chain là nguồn trạng thái finalize. */
async function normal(changes: Record<string, unknown> = {}) {
  await DisbursementMongoModel.collection.insertOne({ requestId: 'normal-1', chainId: 80002, executorAddress,
    onChainRequestId: 1, onChainProjectId: 7, beneficiaryWalletAddress: wallet,
    beneficiaryBankAccount: { bankName: 'VIETCOMBANK', bankAccountNumber: 'private-beneficiary' }, amount: 60000,
    status: 'EXECUTING', payosTransferAttemptCount: 1, transferIdempotencyKey: 'normal-1', ...changes });
}
/** Nhiều hồ sơ thật theo _id để kiểm biên trang, không mock query hoặc bộ kiểm tuple. */
async function normalBatch(count: number, changes: Record<string, unknown> = {}) {
  await normal(changes);
  const first = (await DisbursementMongoModel.findOne({}).lean())!;
  if (count > 1) await DisbursementMongoModel.collection.insertMany(Array.from({ length: count - 1 }, (_, index) => ({ ...first, _id: undefined,
    requestId: `normal-${index + 2}`, onChainRequestId: index + 2 })));
  mocks.payout.mockImplementation(async reference => payout(reference, `bank-${reference}`));
}
/** CERF có commitment tài khoản vendor thật và execution đã claim trước dispatch. */
async function emergency(dispatched = true) {
  const vendor = await createEmergencyVendor({ vendorId: 'vendor', legalName: 'Vendor', taxIdentificationNumber: 'tax-id', bankCode: '970436',
    bankAccountNumber: 'private-beneficiary', accountHolderName: 'Holder', vendorType: 'supplier', verifiedBy: 'regulatory', verifiedAt: new Date(), isActive: true });
  const vendorRef = emergencyVendorCommitment('emergency-1', vendor);
  await EmergencyDisbursementMongoModel.collection.insertOne({ emergencyRequestId: 'emergency-1', projectId: '7', amount: 60000, vendorId: 'vendor', status: 'PENDING_APPROVAL' });
  await bindEmergencyExecution({ emergencyRequestId: 'emergency-1', chainId: 80002, vaultAddress, onChainRequestId: '1', vendorRef, creationTransactionHash: id('create') });
  await updateEmergencyExecution('emergency-1', { approvalTransactionHash: id('approval') });
  if (dispatched) await claimEmergencyPayout('emergency-1');
  vault.getRequest.mockResolvedValue({ exists: true, projectId: 7n, amount: 60000n, vendorRef, executed: false, approved: true });
  mocks.payout.mockResolvedValue(payout('CERF-emergency-1'));
}

describe('G4 tiền đã chi chỉ trừ khi DCT chưa burn tại block snapshot', () => {
  beforeAll(async () => { mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } }); await mongoose.connect(mongo.getUri());
    await Promise.all(Object.values(mongoose.models).map(model => model.init())); vi.stubEnv('PAYOS_TREASURY_ACCOUNT_NUMBER', 'private-treasury'); });
  afterAll(async () => { vi.unstubAllEnvs(); await mongoose.disconnect(); await mongo.stop(); });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
  beforeEach(async () => {
    vi.stubEnv('PAYOS_TREASURY_ACCOUNT_NUMBER', 'private-treasury');
    vi.resetAllMocks(); await Promise.all(Object.values(mongoose.models).map(model => model.deleteMany({})));
    provider.getBlock.mockResolvedValue({ hash: chain.blockHash }); executor.getAddress.mockResolvedValue(executorAddress);
    executor.getRequest.mockResolvedValue({ exists: true, projectId: 7n, amount: 60000n, beneficiaryAddress: wallet, status: 2n, executedAt: 0n });
    mocks.context.mockResolvedValue({ chainId: 80002, vaultAddress, executor, vault, provider }); mocks.contract.mockReturnValue(executor);
    mocks.payout.mockResolvedValue(payout());
  });

  it('không đọc khoản chi từ Executor khác mốc tổng cung đã lưu', async () => {
    await normal();
    await expect(readTreasuryPayoutSnapshot({ ...chain, executorAddress: wallet })).rejects.toMatchObject({ errorCode: 'CHAIN_BINDING_MISMATCH' });
    expect(executor.getRequest).not.toHaveBeenCalled();
    expect(mocks.payout).not.toHaveBeenCalled();
  });

  it('700→640: tiền 60.000 đã chuyển chưa burn là khoản trừ đúng một lần', async () => {
    await normal();
    expect(await readTreasuryPayoutSnapshot(chain)).toMatchObject({ unfinalizedPayoutsVnd: '60000', evidenceComplete: true, issues: [] });
    expect(executor.getRequest).toHaveBeenCalledWith(1, { blockTag: 100 });
    expect(mocks.payout).toHaveBeenCalledWith('normal-1');
    expect(await DisbursementMongoModel.findOne({}).lean()).toMatchObject({ status: 'EXECUTING' });
  });
  it('burn đã phản ánh trong tổng cung thì không trừ 60.000 lần hai dù DB chưa cập nhật', async () => {
    await normal(); executor.getRequest.mockResolvedValue({ exists: true, projectId: 7n, amount: 60000n, beneficiaryAddress: wallet, status: 4n, executedAt: 100n });
    expect(await readTreasuryPayoutSnapshot(chain)).toMatchObject({ unfinalizedPayoutsVnd: '0', evidenceComplete: true });
  });
  it.each(['PROCESSING', 'FAILED', 'UNKNOWN', 'NOT_FOUND'])('trạng thái ngân hàng %s không được suy diễn chưa chi', async state => {
    await normal(); mocks.payout.mockResolvedValue(state === 'NOT_FOUND' ? { found: false } : payout('normal-1', 'bank-tx-1', state));
    expect(await readTreasuryPayoutSnapshot(chain)).toMatchObject({ unfinalizedPayoutsVnd: null, evidenceComplete: false, issues: ['PAYOUT_STATUS_UNCERTAIN'] });
  });
  it.each(['amount', 'recipient', 'reference', 'pagination', 'timeout'])('provider %s sai không tạo khoản trừ', async failure => {
    await normal(); const response = payout();
    if (failure === 'amount') response.rawPayload.data.payouts[0].transactions[0].amount = 60001;
    if (failure === 'recipient') response.rawPayload.data.payouts[0].transactions[0].toAccountNumber = 'other';
    if (failure === 'reference') response.rawPayload.data.payouts[0].transactions[0].referenceId = 'other';
    if (failure === 'pagination') response.rawPayload.data.pagination.hasMore = true;
    mocks.payout.mockResolvedValue(response); if (failure === 'timeout') mocks.payout.mockRejectedValue(new Error('private-provider-detail'));
    const result = await readTreasuryPayoutSnapshot(chain);
    expect(result).toMatchObject({ unfinalizedPayoutsVnd: null, evidenceComplete: false, issues: ['PAYOUT_SOURCE_UNVERIFIED'] });
    expect(JSON.stringify(result)).not.toContain('private');
  });
  it('deployment cũ hoặc thiếu binding không được bỏ qua như khoản bằng không', async () => {
    await normal({ chainId: 1 });
    expect(await readTreasuryPayoutSnapshot(chain)).toMatchObject({ unfinalizedPayoutsVnd: null, evidenceComplete: false, issues: ['PAYOUT_SOURCE_UNVERIFIED'] });
    expect(mocks.payout).not.toHaveBeenCalled();
  });
  it('CERF đã dispatch vẫn được tìm dù trạng thái hồ sơ chậm cập nhật', async () => {
    await emergency(); expect(await readTreasuryPayoutSnapshot(chain)).toMatchObject({ unfinalizedPayoutsVnd: '60000', evidenceComplete: true, sourceCount: 1 });
    expect(vault.getRequest).toHaveBeenCalledWith('1', { blockTag: 100 });
  });
  it('CERF reservation chưa dispatch không trừ tiền ngân hàng', async () => {
    await emergency(false); expect(await readTreasuryPayoutSnapshot(chain)).toMatchObject({ unfinalizedPayoutsVnd: '0', evidenceComplete: true });
    expect(mocks.payout).not.toHaveBeenCalled();
  });
  it('CERF finalized không trừ lại và không dựa vào finalizedTransactionHash DB', async () => {
    await emergency(); const request = await vault.getRequest(); vault.getRequest.mockResolvedValue({ ...request, executed: true });
    expect(await readTreasuryPayoutSnapshot(chain)).toMatchObject({ unfinalizedPayoutsVnd: '0', evidenceComplete: true });
  });
  it('một mã giao dịch ngân hàng không bù trừ cho hai hồ sơ', async () => {
    await normal(); await emergency(); mocks.payout.mockImplementation(async reference => payout(reference));
    expect(await readTreasuryPayoutSnapshot(chain)).toMatchObject({ unfinalizedPayoutsVnd: null, evidenceComplete: false, issues: ['PAYOUT_DUPLICATE_SOURCE'] });
  });
  it('thiếu hồ sơ cho execution đã dispatch vẫn báo thiếu, không làm biến mất khoản chi', async () => {
    await emergency(); await EmergencyDisbursementMongoModel.deleteMany({});
    expect(await readTreasuryPayoutSnapshot(chain)).toMatchObject({ sourceCount: 1, evidenceComplete: false, issues: ['PAYOUT_SOURCE_UNVERIFIED'] });
  });
  it('reorg trong lúc kiểm PayOS làm hủy kết quả snapshot', async () => {
    await normal(); provider.getBlock.mockResolvedValueOnce({ hash: chain.blockHash }).mockResolvedValue({ hash: id('new-fork') });
    await expect(readTreasuryPayoutSnapshot(chain)).rejects.toMatchObject({ errorCode: 'CHAIN_UNCONFIRMED' });
  });
  it('101 hồ sơ qua nhiều trang vẫn trừ đủ, không lặp nguồn ở biên trang', async () => {
    await normal(); const first = (await DisbursementMongoModel.findOne({}).lean())!;
    await DisbursementMongoModel.collection.insertMany(Array.from({ length: 100 }, (_, index) => ({ ...first, _id: undefined,
      requestId: `normal-${index + 2}`, onChainRequestId: index + 2 })));
    mocks.payout.mockImplementation(async reference => payout(reference, `bank-${reference}`));
    expect(await readTreasuryPayoutSnapshot(chain)).toMatchObject({ unfinalizedPayoutsVnd: '6060000', sourceCount: 101, evidenceComplete: true, issues: [] });
    expect(mocks.payout).toHaveBeenCalledTimes(101);
    expect(new Set(mocks.payout.mock.calls.map(call => call[0])).size).toBe(101);
  });
  it('hết thời gian trước đọc hồ sơ không tạo khoản trừ bằng không', async () => {
    await normal();
    expect(await readTreasuryPayoutSnapshot(chain, Date.now() - 1)).toMatchObject({ unfinalizedPayoutsVnd: null, evidenceComplete: false, issues: ['PAYOUT_READ_DEADLINE'] });
    expect(mocks.payout).not.toHaveBeenCalled();
  });
  it('tiền vào và tiền ra dùng cùng snapshot Mongo dù hồ sơ chi đổi giữa hai adapter', async () => {
    await normal();
    const session = await mongoose.startSession({ snapshot: true, causalConsistency: false });
    const deadlineAt = Date.now() + 45000;
    try {
      await readTreasuryIncomingSnapshot({ chainId: 80002, vaultAddress, cutoff: new Date() }, deadlineAt, session);
      expect(session.hasEnded).toBe(false);
      await DisbursementMongoModel.updateOne({}, { $set: { amount: 60001 } });
      expect(await readTreasuryPayoutSnapshot(chain, deadlineAt, session)).toMatchObject({ unfinalizedPayoutsVnd: '60000', evidenceComplete: true });
      expect(session.hasEnded).toBe(false);
    } finally { await session.endSession(); }
    expect(await readTreasuryPayoutSnapshot(chain)).toMatchObject({ unfinalizedPayoutsVnd: null, evidenceComplete: false, issues: ['PAYOUT_SOURCE_UNVERIFIED'] });
  });

  it('61 nguồn, serialize cursor và mở reader mới giữ mốc cũ; retry không thiếu hoặc lặp ở biên trang', async () => {
    await normalBatch(61);
    const firstReader = await TreasuryMongoSnapshotReader.open();
    const anchor = JSON.parse(JSON.stringify(firstReader.anchor));
    const first = await readTreasuryPayoutPage(chain, firstReader);
    expect(first).toMatchObject({ sourceCount: 25, scannedCount: 25, done: false, unfinalizedPayoutsVnd: '1500000' });
    await firstReader.close();
    await DisbursementMongoModel.updateMany({}, { $set: { amount: 60001 } });
    const reader = await TreasuryMongoSnapshotReader.open({ anchor });
    try {
      const retry = await readTreasuryPayoutPage(chain, reader);
      expect(retry.transfers).toEqual(first.transfers); expect(retry.nextCursor).toEqual(first.nextCursor);
      const all = [...first.transfers]; let cursor = first.nextCursor;
      for (let step = 0; step < 10 && cursor.phase !== 'DONE'; step += 1) {
        const page = await readTreasuryPayoutPage(chain, reader, JSON.parse(JSON.stringify(cursor)));
        expect(page.issues).toEqual([]); all.push(...page.transfers); cursor = page.nextCursor;
      }
      expect(cursor.phase).toBe('DONE'); expect(all).toHaveLength(61); expect(new Set(all.map(item => item.sourceKey)).size).toBe(61);
      expect(all.reduce((sum, item) => sum + BigInt(item.unfinalizedAmountVnd), 0n)).toBe(3660000n);
      expect(JSON.stringify(first)).not.toContain('private'); expect(JSON.stringify(first)).not.toContain('bank-normal');
    } finally { await reader.close(); }
    expect(await readTreasuryPayoutSnapshot(chain)).toMatchObject({ evidenceComplete: false, unfinalizedPayoutsVnd: null });
  });

  it('50 hồ sơ chưa duyệt không giữ cursor tại chỗ hoặc che khoản đã chi cuối lịch sử', async () => {
    await normalBatch(50, { status: 'PENDING_APPROVAL', payosTransferAttemptCount: 0, transferIdempotencyKey: null });
    await normal({ requestId: 'paid-last', onChainRequestId: 51 });
    const reader = await TreasuryMongoSnapshotReader.open();
    try {
      const first = await readTreasuryPayoutPage(chain, reader);
      const second = await readTreasuryPayoutPage(chain, reader, first.nextCursor);
      expect(first).toMatchObject({ scannedCount: 25, sourceCount: 0, done: false });
      expect(second).toMatchObject({ scannedCount: 25, sourceCount: 0, done: false });
      expect(second.nextCursor.afterId).not.toBe(first.nextCursor.afterId);
      const last = await readTreasuryPayoutPage(chain, reader, second.nextCursor);
      expect(last).toMatchObject({ scannedCount: 1, sourceCount: 1, unfinalizedPayoutsVnd: '60000' });
    } finally { await reader.close(); }
  });

  it('mã provider trùng giữa trang đầu và trang sau không được cộng hai lần', async () => {
    await normalBatch(26);
    mocks.payout.mockImplementation(async reference => payout(reference, ['normal-1', 'normal-26'].includes(reference) ? 'duplicate' : `bank-${reference}`));
    expect(await readTreasuryPayoutSnapshot(chain)).toMatchObject({ sourceCount: 26, evidenceComplete: false,
      unfinalizedPayoutsVnd: null, issues: ['PAYOUT_DUPLICATE_SOURCE'] });
  });

  it('trang đúng 25 cần đọc thêm trang rỗng và pha CERF trước khi DONE', async () => {
    await normalBatch(25);
    const reader = await TreasuryMongoSnapshotReader.open();
    try {
      const first = await readTreasuryPayoutPage(chain, reader);
      expect(first.nextCursor.phase).toBe('NORMAL');
      const empty = await readTreasuryPayoutPage(chain, reader, first.nextCursor);
      expect(empty).toMatchObject({ sourceCount: 0, done: false, nextCursor: { phase: 'CERF', afterId: null } });
      expect(await readTreasuryPayoutPage(chain, reader, empty.nextCursor)).toMatchObject({ done: true, nextCursor: { phase: 'DONE' } });
    } finally { await reader.close(); }
  });

  it('vendor và hồ sơ CERF đổi sau lưu mốc vẫn đọc tuple cũ qua phiên reader mới', async () => {
    await emergency();
    const firstReader = await TreasuryMongoSnapshotReader.open();
    const first = await readTreasuryPayoutPage(chain, firstReader);
    const anchor = JSON.parse(JSON.stringify(firstReader.anchor)); await firstReader.close();
    await mongoose.model('EmergencyVendor').updateOne({}, { $set: { bankAccountNumber: 'changed-account' } });
    await EmergencyDisbursementMongoModel.updateOne({}, { $set: { amount: 60001 } });
    const reader = await TreasuryMongoSnapshotReader.open({ anchor });
    try {
      expect(await readTreasuryPayoutPage(chain, reader, JSON.parse(JSON.stringify(first.nextCursor)))).toMatchObject({
        sourceCount: 1, done: true, unfinalizedPayoutsVnd: '60000', issues: [] });
    } finally { await reader.close(); }
    expect(await readTreasuryPayoutSnapshot(chain)).toMatchObject({ evidenceComplete: false, unfinalizedPayoutsVnd: null });
  });

  it('51 execution CERF qua ba trang giữ đủ commitment và không bỏ nguồn cuối', async () => {
    await emergency();
    const vendor = (await mongoose.model('EmergencyVendor').findOne({}).lean<EmergencyVendorRecord>())!;
    const record = (await EmergencyDisbursementMongoModel.findOne({}).lean())!;
    const execution = (await mongoose.model('EmergencyExecution').findOne({}).lean<EmergencyExecutionRecord>())!;
    const requests = new Map<string, string>([['1', execution.vendorRef]]);
    const records = Array.from({ length: 50 }, (_, index) => ({ ...record, _id: undefined,
      emergencyRequestId: `emergency-${index + 2}`, vndmsAttestationId: `attestation-${index + 2}` }));
    await EmergencyDisbursementMongoModel.collection.insertMany(records);
    await mongoose.model('EmergencyExecution').collection.insertMany(records.map((row, index) => {
      const onChainRequestId = String(index + 2);
      const vendorRef = emergencyVendorCommitment(row.emergencyRequestId, vendor);
      requests.set(onChainRequestId, vendorRef);
      return { ...execution, _id: undefined, emergencyRequestId: row.emergencyRequestId, onChainRequestId, vendorRef };
    }));
    vault.getRequest.mockImplementation(async requestId => ({ exists: true, projectId: 7n, amount: 60000n, vendorRef: requests.get(requestId), executed: false, approved: true }));
    mocks.payout.mockImplementation(async reference => payout(reference, `bank-${reference}`));
    expect(await readTreasuryPayoutSnapshot(chain)).toMatchObject({ sourceCount: 51, evidenceComplete: true, unfinalizedPayoutsVnd: '3060000', issues: [] });
    expect(mocks.payout).toHaveBeenCalledTimes(51); expect(new Set(mocks.payout.mock.calls.map(call => call[0])).size).toBe(51);
  });

  it('cấu hình PayOS đổi trong GET làm loại cả trang dù provider trả thành công', async () => {
    await normal(); mocks.payout.mockImplementation(async () => { vi.stubEnv('PAYOS_TRANSFER_CLIENT_ID', 'changed'); return payout(); });
    const reader = await TreasuryMongoSnapshotReader.open();
    try { await expect(readTreasuryPayoutPage(chain, reader)).rejects.toMatchObject({ errorCode: 'CHAIN_UNCONFIRMED' }); }
    finally { await reader.close(); }
  });

  it('không quá bốn truy vấn provider đồng thời trong một trang', async () => {
    await normalBatch(25); let active = 0; let maximum = 0;
    mocks.payout.mockImplementation(async reference => {
      active += 1; maximum = Math.max(maximum, active); await new Promise(resolve => setTimeout(resolve, 1)); active -= 1;
      return payout(reference, `bank-${reference}`);
    });
    expect(await readTreasuryPayoutSnapshot(chain)).toMatchObject({ evidenceComplete: true, sourceCount: 25 });
    expect(maximum).toBe(4);
  });

  it('hết giờ sau gọi một phần provider không tiến cursor hoặc trả transfers một phần; retry đọc đủ', async () => {
    await normalBatch(25); const reader = await TreasuryMongoSnapshotReader.open(); const deadline = Date.now() + 10000;
    const clock = vi.spyOn(Date, 'now');
    mocks.payout.mockImplementation(async reference => { clock.mockReturnValue(deadline + 1); return payout(reference, `bank-${reference}`); });
    try {
      const page = await readTreasuryPayoutPage(chain, reader, undefined, deadline);
      expect(page).toMatchObject({ done: false, nextCursor: { phase: 'NORMAL', afterId: null }, transfers: [], unfinalizedPayoutsVnd: null, issues: ['PAYOUT_READ_DEADLINE'] });
      clock.mockRestore(); mocks.payout.mockImplementation(async reference => payout(reference, `bank-${reference}`));
      expect(await readTreasuryPayoutPage(chain, reader, page.nextCursor)).toMatchObject({ sourceCount: 25, unfinalizedPayoutsVnd: '1500000', issues: [] });
    } finally { clock.mockRestore(); await reader.close(); }
  });

  it.each(['phase', 'id', 'scope', 'extra', 'null'])('cursor %s sai bị chặn trước RPC', async failure => {
    const reader = await TreasuryMongoSnapshotReader.open();
    try {
      const first = await readTreasuryPayoutPage(chain, reader); mocks.context.mockClear();
      const cursor = (failure === 'null' ? null : { ...first.nextCursor, ...(failure === 'phase' ? { phase: 'UNKNOWN' } : failure === 'id' ? { afterId: 'bad' }
        : failure === 'scope' ? { scopeKey: id('other-scope') } : { ignored: true }) }) as TreasuryPayoutCursor;
      await expect(readTreasuryPayoutPage(chain, reader, cursor)).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
      expect(mocks.context).not.toHaveBeenCalled();
    } finally { await reader.close(); }
  });

  it.each(['PAYOS_TREASURY_ACCOUNT_NUMBER', 'PAYOS_TRANSFER_API_KEY', 'PAYOS_TRANSFER_CHECKSUM_KEY'])('đổi %s không dùng cursor cũ', async name => {
    const reader = await TreasuryMongoSnapshotReader.open();
    try {
      const first = await readTreasuryPayoutPage(chain, reader); vi.stubEnv(name, 'changed');
      await expect(readTreasuryPayoutPage(chain, reader, first.nextCursor)).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
    } finally { await reader.close(); }
  });

  it('cursor không dùng được với Mongo anchor hoặc block hash khác', async () => {
    const reader = await TreasuryMongoSnapshotReader.open();
    try {
      const first = await readTreasuryPayoutPage(chain, reader);
      await normal(); const other = await TreasuryMongoSnapshotReader.open();
      try { await expect(readTreasuryPayoutPage(chain, other, first.nextCursor)).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' }); }
      finally { await other.close(); }
      await expect(readTreasuryPayoutPage({ ...chain, blockHash: id('other') }, reader, first.nextCursor)).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
    } finally { await reader.close(); }
  });

  it('khóa _id không phải ObjectId bị từ chối, kể cả hồ sơ chưa chi', async () => {
    // Cố ý bỏ qua kiểu ObjectId của driver để tái hiện dữ liệu legacy sai kiểu BSON.
    await DisbursementMongoModel.collection.insertOne({ _id: 'legacy-key' as unknown as mongoose.mongo.ObjectId, requestId: 'legacy', status: 'PENDING_APPROVAL' });
    const reader = await TreasuryMongoSnapshotReader.open();
    try { await expect(readTreasuryPayoutPage(chain, reader)).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' }); }
    finally { await reader.close(); }
    expect(mocks.payout).not.toHaveBeenCalled();
  });
});
