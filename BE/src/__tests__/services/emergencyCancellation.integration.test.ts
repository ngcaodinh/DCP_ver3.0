import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Interface, Wallet, id } from 'ethers';

const mocks = vi.hoisted(() => ({ user: vi.fn(), record: vi.fn(), context: vi.fn(), request: vi.fn(), receipt: vi.fn(), bank: vi.fn(), cancelled: vi.fn() }));
vi.mock('../../models/authModel', () => ({ findUserById: mocks.user }));
vi.mock('../../models/emergencyDisbursementModel', () => ({ findEmergencyDisbursementById: mocks.record, markEmergencyDisbursementCancelled: mocks.cancelled }));
vi.mock('../../services/emergencyChain.service', async original => ({ ...await original<typeof import('../../services/emergencyChain.service')>(), getEmergencyChainContext: mocks.context, readEmergencyChainRequest: mocks.request, getEmergencyReceipt: mocks.receipt }));
vi.mock('../../services/payosService', () => ({ getPayosTransferStatusByReferenceId: mocks.bank }));

import { EMERGENCY_VAULT_ABI } from '../../services/emergencyChain.service';
import { confirmEmergencyCancellation, prepareEmergencyCancellation, prepareEmergencyCancellationSignature, startEmergencyCancellation, submitEmergencyCancellationSignature } from '../../services/emergencyCancellation.service';
import { bindEmergencyExecution, claimEmergencyPayout, findEmergencyExecution, updateEmergencyExecution } from '../../models/emergencyExecutionModel';
import { findEmergencyCancellationSignatures } from '../../models/emergencyCancellationSignatureModel';

let mongo: MongoMemoryServer;
const wallets = Array.from({ length: 4 }, () => Wallet.createRandom());
const vaultAddress = '0x1111111111111111111111111111111111111111';
const abi = new Interface(EMERGENCY_VAULT_ABI);
const reason = 'Hủy khoản chưa gửi vì nhu cầu cứu trợ đã được đáp ứng.';
const requestId = '11111111-1111-4111-8111-111111111111';
const vendorRef = id('vendor');
const users = ['chair', 'member', 'regulatory', 'admin'].map((userId, index) => ({ id: userId, role: ['executive_chair', 'executive_member', 'regulatory', 'admin'][index], accountStatus: 'ACTIVE', governanceWalletAddress: wallets[index].address }));
const chainRequest = { exists: true, projectId: 1n, amount: 100n, vendorRef, drawnMember: wallets[1].address,
  committeeEpoch: 7n, memberResponseDeadline: 1n, approved: true, expired: false, executed: false };
const hasRole = vi.fn();

/** Dựng log thực bằng ABI để kiểm tuple và ba ví gốc trong receipt. */
function receipt(event: string, values: unknown[]) {
  return { logs: [{ address: vaultAddress, ...abi.encodeEventLog(abi.getEvent(event)!, values) }] };
}

/** Ba ví ký EIP-712 thật qua model Mongo thật, không mock bộ kiểm chữ ký hoặc CAS. */
async function signAll(): Promise<void> {
  for (let index = 0; index < 3; index++) {
    const payload = await prepareEmergencyCancellationSignature(users[index].id, requestId);
    const signature = await wallets[index].signTypedData(payload.domain, payload.types, payload.value);
    await submitEmergencyCancellationSignature(users[index].id, requestId, payload.signingRequestId, signature);
  }
}

