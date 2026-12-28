import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Interface } from 'ethers';
import { assertProjectDecisionSignaturePayload, assertProjectDecisionTransactionPayload } from '@/app/project-controls/projectDecisionPayload';
import { sendProjectDecision, type ProjectAction, type ProjectDecision, type ProjectDecisionDetail, type ProjectTransaction } from '@/app/project-controls/projectControlApi';
import type { CommitteeVoteSignaturePayload } from '@/app/utils/committeeGovernanceSigner';

const address = '0x1111111111111111111111111111111111111111';
const staker = '0x2222222222222222222222222222222222222222';
const reasonHash = '0x' + 'a'.repeat(64);
const subjectId = '0x' + 'b'.repeat(64);
const signatureTuple = '(address signer,uint256 nonce,uint256 deadline,bytes signature)[]';
const abi = new Interface([
  `function freezeProject(uint256,bytes32,${signatureTuple})`, `function unfreezeProject(uint256,bytes32,${signatureTuple})`,
  `function closeProject(uint256,bytes32,${signatureTuple})`, `function clearEvidenceLock(uint256,uint256,bytes32,${signatureTuple})`,
  `function slashAuditor(address,uint256,string,bytes32,${signatureTuple})`
]);
const methods: Record<ProjectAction, string> = { FREEZE: 'freezeProject', UNFREEZE: 'unfreezeProject', CLOSE_PROJECT: 'closeProject', CLEAR_EVIDENCE: 'clearEvidenceLock', SLASH_AUDITOR: 'slashAuditor' };
const signatures = [[address, 1, 2000000000, '0x12']];

/** Tạo hồ sơ độc lập để kiểm tra thay đổi đối tượng và thao tác trước khi mở ví. */
function fixture(action: ProjectAction = 'CLEAR_EVIDENCE'): ProjectDecisionDetail {
  return { decision: { decisionId: 'decision', projectId: '123', action, reason: 'Đã kiểm tra chứng từ', evidenceCids: [],
    reasonHash, subjectId, lockId: '0', chainId: 80002, executorAddress: address, confirmedTransactionHash: null,
    penalty: { fieldReportId: 'report', auditorUserId: 'auditor', staker, amount: '100', reasonCode: 'FALSE_REPORT' } },
  requiredSignatures: action === 'CLEAR_EVIDENCE' ? 3 : 5, signatures: [], actionable: true, role: 'executive_chair' };
}

/** Tạo phiếu EIP-712 đúng schema và thời hạn hiện hành. */
function signingPayload(): CommitteeVoteSignaturePayload {
  return { signingRequestId: 'challenge', signer: address,
    domain: { name: 'DisbursementExecutor', version: '1', chainId: 80002, verifyingContract: address },
    types: { Vote: [['kind', 'uint8'], ['subjectId', 'bytes32'], ['approved', 'bool'], ['reasonHash', 'bytes32'], ['committeeEpoch', 'uint64'], ['nonce', 'uint256'], ['deadline', 'uint256']].map(([name, type]) => ({ name, type })) },
    value: { kind: 0, subjectId, approved: true, reasonHash, committeeEpoch: '1', nonce: '1', deadline: String(Math.floor(Date.now() / 1000) + 1800) } };
}

/** Mã hóa giao dịch theo hành động thật, cho phép thay từng đối số để kiểm ràng buộc. */
function transaction(decision: ProjectDecision, overrides?: unknown[]): ProjectTransaction {
  const args = decision.action === 'SLASH_AUDITOR' ? [staker, 100, 'FALSE_REPORT', reasonHash, signatures]
    : decision.action === 'CLEAR_EVIDENCE' ? [123, 0, reasonHash, signatures] : [123, reasonHash, signatures];
  return { chainId: 80002, to: address, value: '0', data: abi.encodeFunctionData(methods[decision.action], overrides ?? args) };
}

