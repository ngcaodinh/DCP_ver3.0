import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Interface, id } from 'ethers';
import type { EmergencyDetail, EmergencySigningPayload } from '@/app/emergency-disbursement/emergencyApi';

const mocks = vi.hoisted(() => ({ connect: vi.fn(), network: vi.fn(), address: vi.fn(), sign: vi.fn(), send: vi.fn() }));
vi.mock('ethers', async original => ({
  ...await original<typeof import('ethers')>(),
  // Ví giả chỉ ghi nhận lời gọi; phép kiểm payload vẫn chạy bằng ethers thật.
  BrowserProvider: class {
    send = mocks.connect;
    getNetwork = mocks.network;
    /** Trả ví cố định để kiểm thời điểm trước khi gửi yêu cầu ký hoặc giao dịch. */
    async getSigner() {
      return { getAddress: mocks.address, signTypedData: mocks.sign, sendTransaction: mocks.send };
    }
  }
}));
import { sendEmergencyTransaction, signEmergencyApproval, signEmergencyCancellation, signEmergencyRecovery, signEmergencyGdacsException } from '@/app/emergency-disbursement/emergencyApi';

const address = '0x1111111111111111111111111111111111111111';
const vendorRef = `0x${'a'.repeat(64)}`;
const now = new Date('2026-09-26T00:00:00Z');
const deadline = String(Math.floor(now.getTime() / 1000) + 1800);
const detail = { deployment: { chainId: 80002, vaultAddress: address }, vendorRef, projectId: '123', amount: 100,
  timeCriticalAt: '2026-09-26T01:00:00Z', chain: { requestId: '7', drawnMember: address, committeeEpoch: '2',
    memberResponseDeadline: String(Math.floor(now.getTime() / 1000) + 7200), approved: false, executed: false, expired: false } } as EmergencyDetail;
const fields = [['requestId', 'uint256'], ['projectId', 'uint256'], ['amount', 'uint256'], ['vendorRef', 'bytes32'], ['drawnMember', 'address'], ['committeeEpoch', 'uint64'], ['nonce', 'uint256'], ['deadline', 'uint256']];
const signing: EmergencySigningPayload = { signingRequestId: 'challenge', signer: address,
  domain: { name: 'EmergencyReserveVault', version: '1', chainId: 80002, verifyingContract: address },
  types: { EmergencyApproval: fields.map(([name, type]) => ({ name, type })) },
  value: { requestId: '7', projectId: '123', amount: '100', vendorRef, drawnMember: address, committeeEpoch: '2', nonce: '1', deadline } };

