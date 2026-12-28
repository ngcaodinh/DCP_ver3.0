import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { id } from 'ethers';
import { assertEmergencyGdacsPayload } from '@/app/emergency-disbursement/emergencyPayload';
import type { EmergencyDetail, EmergencySigningPayload } from '@/app/emergency-disbursement/emergencyApi';

const address = '0x1111111111111111111111111111111111111111';
const hash = `0x${'a'.repeat(64)}`;
const now = new Date('2026-09-27T00:00:00Z');
const detail: EmergencyDetail = { emergencyRequestId: 'cerf-1', projectId: '123', amount: 100, category: 'CLEAN_WATER', status: 'PENDING_APPROVAL',
  timeCriticalAt: '2026-09-27T02:00:00Z', timeCriticalBasis: 'Cấp nước cứu sinh.', vendorId: 'vendor-1', vendorRef: hash,
  deployment: { chainId: 80002, vaultAddress: address }, chain: null, role: 'executive_chair', isOwner: false,
  vndmsPublicationUrl: 'https://vndms.gov.vn/', vndmsEvidenceCid: 'bafy-evidence', postAuditDeadline: null, postAuditEvidenceCids: [],
  gdacsEvidence: null, gdacsException: { reason: 'Lỗi dữ liệu GDACS, VNDMS đã xác nhận.', disasterFromAt: '2026-09-26T00:00:00Z', outageObservedAt: now.toISOString(),
    evidenceHash: hash, committeeEpoch: '7', chairSigned: false, memberSigners: [], paused: false } };

/** Payload ngoại lệ dùng domain và requestId bytes32 khác hoàn toàn phê duyệt chi. */
function payload(): EmergencySigningPayload {
  return { signingRequestId: 'challenge', signer: address, domain: { name: 'DcpCerfGdacsException', version: '1', chainId: 80002, verifyingContract: address },
    types: { GdacsException: [['requestId', 'bytes32'], ['projectId', 'uint256'], ['amount', 'uint256'], ['vendorRef', 'bytes32'], ['evidenceHash', 'bytes32'], ['committeeEpoch', 'uint64'], ['nonce', 'uint256'], ['deadline', 'uint256']].map(([name, type]) => ({ name, type })) },
    value: { requestId: id(detail.emergencyRequestId), projectId: '123', amount: '100', vendorRef: hash, evidenceHash: hash, committeeEpoch: '7', nonce: '1', deadline: String(now.getTime() / 1000 + 1800) } };
}

describe('GDACS exception wallet payload', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now); });
  afterEach(() => vi.useRealTimers());
  it('chấp nhận ngoại lệ trước khi có request on-chain, đúng domain và căn cứ', () => {
    expect(() => assertEmergencyGdacsPayload(payload(), detail)).not.toThrow();
  });
  it.each(['requestId', 'amount', 'vendorRef', 'evidenceHash', 'committeeEpoch'])('không ký %s khác nội dung đang xem', key => {
    const value = payload(); value.value[key] = 'wrong';
    expect(() => assertEmergencyGdacsPayload(value, detail)).toThrow('không khớp');
  });
  it('không nhận domain chi, schema sai, trường lạ hoặc hồ sơ không có ngoại lệ', () => {
    const value = payload(); value.domain.name = 'EmergencyReserveVault';
    expect(() => assertEmergencyGdacsPayload(value, detail)).toThrow();
    const wrongType = payload(); wrongType.types.GdacsException[0].type = 'uint256';
    expect(() => assertEmergencyGdacsPayload(wrongType, detail)).toThrow();
    const extra = payload(); extra.value.extra = '1';
    expect(() => assertEmergencyGdacsPayload(extra, detail)).toThrow();
    expect(() => assertEmergencyGdacsPayload(payload(), { ...detail, gdacsException: null })).toThrow();
  });
  it('chặn pause, hết hạn challenge và mốc cứu sinh đã qua', () => {
    expect(() => assertEmergencyGdacsPayload(payload(), { ...detail, gdacsException: { ...detail.gdacsException!, paused: true } })).toThrow();
    vi.setSystemTime(now.getTime() + 1800000);
    expect(() => assertEmergencyGdacsPayload(payload(), detail)).toThrow('hạn ký');
    vi.setSystemTime(now.getTime() + 7200000);
    expect(() => assertEmergencyGdacsPayload(payload(), detail)).toThrow('Mốc cứu sinh');
  });
});