describe('Project decision wallet payload', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-09-25T00:00:00Z')); });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it.each(Object.keys(methods) as ProjectAction[])('chấp nhận đúng thao tác %s', action => {
    const detail = fixture(action);
    const payload = signingPayload();
    payload.value.kind = action === 'CLEAR_EVIDENCE' ? 0 : 1;
    expect(() => assertProjectDecisionSignaturePayload(payload, detail)).not.toThrow();
    expect(() => assertProjectDecisionTransactionPayload(transaction(detail.decision), detail.decision)).not.toThrow();
  });

  it('cho phép gỡ khóa bằng 5 ghế khi hồ sơ yêu cầu phiếu trọng tài', () => {
    const detail = { ...fixture(), requiredSignatures: 5 };
    const payload = signingPayload(); payload.value.kind = 1;
    expect(() => assertProjectDecisionSignaturePayload(payload, detail)).not.toThrow();
    payload.value.kind = 0;
    expect(() => assertProjectDecisionSignaturePayload(payload, detail)).toThrow();
  });

  it.each([
    ['domain', (p: CommitteeVoteSignaturePayload) => { p.domain.name = 'CommitteeGovernance'; }],
    ['version', (p: CommitteeVoteSignaturePayload) => { Object.assign(p.domain, { version: '2' }); }],
    ['domain extra', (p: CommitteeVoteSignaturePayload) => { Object.assign(p.domain, { salt: subjectId }); }],
    ['schema type', (p: CommitteeVoteSignaturePayload) => { p.types.Vote[0].type = 'uint256'; }],
    ['schema order', (p: CommitteeVoteSignaturePayload) => { p.types.Vote.reverse(); }],
    ['schema extra', (p: CommitteeVoteSignaturePayload) => { Object.assign(p.types, { Other: [] }); }],
    ['value extra', (p: CommitteeVoteSignaturePayload) => { Object.assign(p.value, { amount: '999' }); }],
    ['kind', (p: CommitteeVoteSignaturePayload) => { p.value.kind = 1; }],
    ['approved', (p: CommitteeVoteSignaturePayload) => { p.value.approved = false; }],
    ['subject', (p: CommitteeVoteSignaturePayload) => { p.value.subjectId = reasonHash; }],
    ['reason', (p: CommitteeVoteSignaturePayload) => { p.value.reasonHash = subjectId; }],
    ['signer', (p: CommitteeVoteSignaturePayload) => { p.signer = 'invalid'; }],
    ['challenge', (p: CommitteeVoteSignaturePayload) => { p.signingRequestId = ''; }],
    ['epoch overflow', (p: CommitteeVoteSignaturePayload) => { p.value.committeeEpoch = String(2n ** 64n); }],
    ['nonce overflow', (p: CommitteeVoteSignaturePayload) => { p.value.nonce = String(2n ** 256n); }],
    ['negative nonce', (p: CommitteeVoteSignaturePayload) => { p.value.nonce = '-1'; }],
    ['expired', (p: CommitteeVoteSignaturePayload) => { p.value.deadline = String(Math.floor(Date.now() / 1000)); }],
    ['too far', (p: CommitteeVoteSignaturePayload) => { p.value.deadline = String(Math.floor(Date.now() / 1000) + 3601); }],
    ['chain', (p: CommitteeVoteSignaturePayload) => { p.domain.chainId = 1; }],
    ['contract', (p: CommitteeVoteSignaturePayload) => { p.domain.verifyingContract = staker; }]
  ])('từ chối phiếu sai %s', (_name, mutate) => {
    const payload = signingPayload(); mutate(payload);
    expect(() => assertProjectDecisionSignaturePayload(payload, fixture())).toThrow();
  });

  it('không ký hồ sơ hết hiệu lực hoặc hạ quorum cho đóng băng', () => {
    expect(() => assertProjectDecisionSignaturePayload(signingPayload(), { ...fixture(), actionable: false })).toThrow();
    expect(() => assertProjectDecisionSignaturePayload(signingPayload(), { ...fixture('FREEZE'), requiredSignatures: 3 })).toThrow();
    const detail = fixture(); detail.decision.confirmedTransactionHash = subjectId;
    expect(() => assertProjectDecisionSignaturePayload(signingPayload(), detail)).toThrow();
    expect(() => assertProjectDecisionTransactionPayload(transaction(detail.decision), detail.decision)).toThrow();
  });

  it.each([
    ['project', [124, 0, reasonHash, signatures]], ['lock', [123, 1, reasonHash, signatures]],
    ['reason', [123, 0, subjectId, signatures]]
  ])('từ chối calldata sai %s', (_name, args) => {
    const { decision } = fixture();
    expect(() => assertProjectDecisionTransactionPayload(transaction(decision, args), decision)).toThrow();
  });

  it.each([
    ['staker', [address, 100, 'FALSE_REPORT', reasonHash, signatures]],
    ['amount', [staker, 101, 'FALSE_REPORT', reasonHash, signatures]],
    ['reasonCode', [staker, 100, 'OTHER', reasonHash, signatures]],
    ['reasonHash', [staker, 100, 'FALSE_REPORT', subjectId, signatures]]
  ])('từ chối khoản phạt sai %s', (_name, args) => {
    const { decision } = fixture('SLASH_AUDITOR');
    expect(() => assertProjectDecisionTransactionPayload(transaction(decision, args), decision)).toThrow();
  });

  it('từ chối hàm khác, dữ liệu dư, calldata hỏng, sai mạng, sai đích và native token', () => {
    const { decision } = fixture(); const payload = transaction(decision);
    for (const changed of [
      { data: transaction(fixture('FREEZE').decision).data }, { data: payload.data + '00' }, { data: '0x1234' },
      { chainId: 1 }, { to: staker }, { value: '1' as '0' }
    ]) expect(() => assertProjectDecisionTransactionPayload({ ...payload, ...changed }, decision)).toThrow();
  });

  it('từ chối trước khi yêu cầu tài khoản ví nếu calldata đổi đối tượng', async () => {
    const request = vi.fn(); vi.stubGlobal('ethereum', { request });
    const { decision } = fixture();
    await expect(sendProjectDecision(transaction(decision, [999, 0, reasonHash, signatures]), decision)).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });
});