describe('B1: cancellation trước dispatch, Mongo và chữ ký thật', () => {
  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri());
    await Promise.all([mongoose.model('EmergencyExecution').init(), mongoose.model('EmergencyCancellationSignature').init()]);
  });
  afterAll(async () => { await mongoose.disconnect(); await mongo?.stop(); });
  afterEach(() => vi.useRealTimers());
  beforeEach(async () => {
    vi.resetAllMocks();
    await Promise.all([mongoose.model('EmergencyExecution').deleteMany({}), mongoose.model('EmergencyCancellationSignature').deleteMany({})]);
    mocks.user.mockImplementation(async (userId: string) => users.find(user => user.id === userId));
    mocks.record.mockResolvedValue({ emergencyRequestId: requestId, projectId: '1', amount: 100, createdBy: 'org', timeCriticalAt: new Date(0) });
    mocks.context.mockResolvedValue({ chainId: 80002, vaultAddress, provider: {}, vault: { hasRole } });
    hasRole.mockResolvedValue(true);
    mocks.request.mockResolvedValue({ ...chainRequest });
    mocks.receipt.mockResolvedValue(receipt('EmergencyApproved', [42, 1, 100, vendorRef, ...wallets.slice(0, 3).map(wallet => wallet.address)]));
    mocks.bank.mockResolvedValue({ found: false });
    await bindEmergencyExecution({ emergencyRequestId: requestId, chainId: 80002, vaultAddress, onChainRequestId: '42', vendorRef, creationTransactionHash: '0xcreate' });
    await updateEmergencyExecution(requestId, { approvalTransactionHash: '0xapprove' });
  });

  it('giữ khoản chi → ba chữ ký gốc → calldata → receipt hủy; mốc cứu sinh cũ không cản khôi phục', async () => {
    await startEmergencyCancellation('admin', requestId, reason);
    await startEmergencyCancellation('admin', requestId, reason);
    expect(await claimEmergencyPayout(requestId)).toBe(false);
    await signAll();
    const transaction = await prepareEmergencyCancellation('admin', requestId);
    const parsed = abi.parseTransaction(transaction)!;
    const held = await findEmergencyExecution(requestId);
    expect(parsed.name).toBe('cancelApprovedEmergency');
    expect(parsed.args[0]).toBe(42n);
    expect(parsed.args[1]).toBe(held?.cancellation?.reasonHash);
    expect(parsed.args.slice(2).map(item => item.signer)).toEqual(wallets.slice(0, 3).map(wallet => wallet.address));
    mocks.request.mockResolvedValue({ ...chainRequest, approved: false, expired: true });
    mocks.receipt.mockImplementation(async (_context, hash) => hash === '0xapprove'
      ? receipt('EmergencyApproved', [42, 1, 100, vendorRef, ...wallets.slice(0, 3).map(wallet => wallet.address)])
      : receipt('EmergencyCancelled', [42, 1, vendorRef, held!.cancellation!.reasonHash]));
    await confirmEmergencyCancellation('admin', requestId, '0xcancel');
    await confirmEmergencyCancellation('admin', requestId, '0xcancel');
    expect((await findEmergencyExecution(requestId))?.cancelledTransactionHash).toBe('0xcancel');
    expect(mocks.cancelled).toHaveBeenCalledWith(requestId);
    expect(await claimEmergencyPayout(requestId)).toBe(false);
  });

  it('không cho người ngoài mở hủy hoặc admin thiếu FINALIZER giữ khoản chi', async () => {
    await expect(startEmergencyCancellation('chair', requestId, reason)).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
    hasRole.mockResolvedValue(false);
    await expect(startEmergencyCancellation('admin', requestId, reason)).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
    expect((await findEmergencyExecution(requestId))?.cancellation).toBeNull();
  });

  it.each(['PROCESSING', 'FAILED', 'SUCCESS'] as const)('sau claim/%s không mở hủy dù ngân hàng trả not-found', async payoutStatus => {
    await claimEmergencyPayout(requestId);
    await updateEmergencyExecution(requestId, { payoutStatus });
    await expect(startEmergencyCancellation('admin', requestId, reason)).rejects.toMatchObject({ errorCode: 'CANCELLATION_UNAVAILABLE' });
    expect(mocks.bank).not.toHaveBeenCalled();
  });

  it('không thay lý do hoặc dùng ví vận hành thay ví đã duyệt', async () => {
    await startEmergencyCancellation('admin', requestId, reason);
    await expect(startEmergencyCancellation('admin', requestId, 'Lý do thay thế không được phép ghi đè.')).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    await expect(prepareEmergencyCancellationSignature('admin', requestId)).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
    await expect(prepareEmergencyCancellation('admin', requestId)).rejects.toMatchObject({ errorCode: 'SIGNATURES_REQUIRED' });
  });

  it('chặn sửa payload, chữ ký approval và replay challenge hủy', async () => {
    await startEmergencyCancellation('admin', requestId, reason);
    const payload = await prepareEmergencyCancellationSignature('chair', requestId);
    const changed = await wallets[0].signTypedData(payload.domain, payload.types, { ...payload.value, amount: '101' });
    await expect(submitEmergencyCancellationSignature('chair', requestId, payload.signingRequestId, changed)).rejects.toMatchObject({ errorCode: 'INVALID_SIGNATURE' });
    const approvalTypes = { EmergencyApproval: payload.types.EmergencyCancellation.filter(field => field.name !== 'reasonHash') };
    const approvalSignature = await wallets[0].signTypedData(payload.domain, approvalTypes, payload.value);
    await expect(submitEmergencyCancellationSignature('chair', requestId, payload.signingRequestId, approvalSignature)).rejects.toMatchObject({ errorCode: 'INVALID_SIGNATURE' });
    const signature = await wallets[0].signTypedData(payload.domain, payload.types, payload.value);
    await submitEmergencyCancellationSignature('chair', requestId, payload.signingRequestId, signature);
    await expect(submitEmergencyCancellationSignature('chair', requestId, payload.signingRequestId, signature)).rejects.toMatchObject({ errorCode: 'SIGNING_REQUEST_INVALID' });
    expect(await findEmergencyCancellationSignatures(requestId)).toHaveLength(1);
  });

  it.each(['found', 'timeout'])('provider %s không cấp calldata và vẫn giữ khóa', async scenario => {
    await startEmergencyCancellation('admin', requestId, reason);
    await signAll();
    if (scenario === 'found') mocks.bank.mockResolvedValue({ found: true });
    else mocks.bank.mockRejectedValue(new Error('Provider timeout'));
    await expect(prepareEmergencyCancellation('admin', requestId)).rejects.toBeInstanceOf(Error);
    expect(await claimEmergencyPayout(requestId)).toBe(false);
    expect((await findEmergencyExecution(requestId))?.cancelledTransactionHash).toBeNull();
  });

  it('hết hạn chữ ký trong lúc GET ngân hàng thì phải ký lại, không mở khóa payout', async () => {
    await startEmergencyCancellation('admin', requestId, reason);
    await signAll();
    mocks.bank.mockImplementation(async () => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(Date.now() + 3_601_000); return { found: false }; });
    await expect(prepareEmergencyCancellation('admin', requestId)).rejects.toMatchObject({ errorCode: 'SIGNING_REQUEST_INVALID' });
    expect(await claimEmergencyPayout(requestId)).toBe(false);
  });

  it('receipt sai request hoặc lý do không đóng hồ sơ', async () => {
    await startEmergencyCancellation('admin', requestId, reason);
    mocks.request.mockResolvedValue({ ...chainRequest, approved: false, expired: true });
    mocks.receipt.mockResolvedValueOnce(receipt('EmergencyApproved', [42, 1, 100, vendorRef, ...wallets.slice(0, 3).map(wallet => wallet.address)]))
      .mockResolvedValueOnce(receipt('EmergencyCancelled', [43, 1, vendorRef, id('wrong')]));
    await expect(confirmEmergencyCancellation('admin', requestId, '0xcancel')).rejects.toMatchObject({ errorCode: 'CHAIN_BINDING_MISMATCH' });
    expect((await findEmergencyExecution(requestId))?.cancelledTransactionHash).toBeNull();
  });
});
