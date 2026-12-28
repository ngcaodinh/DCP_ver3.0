import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Interface } from 'ethers';
import { assertEmergencyCancellationPayload, assertEmergencyRecoveryPayload, assertEmergencyTransactionPayload } from '@/app/emergency-disbursement/emergencyPayload';
import type { EmergencyDetail, EmergencySigningPayload } from '@/app/emergency-disbursement/emergencyApi';

const addresses = Array.from({ length: 6 }, (_, index) => `0x${String(index + 1).repeat(40)}`);
const reasonHash = `0x${'a'.repeat(64)}`;
const deadline = 1790469000;
const detail: EmergencyDetail = { deployment: { chainId: 80002, vaultAddress: addresses[0] }, vendorRef: reasonHash, projectId: '123', amount: 100,
  emergencyRequestId: 'cerf-1', vendorId: 'vendor-1', category: 'CLEAN_WATER', status: 'APPROVED', timeCriticalBasis: 'Cấp nước cứu trợ.',
  vndmsPublicationUrl: 'https://vndms.dmc.gov.vn/', vndmsEvidenceCid: 'bafy-evidence', isOwner: false, role: 'executive_chair',
  postAuditDeadline: null, postAuditEvidenceCids: [], gdacsEvidence: { eventType: 'FL', eventId: '123', source: null },
  timeCriticalAt: '2020-01-01T00:00:00Z', cancellation: { reason: 'Ví cũ mất khả dụng, cần khôi phục.', reasonHash, transactionHash: null, requestedAt: '', signedRoles: [],
    recovery: { committeeEpoch: '8', committeeSigners: addresses.slice(0, 5), regulatorySigned: true, paused: false } },
  chain: { requestId: '7', drawnMember: addresses[1], committeeEpoch: '2', approved: true, expired: false, executed: false, payoutStartedAt: null, payoutStatus: 'NOT_STARTED',
    chainId: 80002, vaultAddress: addresses[0], confirmations: 3, drawBlock: '100', memberResponseDeadline: '1', rescheduleCount: 0,
    evidenceLockId: null, signedRoles: [], creationTransactionHash: reasonHash, approvalTransactionHash: reasonHash, finalizedTransactionHash: null }
};
const fields = [['requestId', 'uint256'], ['projectId', 'uint256'], ['amount', 'uint256'], ['vendorRef', 'bytes32'], ['drawnMember', 'address'], ['approvalCommitteeEpoch', 'uint64'], ['recoveryCommitteeEpoch', 'uint64'], ['reasonHash', 'bytes32'], ['nonce', 'uint256'], ['deadline', 'uint256']];

/** Payload recovery chứa epoch duyệt cũ và epoch hiện tại tách biệt. */
function payload(): EmergencySigningPayload {
  return { signingRequestId: 'challenge', signer: addresses[0], domain: { name: 'EmergencyReserveVault', version: '1', chainId: 80002, verifyingContract: addresses[0] },
    types: { EmergencyRecovery: fields.map(([name, type]) => ({ name, type })) },
    value: { requestId: '7', projectId: '123', amount: '100', vendorRef: reasonHash, drawnMember: addresses[1], approvalCommitteeEpoch: '2', recoveryCommitteeEpoch: '8', reasonHash, nonce: '1', deadline: String(deadline) } };
}

describe('Recovery wallet binding', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime((deadline - 1800) * 1000); });
  afterEach(() => vi.useRealTimers());
  it('ký recovery sau cửa sổ cứu sinh nhưng không dùng thay chữ ký hủy thường', () => {
    expect(() => assertEmergencyRecoveryPayload(payload(), detail)).not.toThrow();
    expect(() => assertEmergencyCancellationPayload(payload(), detail)).toThrow();
  });
  it.each(['requestId', 'amount', 'vendorRef', 'approvalCommitteeEpoch', 'recoveryCommitteeEpoch', 'reasonHash'])('từ chối khi %s bị thay đổi', key => {
    const value = payload(); value.value[key] = 'wrong';
    expect(() => assertEmergencyRecoveryPayload(value, detail)).toThrow('không khớp');
  });
  it('chặn trước dispatch khi pause, đã gửi tiền, chưa chuyển recovery hoặc schema sai', () => {
    expect(() => assertEmergencyRecoveryPayload(payload(), { ...detail, cancellation: { ...detail.cancellation!, recovery: { ...detail.cancellation!.recovery!, paused: true } } })).toThrow();
    expect(() => assertEmergencyRecoveryPayload(payload(), { ...detail, chain: { ...detail.chain!, payoutStartedAt: '2026-09-27' } })).toThrow();
    expect(() => assertEmergencyRecoveryPayload(payload(), { ...detail, cancellation: { ...detail.cancellation!, recovery: null } })).toThrow();
    const value = payload(); value.types.EmergencyRecovery[6].type = 'uint8';
    expect(() => assertEmergencyRecoveryPayload(value, detail)).toThrow();
  });
  it('calldata phải có đúng năm ghế, Regulatory riêng, đúng lý do và hạn ký', () => {
    const abi = new Interface(['function recoverApprovedEmergency(uint256,bytes32,(address signer,uint256 nonce,uint256 deadline,bytes signature)[],(address signer,uint256 nonce,uint256 deadline,bytes signature))']);
    const signatures = addresses.map(signer => [signer, 1, deadline, '0x12']);
    const base = { to: addresses[0], chainId: 80002, value: '0' as const };
    const data = abi.encodeFunctionData('recoverApprovedEmergency', [7, reasonHash, signatures.slice(0, 5), signatures[5]]);
    expect(() => assertEmergencyTransactionPayload({ ...base, data }, detail, 'RECOVER')).not.toThrow();
    for (const [committee, regulatory] of [[signatures.slice(0, 4), signatures[5]], [signatures.slice(0, 5), signatures[0]]]) {
      const bad = abi.encodeFunctionData('recoverApprovedEmergency', [7, reasonHash, committee, regulatory]);
      expect(() => assertEmergencyTransactionPayload({ ...base, data: bad }, detail, 'RECOVER')).toThrow('sáu ví');
    }
    vi.setSystemTime(deadline * 1000);
    expect(() => assertEmergencyTransactionPayload({ ...base, data }, detail, 'RECOVER')).toThrow('còn hạn');
  });
});
