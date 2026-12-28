import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Interface } from 'ethers';
import { assertEmergencyApprovalPayload, assertEmergencyCancellationPayload, assertEmergencyTransactionPayload } from '@/app/emergency-disbursement/emergencyPayload';
import type { EmergencyDetail, EmergencySigningPayload } from '@/app/emergency-disbursement/emergencyApi';

const address = '0x1111111111111111111111111111111111111111';
const vendorRef = '0x' + 'a'.repeat(64);
const detail = { deployment: { chainId: 80002, vaultAddress: address }, vendorRef, projectId: '123', amount: 100,
  timeCriticalAt: '2026-09-25T00:00:00Z', chain: { chainId: 80002, vaultAddress: address, requestId: '7', drawnMember: address, committeeEpoch: '2', memberResponseDeadline: '1790298000', approved: false, executed: false, expired: false } } as EmergencyDetail;
const fields = [['requestId', 'uint256'], ['projectId', 'uint256'], ['amount', 'uint256'], ['vendorRef', 'bytes32'], ['drawnMember', 'address'], ['committeeEpoch', 'uint64'], ['nonce', 'uint256'], ['deadline', 'uint256']];
/** Tạo payload canonical có deadline nằm trong cửa sổ của hồ sơ test. */
function payload(): EmergencySigningPayload {
  return { signingRequestId: 'challenge', signer: address, domain: { name: 'EmergencyReserveVault', version: '1', chainId: 80002, verifyingContract: address }, types: { EmergencyApproval: fields.map(([name, type]) => ({ name, type })) }, value: { requestId: '7', projectId: '123', amount: '100', vendorRef, drawnMember: address, committeeEpoch: '2', nonce: '1', deadline: '1790296200' } };
}