describe('CERF kiểm lại hạn sau khi kết nối ví', () => {
  beforeEach(() => {
    vi.resetAllMocks(); vi.useFakeTimers(); vi.setSystemTime(now);
    vi.stubGlobal('ethereum', { request: vi.fn() });
    mocks.network.mockResolvedValue({ chainId: 80002n });
    mocks.address.mockResolvedValue(address);
    mocks.sign.mockResolvedValue('0xsigned'); mocks.send.mockResolvedValue({ hash: '0xhash' });
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it('còn hạn thì ký payload đã kiểm tra', async () => {
    await expect(signEmergencyApproval(signing, detail)).resolves.toEqual({ signingRequestId: 'challenge', signature: '0xsigned' });
    expect(mocks.sign).toHaveBeenCalledOnce();
    expect(mocks.sign).toHaveBeenCalledWith(signing.domain, signing.types, signing.value);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it.each(['missing-wallet', 'wrong-network', 'wrong-wallet'])('không yêu cầu chữ ký khi ví chưa đúng: %s', async scenario => {
    if (scenario === 'missing-wallet') vi.stubGlobal('ethereum', undefined);
    if (scenario === 'wrong-network') mocks.network.mockResolvedValue({ chainId: 1n });
    if (scenario === 'wrong-wallet') mocks.address.mockResolvedValue('0x2222222222222222222222222222222222222222');
    const expectedMessage = scenario === 'missing-wallet' ? 'Không tìm thấy MetaMask' : scenario === 'wrong-network' ? 'chain ID 80002' : 'không khớp ví';
    await expect(signEmergencyApproval(signing, detail)).rejects.toThrow(expectedMessage);
    expect(mocks.sign).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
    if (scenario === 'missing-wallet') expect(mocks.connect).not.toHaveBeenCalled();
  });

  it.each(['connect', 'sign'])('người dùng từ chối bước %s thì không trả chữ ký hoặc tự thử lại', async stage => {
    const rejection = Object.assign(new Error('Người dùng từ chối yêu cầu trong ví.'), { code: 4001 });
    if (stage === 'connect') mocks.connect.mockRejectedValue(rejection);
    else mocks.sign.mockRejectedValue(rejection);
    await expect(signEmergencyApproval(signing, detail)).rejects.toBe(rejection);
    expect(mocks.connect).toHaveBeenCalledOnce();
    expect(mocks.sign).toHaveBeenCalledTimes(stage === 'sign' ? 1 : 0);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('challenge hết hạn trong lúc kết nối ví thì không yêu cầu ký', async () => {
    mocks.network.mockImplementation(async () => { vi.setSystemTime(now.getTime() + 1800000); return { chainId: 80002n }; });
    await expect(signEmergencyApproval(signing, detail)).rejects.toThrow('hạn ký');
    expect(mocks.connect).toHaveBeenCalledWith('eth_requestAccounts', []);
    expect(mocks.sign).not.toHaveBeenCalled();
  });

  it.each([false, true])('hủy kiểm lại hạn sau kết nối ví, hết hạn=%s', async expired => {
    const current = { ...detail, cancellation: { reason: 'Nhu cầu đã được đáp ứng.', reasonHash: vendorRef, requestedAt: '', transactionHash: null, signedRoles: [] },
      chain: { ...detail.chain!, approved: true, payoutStatus: 'NOT_STARTED', payoutStartedAt: null } };
    const payload = { ...signing, types: { EmergencyCancellation: [...fields.slice(0, 6), ['reasonHash', 'bytes32'], ...fields.slice(6)].map(([name, type]) => ({ name, type })) },
      value: { ...signing.value, reasonHash: vendorRef } };
    if (expired) mocks.network.mockImplementation(async () => { vi.setSystemTime(now.getTime() + 1800000); return { chainId: 80002n }; });
    if (expired) {
      await expect(signEmergencyCancellation(payload, current)).rejects.toThrow('hạn ký hủy');
      expect(mocks.sign).not.toHaveBeenCalled();
    } else {
      await expect(signEmergencyCancellation(payload, current)).resolves.toEqual({ signingRequestId: 'challenge', signature: '0xsigned' });
      expect(mocks.sign).toHaveBeenCalledWith(payload.domain, payload.types, payload.value);
    }
  });

  it.each(['CREATE', 'FINALIZE'])('kết nối ví qua mốc cứu sinh: %s', async action => {
    const abi = new Interface(['function createEmergencyRequest(uint256,uint256,bytes32)', 'function finalizeEmergencyRequest(uint256,uint256)']);
    const data = action === 'CREATE' ? abi.encodeFunctionData('createEmergencyRequest', [123, 100, vendorRef]) : abi.encodeFunctionData('finalizeEmergencyRequest', [7, 99]);
    mocks.network.mockImplementation(async () => { vi.setSystemTime(now.getTime() + 3600000); return { chainId: 80002n }; });
    const sending = sendEmergencyTransaction({ chainId: 80002, to: address, value: '0', data }, action === 'CREATE' ? { ...detail, chain: null } : detail, action);
    if (action === 'CREATE') {
      await expect(sending).rejects.toThrow('Mốc cứu sinh');
      expect(mocks.send).not.toHaveBeenCalled();
    } else {
      await expect(sending).resolves.toBe('0xhash');
      expect(mocks.send).toHaveBeenCalledOnce();
    }
  });

  it('recovery hết hạn trong lúc kết nối ví thì không yêu cầu ký', async () => {
    const current = { ...detail, cancellation: { reason: 'Ví cũ mất khả dụng, cần khôi phục.', reasonHash: vendorRef, requestedAt: '', transactionHash: null, signedRoles: [],
      recovery: { committeeEpoch: '3', committeeSigners: [], regulatorySigned: false, paused: false } },
      chain: { ...detail.chain!, approved: true, payoutStatus: 'NOT_STARTED', payoutStartedAt: null } };
    const recoveryFields = [...fields.slice(0, 5), ['approvalCommitteeEpoch', 'uint64'], ['recoveryCommitteeEpoch', 'uint64'], ['reasonHash', 'bytes32'], ...fields.slice(6)];
    const { committeeEpoch, ...value } = signing.value;
    const payload = { ...signing, types: { EmergencyRecovery: recoveryFields.map(([name, type]) => ({ name, type })) }, value: { ...value, approvalCommitteeEpoch: committeeEpoch, recoveryCommitteeEpoch: '3', reasonHash: vendorRef } };
    mocks.network.mockImplementation(async () => { vi.setSystemTime(now.getTime() + 1800000); return { chainId: 80002n }; });
    await expect(signEmergencyRecovery(payload, current)).rejects.toThrow('hạn ký hủy');
    expect(mocks.sign).not.toHaveBeenCalled();
  });

  it('ngoại lệ hết hạn trong lúc kết nối ví thì không yêu cầu ký', async () => {
    const current = { ...detail, emergencyRequestId: 'cerf-1', status: 'PENDING_APPROVAL', chain: null, gdacsEvidence: null,
      gdacsException: { reason: 'GDACS gián đoạn, VNDMS có công bố.', disasterFromAt: '2026-09-25T00:00:00Z', outageObservedAt: now.toISOString(), evidenceHash: vendorRef,
        committeeEpoch: '2', chairSigned: false, memberSigners: [], paused: false } };
    const schema = [['requestId', 'bytes32'], ['projectId', 'uint256'], ['amount', 'uint256'], ['vendorRef', 'bytes32'], ['evidenceHash', 'bytes32'], ['committeeEpoch', 'uint64'], ['nonce', 'uint256'], ['deadline', 'uint256']];
    const payload = { ...signing, domain: { ...signing.domain, name: 'DcpCerfGdacsException' }, types: { GdacsException: schema.map(([name, type]) => ({ name, type })) },
      value: { requestId: id('cerf-1'), projectId: '123', amount: '100', vendorRef, evidenceHash: vendorRef, committeeEpoch: '2', nonce: '1', deadline } };
    mocks.network.mockImplementation(async () => { vi.setSystemTime(now.getTime() + 1800000); return { chainId: 80002n }; });
    await expect(signEmergencyGdacsException(payload, current)).rejects.toThrow('hạn ký ngoại lệ');
    expect(mocks.sign).not.toHaveBeenCalled();
  });
});
