import { beforeEach, describe, expect, it, vi } from 'vitest';
import { id } from 'ethers';
const mocks = vi.hoisted(() => ({ connect: vi.fn(), network: vi.fn(), sign: vi.fn(), address: vi.fn() }));
vi.mock('ethers', async original => ({ ...await original<typeof import('ethers')>(), BrowserProvider: class {
  send = mocks.connect; getNetwork = mocks.network;
  /** Chỉ thay ví ngoài, giữ phép tính hash và kiểm schema thật. */
  async getSigner() { return { getAddress: mocks.address, signTypedData: mocks.sign }; }
} }));
import { assertTreasuryCorrectionPayload, signTreasuryCorrection, type TreasuryCorrection } from '@/app/emergency-disbursement/treasuryCorrectionApi';
import type { EmergencySigningPayload } from '@/app/emergency-disbursement/emergencyApi';
const address = '0x1111111111111111111111111111111111111111';

/** Tạo fixture cam kết cả nguồn, phiên bản, số tiền, chứng từ và lý do độc lập với implementation. */
function fixture(): { record: TreasuryCorrection; payload: EmergencySigningPayload } {
  const record: TreasuryCorrection = { correctionId: '11111111-1111-4111-8111-111111111111', fundingId: '22222222-2222-4222-8222-222222222222',
    sourceKey: id('source'), chainId: 80002, vaultAddress: address, treasuryAccountHash: id('account'), beforeRevision: 0, beforeHash: id('before'),
    beforeAmountVnd: '100001', amountVnd: '100000', evidenceHash: id('proof'), reason: 'Sửa theo chứng từ gốc ngân hàng.', contentHash: '', createdAt: '2026-09-27',
    status: 'PENDING', committeeEpoch: '7', paused: false, committeeSigners: [], regulatorySigned: false };
  record.contentHash = id(JSON.stringify(['DCP:TREASURY:CORRECTION:V1', record.correctionId, record.fundingId, record.sourceKey, 80002, address,
    record.treasuryAccountHash, 0, record.beforeHash, '100001', '100000', record.evidenceHash, record.reason]));
  const payload: EmergencySigningPayload = { signingRequestId: 'challenge', signer: address,
    domain: { name: 'DcpTreasuryCorrection', version: '1', chainId: 80002, verifyingContract: address },
    types: { TreasuryCorrection: [{ name: 'correctionId', type: 'bytes32' }, { name: 'contentHash', type: 'bytes32' }, { name: 'committeeEpoch', type: 'uint64' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] },
    value: { correctionId: id(record.correctionId), contentHash: record.contentHash, committeeEpoch: '7', nonce: '42', deadline: String(Math.floor(Date.now() / 1000) + 3600) } };
  return { record, payload };
}

describe('C1 ví ký đúng bản sửa đối soát', () => {
  beforeEach(() => { vi.resetAllMocks(); Object.defineProperty(window, 'ethereum', { configurable: true, value: {} }); mocks.network.mockResolvedValue({ chainId: 80002n }); mocks.address.mockResolvedValue(address); mocks.sign.mockResolvedValue('0xsigned'); });
  it('ký đúng domain và nội dung đang xem', async () => {
    const { record, payload } = fixture();
    expect(() => assertTreasuryCorrectionPayload(payload, record)).not.toThrow();
    expect(await signTreasuryCorrection(payload, record)).toBe('0xsigned');
    expect(mocks.sign).toHaveBeenCalledWith(payload.domain, payload.types, payload.value);
  });
  it.each(['amount', 'before_amount', 'reason', 'proof', 'source', 'before', 'domain', 'chain', 'epoch', 'extra', 'expired', 'nonce', 'paused', 'applied'])('sai %s không mở ví', async failure => {
    const { record, payload } = fixture();
    if (failure === 'amount') record.amountVnd = '999999';
    if (failure === 'before_amount') record.beforeAmountVnd = '1';
    if (failure === 'reason') record.reason += ' sửa';
    if (failure === 'proof') record.evidenceHash = id('other');
    if (failure === 'source') record.sourceKey = id('other');
    if (failure === 'before') record.beforeRevision += 1;
    if (failure === 'domain') payload.domain.name = 'EmergencyReserveVault';
    if (failure === 'chain') payload.domain.chainId = 137;
    if (failure === 'epoch') payload.value.committeeEpoch = '8';
    if (failure === 'extra') payload.value.extra = '1';
    if (failure === 'expired') payload.value.deadline = '1';
    if (failure === 'nonce') payload.value.nonce = (2n ** 256n).toString();
    if (failure === 'paused') record.paused = true;
    if (failure === 'applied') record.status = 'APPLIED';
    await expect(signTreasuryCorrection(payload, record)).rejects.toThrow();
    expect(mocks.connect).not.toHaveBeenCalled(); expect(mocks.sign).not.toHaveBeenCalled();
  });
  it.each(['wallet', 'network', 'changed_while_connecting'])('không ký khi %s đổi sau mở ví', async failure => {
    const { record, payload } = fixture();
    if (failure === 'wallet') mocks.address.mockResolvedValue('0x2222222222222222222222222222222222222222');
    if (failure === 'network') mocks.network.mockResolvedValue({ chainId: 137n });
    if (failure === 'changed_while_connecting') mocks.connect.mockImplementation(async () => { record.status = 'SUPERSEDED'; });
    await expect(signTreasuryCorrection(payload, record)).rejects.toThrow(); expect(mocks.sign).not.toHaveBeenCalled();
  });
});