describe('CERF wallet payload binding', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-09-25T00:00:00Z').getTime() - 7200000); });
  afterEach(() => vi.useRealTimers());

  it('chấp nhận đúng tuple, schema và deadline trước khi mở ví', () => {
    const value = payload();
    const now = Math.floor(Date.now() / 1000);
    value.value.deadline = String(now + 1800);
    const current = { ...detail, chain: { ...detail.chain!, memberResponseDeadline: String(now + 3600) } };
    expect(() => assertEmergencyApprovalPayload(value, current)).not.toThrow();
  });

  it.each(['requestId', 'projectId', 'amount', 'vendorRef', 'drawnMember', 'committeeEpoch'])('từ chối trường %s bị đổi so với hồ sơ', key => {
    const value = payload(); value.value[key] = 'wrong';
    expect(() => assertEmergencyApprovalPayload(value, detail)).toThrow('không khớp nội dung');
  });

  it('không ký domain khác hoặc schema có thể diễn giải amount khác', () => {
    const value = payload(); value.domain.name = 'AnotherVault';
    expect(() => assertEmergencyApprovalPayload(value, detail)).toThrow();
    value.domain.name = 'EmergencyReserveVault'; value.types.EmergencyApproval[2].type = 'uint8';
    expect(() => assertEmergencyApprovalPayload(value, detail)).toThrow();
  });

  it('kiểm hàm, request, Vault và native value của giao dịch trước mở ví', () => {
    const abi = new Interface(['function drawMember(uint256)', 'function finalizeEmergencyRequest(uint256,uint256)']);
    const transaction = { to: address, chainId: 80002, value: '0' as const, data: abi.encodeFunctionData('drawMember', [7]) };
    expect(() => assertEmergencyTransactionPayload(transaction, detail, 'DRAW')).not.toThrow();
    expect(() => assertEmergencyTransactionPayload({ ...transaction, data: abi.encodeFunctionData('drawMember', [8]) }, detail, 'DRAW')).toThrow('request khác');
    expect(() => assertEmergencyTransactionPayload({ ...transaction, data: abi.encodeFunctionData('finalizeEmergencyRequest', [7, 1]) }, detail, 'DRAW')).toThrow('thao tác');
    expect(() => assertEmergencyTransactionPayload({ ...transaction, chainId: 1 }, detail, 'DRAW')).toThrow('mạng');
    expect(() => assertEmergencyTransactionPayload({ ...transaction, value: '1' as '0' }, detail, 'DRAW')).toThrow('native');
  });

  it('tạo request phải đúng số tiền và vendor đang xem', () => {
    const abi = new Interface(['function createEmergencyRequest(uint256,uint256,bytes32)']);
    const transaction = { to: address, chainId: 80002, value: '0' as const, data: abi.encodeFunctionData('createEmergencyRequest', [123, 100, vendorRef]) };
    expect(() => assertEmergencyTransactionPayload(transaction, { ...detail, chain: null }, 'CREATE')).not.toThrow();
    expect(() => assertEmergencyTransactionPayload(transaction, { ...detail, chain: null, amount: 101 }, 'CREATE')).toThrow('số tiền');
  });
  it('không mở ví FINALIZE khi server đã có hash gửi đang chờ', () => {
    const abi = new Interface(['function finalizeEmergencyRequest(uint256,uint256)']);
    const transaction = { to: address, chainId: 80002, value: '0' as const, data: abi.encodeFunctionData('finalizeEmergencyRequest', [7, 99]) };
    const pending = { ...detail, chain: { ...detail.chain!, finalizationSubmittedHash: `0x${'b'.repeat(64)}` } };
    expect(() => assertEmergencyTransactionPayload(transaction, pending, 'FINALIZE')).toThrow('không ký thêm');
  });

  it.each(['invalid', '2026-09-24T22:00:00Z', '2026-09-24T21:59:59Z'])('mốc %s không mở chữ ký hoặc request mới', timeCriticalAt => {
    const value = payload();
    value.value.deadline = String(Math.floor(Date.now() / 1000) + 1800);
    const current = { ...detail, timeCriticalAt };
    expect(() => assertEmergencyApprovalPayload(value, current)).toThrow('Mốc cứu sinh');
    const abi = new Interface(['function createEmergencyRequest(uint256,uint256,bytes32)']);
    const transaction = { to: address, chainId: 80002, value: '0' as const, data: abi.encodeFunctionData('createEmergencyRequest', [123, 100, vendorRef]) };
    expect(() => assertEmergencyTransactionPayload(transaction, { ...current, chain: null }, 'CREATE')).toThrow('Mốc cứu sinh');
    expect(() => assertEmergencyTransactionPayload(transaction, current, 'APPROVE')).toThrow('Mốc cứu sinh');
  });

  it('mốc cứu sinh đã qua vẫn cho kiểm payload finalize và hết hạn hồ sơ', () => {
    const abi = new Interface(['function finalizeEmergencyRequest(uint256,uint256)', 'function expireEmergencyRequest(uint256)']);
    const current = { ...detail, timeCriticalAt: '2026-09-24T21:59:59Z' };
    const transaction = { to: address, chainId: 80002, value: '0' as const, data: abi.encodeFunctionData('finalizeEmergencyRequest', [7, 99]) };
    expect(() => assertEmergencyTransactionPayload(transaction, current, 'FINALIZE')).not.toThrow();
    expect(() => assertEmergencyTransactionPayload({ ...transaction, data: abi.encodeFunctionData('expireEmergencyRequest', [7]) }, current, 'EXPIRE')).not.toThrow();
  });

  it('hủy dùng schema riêng và lý do cố định, vẫn ký được sau mốc cứu sinh', () => {
    const current = { ...detail, timeCriticalAt: '2020-01-01T00:00:00Z', cancellation: { reason: 'Nhu cầu đã được đáp ứng.', reasonHash: vendorRef, requestedAt: '', transactionHash: null, signedRoles: [] },
      chain: { ...detail.chain!, approved: true, payoutStartedAt: null, payoutStatus: 'NOT_STARTED' } };
    const value = payload();
    value.types = { EmergencyCancellation: [...fields.slice(0, 6), ['reasonHash', 'bytes32'], ...fields.slice(6)].map(([name, type]) => ({ name, type })) };
    value.value = { ...value.value, reasonHash: vendorRef, deadline: String(Math.floor(Date.now() / 1000) + 1800) };
    expect(() => assertEmergencyCancellationPayload(value, current)).not.toThrow();
    expect(() => assertEmergencyApprovalPayload(value, current)).toThrow();
    expect(() => assertEmergencyCancellationPayload({ ...value, value: { ...value.value, reasonHash: `0x${'b'.repeat(64)}` } }, current)).toThrow('lý do');
    expect(() => assertEmergencyCancellationPayload(value, { ...current, chain: { ...current.chain, payoutStartedAt: '2026-09-27', payoutStatus: 'FAILED' } })).toThrow('điều kiện');
    expect(() => assertEmergencyCancellationPayload(value, { ...current, cancellation: null })).toThrow('điều kiện');
    expect(() => assertEmergencyCancellationPayload({ ...value, types: { EmergencyApproval: fields.map(([name, type]) => ({ name, type })) } }, current)).toThrow();
  });

  it('calldata hủy chỉ được gửi cho đúng reasonHash và khoản chưa dispatch', () => {
    const current = { ...detail, cancellation: { reason: 'Nhu cầu đã được đáp ứng.', reasonHash: vendorRef, requestedAt: '', transactionHash: null, signedRoles: [] },
      chain: { ...detail.chain!, approved: true, payoutStartedAt: null, payoutStatus: 'NOT_STARTED' } };
    const abi = new Interface(['function cancelApprovedEmergency(uint256,bytes32,(address,uint256,uint256,bytes),(address,uint256,uint256,bytes),(address,uint256,uint256,bytes))']);
    const signature = [address, 1, 9999999999, '0x12'];
    const transaction = { to: address, chainId: 80002, value: '0' as const, data: abi.encodeFunctionData('cancelApprovedEmergency', [7, vendorRef, signature, signature, signature]) };
    expect(() => assertEmergencyTransactionPayload(transaction, current, 'CANCEL')).not.toThrow();
    expect(() => assertEmergencyTransactionPayload(transaction, { ...current, cancellation: { ...current.cancellation, reasonHash: `0x${'b'.repeat(64)}` } }, 'CANCEL')).toThrow('lý do');
    expect(() => assertEmergencyTransactionPayload(transaction, { ...current, chain: { ...current.chain, payoutStatus: 'FAILED' } }, 'CANCEL')).toThrow('đối soát');
  });
});
