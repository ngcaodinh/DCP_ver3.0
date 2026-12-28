import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Interface, TypedDataEncoder, Wallet, id } from 'ethers';

const mocks = vi.hoisted(() => ({ user: vi.fn(), record: vi.fn(), context: vi.fn(), request: vi.fn(), receipt: vi.fn(), bank: vi.fn(), cancelled: vi.fn() }));
vi.mock('../../models/authModel', () => ({ findUserById: mocks.user }));
vi.mock('../../models/emergencyDisbursementModel', () => ({ findEmergencyDisbursementById: mocks.record, markEmergencyDisbursementCancelled: mocks.cancelled }));
vi.mock('../../services/emergencyChain.service', async original => ({ ...await original<typeof import('../../services/emergencyChain.service')>(), getEmergencyChainContext: mocks.context, readEmergencyChainRequest: mocks.request, getEmergencyReceipt: mocks.receipt }));
vi.mock('../../services/payosService', () => ({ getPayosTransferStatusByReferenceId: mocks.bank }));

import { EMERGENCY_VAULT_ABI } from '../../services/emergencyChain.service';
import { prepareEmergencyCancellation, prepareEmergencyCancellationSignature, startEmergencyCancellation } from '../../services/emergencyCancellation.service';
import { confirmEmergencyRecovery, getEmergencyRecoveryProgress, prepareEmergencyRecovery, prepareEmergencyRecoverySignature, startEmergencyRecovery, submitEmergencyRecoverySignature } from '../../services/emergencyRecovery.service';
import { bindEmergencyExecution, claimEmergencyPayout, findEmergencyExecution, updateEmergencyExecution } from '../../models/emergencyExecutionModel';
import { findEmergencyCancellationSignatures } from '../../models/emergencyCancellationSignatureModel';

let mongo: MongoMemoryServer;
const wallets = Array.from({ length: 10 }, () => Wallet.createRandom());
const vaultAddress = '0x1111111111111111111111111111111111111111';
const abi = new Interface(EMERGENCY_VAULT_ABI);
const reason = 'Ví ký gốc đã mất khả dụng, cần Ủy ban hiện tại khôi phục.';
const requestId = '11111111-1111-4111-8111-111111111111';
const vendorRef = id('vendor');
const roles = ['executive_chair', 'executive_member', 'regulatory', 'executive_chair', 'executive_member', 'executive_member', 'executive_member', 'executive_member', 'regulatory', 'admin'];
const users = wallets.map((wallet, index) => ({ id: `user-${index}`, role: roles[index], accountStatus: 'ACTIVE', governanceWalletAddress: wallet.address }));
const chainRequest = { exists: true, projectId: 1n, amount: 100n, vendorRef, drawnMember: wallets[1].address, committeeEpoch: 7n,
  memberResponseDeadline: 1n, approved: true, expired: false, executed: false };
const governance = { getSeats: vi.fn(), committeeEpoch: vi.fn(), paused: vi.fn() };
const vault = { hasRole: vi.fn() };
const context = { chainId: 80002, vaultAddress, provider: { getBlockNumber: async () => 100 }, governance, vault };

/** Tạo log ABI thật để receipt recovery phải khớp request và lý do. */
function eventLog(event: string, values: unknown[]) {
  return { address: vaultAddress, ...abi.encodeEventLog(abi.getEvent(event)!, values) };
}

/** Chuẩn bị và ký thật bằng năm ví nhiệm kỳ mới cùng Regulatory độc lập. */
async function signRecovery(indices = [3, 4, 5, 6, 7, 8]): Promise<void> {
  for (const index of indices) {
    const payload = await prepareEmergencyRecoverySignature(users[index].id, requestId);
    await submitEmergencyRecoverySignature(users[index].id, requestId, payload.signingRequestId,
      await wallets[index].signTypedData(payload.domain, payload.types, payload.value));
  }
}

describe('B1 recovery 5/5 + Regulatory, Mongo và chữ ký thật', () => {
  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri());
    await Promise.all(['EmergencyExecution', 'EmergencyCancellationSignature', 'EmergencyRecoverySignature'].map(name => mongoose.model(name).init()));
  });
  afterAll(async () => { await mongoose.disconnect(); await mongo?.stop(); });
  afterEach(() => vi.useRealTimers());
  beforeEach(async () => {
    vi.resetAllMocks();
    await Promise.all(['EmergencyExecution', 'EmergencyCancellationSignature', 'EmergencyRecoverySignature'].map(name => mongoose.model(name).deleteMany({})));
    mocks.user.mockImplementation(async (userId: string) => users.find(user => user.id === userId));
    mocks.record.mockResolvedValue({ emergencyRequestId: requestId, projectId: '1', amount: 100, createdBy: 'org', timeCriticalAt: new Date(0) });
    mocks.context.mockResolvedValue(context);
    vault.hasRole.mockImplementation(async (role: string, wallet: string) => role === id('FINALIZER_ROLE') ? wallet === wallets[9].address : wallet === wallets[8].address);
    governance.getSeats.mockResolvedValue([wallets.slice(3, 8).map(wallet => wallet.address), [1n, 2n, 2n, 2n, 2n]]);
    governance.committeeEpoch.mockResolvedValue(8n);
    governance.paused.mockResolvedValue(false);
    mocks.request.mockResolvedValue({ ...chainRequest });
    mocks.receipt.mockResolvedValue({ logs: [eventLog('EmergencyApproved', [42, 1, 100, vendorRef, ...wallets.slice(0, 3).map(wallet => wallet.address)])] });
    mocks.bank.mockResolvedValue({ found: false });
    await bindEmergencyExecution({ emergencyRequestId: requestId, chainId: 80002, vaultAddress, onChainRequestId: '42', vendorRef, creationTransactionHash: '0xcreate' });
    await updateEmergencyExecution(requestId, { approvalTransactionHash: '0xapprove' });
  });

  it('mở recovery, đủ sáu ví mới, calldata và receipt đóng idempotent; không cần ba ví cũ', async () => {
    await startEmergencyCancellation('user-9', requestId, reason);
    await startEmergencyRecovery('user-9', requestId);
    await startEmergencyRecovery('user-9', requestId);
    await signRecovery();
    const payload = await prepareEmergencyRecovery('user-9', requestId);
    const parsed = abi.parseTransaction(payload)!;
    const execution = (await findEmergencyExecution(requestId))!;
    expect(parsed.name).toBe('recoverApprovedEmergency');
    expect(parsed.args[0]).toBe(42n);
    expect(parsed.args[1]).toBe(execution.cancellation!.reasonHash);
    expect(Array.from(parsed.args[2], (item: { signer: string }) => item.signer)).toEqual(wallets.slice(3, 8).map(wallet => wallet.address));
    expect(parsed.args[3].signer).toBe(wallets[8].address);
    expect(await getEmergencyRecoveryProgress(await mocks.context(), execution)).toMatchObject({ committeeEpoch: '8', committeeSigners: wallets.slice(3, 8).map(wallet => wallet.address), regulatorySigned: true, paused: false });
    expect(governance.getSeats).toHaveBeenCalledWith({ blockTag: 100 });
    mocks.request.mockResolvedValue({ ...chainRequest, expired: true, approved: false });
    mocks.receipt.mockImplementation(async (_context, hash) => hash === '0xapprove' ? { logs: [eventLog('EmergencyApproved', [42, 1, 100, vendorRef, ...wallets.slice(0, 3).map(wallet => wallet.address)])] } : { logs: [
      eventLog('EmergencyCancelled', [42, 1, vendorRef, execution.cancellation!.reasonHash]),
      eventLog('EmergencyRecovered', [42, 1, vendorRef, execution.cancellation!.reasonHash, 8, wallets[8].address])
    ] });
    await confirmEmergencyRecovery('user-9', requestId, '0xrecover');
    await confirmEmergencyRecovery('user-9', requestId, '0xrecover');
    expect((await findEmergencyExecution(requestId))?.cancelledTransactionHash).toBe('0xrecover');
    expect(mocks.cancelled).toHaveBeenCalledWith(requestId);
    expect(await claimEmergencyPayout(requestId)).toBe(false);
  });

  it('chuyển recovery không mở lại worker và không cấp chữ ký/calldata hủy thường', async () => {
    await startEmergencyCancellation('user-9', requestId, reason);
    await startEmergencyRecovery('user-9', requestId);
    expect(await claimEmergencyPayout(requestId)).toBe(false);
    await expect(prepareEmergencyCancellationSignature('user-0', requestId)).rejects.toMatchObject({ errorCode: 'CANCELLATION_UNAVAILABLE' });
    await expect(prepareEmergencyCancellation('user-9', requestId)).rejects.toBeInstanceOf(Error);
    expect(await findEmergencyCancellationSignatures(requestId)).toEqual([]);
  });

  it('phải giữ trước dispatch và chỉ FINALIZER hiện hành được mở recovery', async () => {
    await expect(startEmergencyRecovery('user-9', requestId)).rejects.toMatchObject({ errorCode: 'CANCELLATION_UNAVAILABLE' });
    await startEmergencyCancellation('user-9', requestId, reason);
    await expect(startEmergencyRecovery('user-3', requestId)).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
    vault.hasRole.mockResolvedValue(false);
    await expect(startEmergencyRecovery('user-9', requestId)).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
  });

  it.each(['PROCESSING', 'FAILED', 'SUCCESS'] as const)('đã dispatch/%s không được recovery', async payoutStatus => {
    await claimEmergencyPayout(requestId);
    await updateEmergencyExecution(requestId, { payoutStatus });
    await expect(startEmergencyRecovery('user-9', requestId)).rejects.toMatchObject({ errorCode: 'CANCELLATION_UNAVAILABLE' });
  });

  it.each([{ indices: [3, 4, 5, 6, 8] }, { indices: [3, 4, 5, 6, 7] }])('thiếu một ghế hoặc Regulatory không cấp calldata: $indices', async ({ indices }) => {
    await startEmergencyCancellation('user-9', requestId, reason);
    await startEmergencyRecovery('user-9', requestId);
    await signRecovery(indices);
    await expect(prepareEmergencyRecovery('user-9', requestId)).rejects.toMatchObject({ errorCode: 'SIGNATURES_REQUIRED' });
    expect(mocks.bank).not.toHaveBeenCalled();
  });

  it('ví nhiệm kỳ cũ hoặc Regulatory nằm trong Ủy ban không nhận challenge', async () => {
    await startEmergencyCancellation('user-9', requestId, reason);
    await startEmergencyRecovery('user-9', requestId);
    await expect(prepareEmergencyRecoverySignature('user-0', requestId)).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
    mocks.user.mockImplementation(async (userId: string) => userId === 'user-8' ? { ...users[8], governanceWalletAddress: wallets[4].address } : users.find(user => user.id === userId));
    await expect(prepareEmergencyRecoverySignature('user-8', requestId)).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
  });

  it('đổi epoch vô hiệu chữ ký đã nộp và tiến độ cũ, yêu cầu ký lại', async () => {
    await startEmergencyCancellation('user-9', requestId, reason);
    await startEmergencyRecovery('user-9', requestId);
    await signRecovery();
    governance.committeeEpoch.mockResolvedValue(9n);
    const progress = await getEmergencyRecoveryProgress(await mocks.context(), (await findEmergencyExecution(requestId))!);
    expect(progress).toMatchObject({ committeeEpoch: '9', committeeSigners: [], regulatorySigned: false });
    await expect(prepareEmergencyRecovery('user-9', requestId)).rejects.toMatchObject({ errorCode: 'SIGNATURES_REQUIRED' });
  });

  it('hơn 50 phiếu lịch sử không che mất chữ ký của năm ghế nhiệm kỳ hiện tại', async () => {
    await startEmergencyCancellation('user-9', requestId, reason);
    await startEmergencyRecovery('user-9', requestId);
    await signRecovery();
    const model = mongoose.model('EmergencyRecoverySignature');
    const template = await model.findOne({ signer: wallets[3].address }).lean<Record<string, unknown>>().exec();
    const { _id: _oldId, ...base } = template!;
    await model.collection.insertMany(Array.from({ length: 51 }, (_, index) => ({ ...base,
      signingRequestId: `historical-${index}`, userId: `historical-${index}`, signer: `0x${(index + 100).toString(16).padStart(40, '0')}`,
      recoveryCommitteeEpoch: String(index + 100)
    })));
    await expect(prepareEmergencyRecovery('user-9', requestId)).resolves.toMatchObject({ chainId: 80002, to: vaultAddress });
    const progress = await getEmergencyRecoveryProgress(await mocks.context(), (await findEmergencyExecution(requestId))!);
    expect(progress.committeeSigners).toHaveLength(5);
    expect(progress.regulatorySigned).toBe(true);
  });

  it.each(['epoch', 'pause', 'timeout', 'found', 'expired', 'regulatory_revoked'])('không cấp calldata khi %s xảy ra trong lúc GET ngân hàng', async failure => {
    await startEmergencyCancellation('user-9', requestId, reason);
    await startEmergencyRecovery('user-9', requestId);
    await signRecovery();
    mocks.bank.mockImplementation(async () => {
      if (failure === 'epoch') governance.committeeEpoch.mockResolvedValue(9n);
      if (failure === 'pause') governance.paused.mockResolvedValue(true);
      if (failure === 'regulatory_revoked') vault.hasRole.mockResolvedValue(false);
      if (failure === 'timeout') throw new Error('Provider timeout');
      if (failure === 'expired') { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(Date.now() + 3_601_000); }
      return { found: failure === 'found' };
    });
    await expect(prepareEmergencyRecovery('user-9', requestId)).rejects.toBeInstanceOf(Error);
    expect(await claimEmergencyPayout(requestId)).toBe(false);
  });

  it('chữ ký hủy thường, sửa amount và replay không vượt challenge recovery riêng', async () => {
    await startEmergencyCancellation('user-9', requestId, reason);
    const oldPayload = await prepareEmergencyCancellationSignature('user-0', requestId);
    await startEmergencyRecovery('user-9', requestId);
    await expect(submitEmergencyRecoverySignature('user-0', requestId, oldPayload.signingRequestId, '0x12')).rejects.toMatchObject({ errorCode: 'SIGNING_REQUEST_INVALID' });
    const payload = await prepareEmergencyRecoverySignature('user-3', requestId);
    expect(payload.value).toMatchObject({ approvalCommitteeEpoch: '7', recoveryCommitteeEpoch: '8' });
    const wrong = await wallets[3].signTypedData(payload.domain, payload.types, { ...payload.value, amount: '101' });
    await expect(submitEmergencyRecoverySignature('user-3', requestId, payload.signingRequestId, wrong)).rejects.toMatchObject({ errorCode: 'INVALID_SIGNATURE' });
    const signature = await wallets[3].signTypedData(payload.domain, payload.types, payload.value);
    await submitEmergencyRecoverySignature('user-3', requestId, payload.signingRequestId, signature);
    await expect(submitEmergencyRecoverySignature('user-3', requestId, payload.signingRequestId, signature)).rejects.toMatchObject({ errorCode: 'SIGNING_REQUEST_INVALID' });
  });

  it('receipt chỉ có EmergencyCancelled không đủ để xác nhận recovery', async () => {
    await startEmergencyCancellation('user-9', requestId, reason);
    await startEmergencyRecovery('user-9', requestId);
    const execution = (await findEmergencyExecution(requestId))!;
    mocks.request.mockResolvedValue({ ...chainRequest, expired: true, approved: false });
    mocks.receipt.mockResolvedValueOnce({ logs: [eventLog('EmergencyApproved', [42, 1, 100, vendorRef, ...wallets.slice(0, 3).map(wallet => wallet.address)])] })
      .mockResolvedValueOnce({ logs: [eventLog('EmergencyCancelled', [42, 1, vendorRef, execution.cancellation!.reasonHash])] });
    await expect(confirmEmergencyRecovery('user-9', requestId, '0xrecover')).rejects.toMatchObject({ errorCode: 'CHAIN_BINDING_MISMATCH' });
    expect((await findEmergencyExecution(requestId))?.cancelledTransactionHash).toBeNull();
  });

  it.each([true, false])('kiểm ERC-1271 bằng đúng digest recovery, magic hợp lệ=%s', async valid => {
    await startEmergencyCancellation('user-9', requestId, reason);
    await startEmergencyRecovery('user-9', requestId);
    const payload = await prepareEmergencyRecoverySignature('user-3', requestId);
    const walletAbi = new Interface(['function isValidSignature(bytes32,bytes) view returns (bytes4)']);
    const call = vi.fn(async ({ to, data }: { to: string; data: string }) => {
      expect(to).toBe(wallets[3].address);
      const decoded = walletAbi.parseTransaction({ data })!;
      expect(decoded.args[0]).toBe(TypedDataEncoder.hash(payload.domain, payload.types, payload.value));
      expect(decoded.args[1]).toBe('0x12');
      return walletAbi.encodeFunctionResult('isValidSignature', [valid ? '0x1626ba7e' : '0xffffffff']);
    });
    mocks.context.mockResolvedValue({ ...context, provider: { ...context.provider, call } });
    const submitting = submitEmergencyRecoverySignature('user-3', requestId, payload.signingRequestId, '0x12');
    if (valid) await expect(submitting).resolves.toBeUndefined();
    else await expect(submitting).rejects.toMatchObject({ errorCode: 'INVALID_SIGNATURE' });
    expect(call).toHaveBeenCalledOnce();
    expect(await findEmergencyCancellationSignatures(requestId, true)).toHaveLength(valid ? 1 : 0);
  });

  it('người khác không được nộp chữ ký challenge thuộc ví đủ quyền', async () => {
    await startEmergencyCancellation('user-9', requestId, reason);
    await startEmergencyRecovery('user-9', requestId);
    const payload = await prepareEmergencyRecoverySignature('user-3', requestId);
    const signature = await wallets[3].signTypedData(payload.domain, payload.types, payload.value);
    await expect(submitEmergencyRecoverySignature('user-4', requestId, payload.signingRequestId, signature)).rejects.toMatchObject({ errorCode: 'SIGNING_REQUEST_INVALID' });
    expect(await findEmergencyCancellationSignatures(requestId, true)).toEqual([]);
  });
});
