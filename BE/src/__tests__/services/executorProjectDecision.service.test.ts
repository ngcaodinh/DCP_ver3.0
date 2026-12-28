import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Interface, Wallet, id } from 'ethers';
import type { ExecutorProjectDecision, ExecutorProjectSignature } from '../../models/executorProjectDecisionModel';

const mocks = vi.hoisted(() => ({ user: vi.fn(), project: vi.fn(), decision: vi.fn(), create: vi.fn(), save: vi.fn(), challenge: vi.fn(), consume: vi.fn(), signatures: vi.fn(), confirmed: vi.fn(),
  epoch: vi.fn(), seats: vi.fn(), frozen: vi.fn(), sequence: vi.fn(), lock: vi.fn(), receipt: vi.fn(), projectSnapshot: vi.fn(), balance: vi.fn(), report: vi.fn(), ledger: vi.fn(), completeLedger: vi.fn(), updateProject: vi.fn(), rejectRequest: vi.fn() }));
vi.mock('../../models/disbursementModel', () => ({ rejectExecutorRequestAfterProjectClosure: mocks.rejectRequest }));
vi.mock('../../models/auditorFieldReportModel', () => ({ findAuditorFieldReportByProjectId: mocks.report }));
vi.mock('../../models/auditorPenaltyLedgerModel', () => ({ findAuditorLedgerEntryByFieldReportAndType: mocks.ledger, confirmCommitteeAuditorPenalty: mocks.completeLedger }));
vi.mock('../../repositories/projectRepository', () => ({ updateProjectIfStatus: mocks.updateProject }));
vi.mock('../../models/authModel', () => ({ findUserById: mocks.user }));
vi.mock('../../models/activeProjectChallengeModel', () => ({ ActiveProjectChallengeModel: {
  findOneAndUpdate: () => ({ lean: () => ({ exec: async () => null }) })
} }));
vi.mock('../../models/projectModel', () => ({ findProjectByProjectId: mocks.project }));
vi.mock('../../models/executorProjectDecisionModel', () => ({ createExecutorProjectDecision: mocks.create, findExecutorProjectDecision: mocks.decision,
  saveExecutorProjectSignature: mocks.save, findExecutorProjectSignature: mocks.challenge, consumeExecutorProjectSignature: mocks.consume,
  findExecutorProjectSignatures: mocks.signatures, confirmExecutorProjectDecision: mocks.confirmed }));
vi.mock('../../services/disbursementExecutorChain.service', () => ({ getDisbursementExecutorContext: async () => ({ chainId: 80002, address: '0x9999999999999999999999999999999999999999', confirmations: 12,
  contract: { committeeGovernance: async () => '0x8888888888888888888888888888888888888888', paused: async () => false },
  provider: { getBlock: async () => ({ timestamp: Math.floor(Date.now() / 1000) }), getTransactionReceipt: mocks.receipt } }) }));
vi.mock('ethers', async importOriginal => ({ ...await importOriginal<typeof import('ethers')>(), Contract: class {
  committeeEpoch = mocks.epoch; getSeats = mocks.seats; projectFrozen = mocks.frozen; projectArbitrationSequence = mocks.sequence; getEvidenceLock = mocks.lock;
  async paused() { return false; }
  async evidenceLockCount() { return 1n; }
  async evidenceClearSubjectId() { return '0x' + 'aa'.repeat(32); }
  async projectArbitrationSubjectId() { return '0x' + 'bb'.repeat(32); }
  async isValidSignature() { return '0xffffffff'; }
  async donationRanking() { return '0x7777777777777777777777777777777777777777'; }
  async auditorStaking() { return '0x6666666666666666666666666666666666666666'; }
  async disbursementExecutor() { return '0x9999999999999999999999999999999999999999'; }
  async projectClosureSubjectId() { return '0x' + 'cc'.repeat(32); }
  async auditorSlashSubjectId() { return '0x' + 'dd'.repeat(32); }
  getProjectSnapshot = mocks.projectSnapshot;
  stakedBalance = mocks.balance;
} }));

import { EXECUTOR_PROJECT_CONTROL_ABI, buildExecutorProjectTypedData, prepareExecutorProjectSignature, submitExecutorProjectSignature,
  prepareExecutorProjectTransaction, confirmExecutorProjectTransaction, getExecutorProjectDecisionDetail, proposeExecutorProjectDecision } from '../../services/executorProjectDecision.service';

const wallets = Array.from({ length: 5 }, (_, index) => new Wallet('0x' + (index + 1).toString(16).padStart(64, '0')));
const executor = '0x9999999999999999999999999999999999999999';
let decision: ExecutorProjectDecision;
let stored: ExecutorProjectSignature[];

/** Phát và ký challenge thật theo đúng domain của đề xuất; chỉ mock các cổng DB/RPC. */
async function signSeat(index: number): Promise<ExecutorProjectSignature> {
  const payload = await prepareExecutorProjectSignature(`user-${index}`, decision.decisionId);
  const challenge = mocks.save.mock.calls.at(-1)![0] as ExecutorProjectSignature;
  const signature = await wallets[index].signTypedData(payload.domain, payload.types, payload.value);
  mocks.challenge.mockResolvedValue(challenge);
  await submitExecutorProjectSignature(`user-${index}`, decision.decisionId, payload.signingRequestId, signature);
  const signed = { ...challenge, signature };
  stored.push(signed);
  return signed;
}

describe('Executor project decision signatures and quorum', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-23T12:00:00Z'));
    decision = { decisionId: 'decision-1', projectId: '123', action: 'CLEAR_EVIDENCE', lockId: '0', sequence: null,
      reason: 'Đã xác minh đầy đủ chứng từ khẩn cấp và ảnh hiện trường.', evidenceCids: ['bafy' + 'a'.repeat(30)],
      reasonHash: id('evidence'), subjectId: '0x' + 'aa'.repeat(32), chainId: 80002, executorAddress: executor,
      createdBy: 'operator', createdAt: new Date(), confirmedTransactionHash: null };
    stored = [];
    mocks.user.mockImplementation(async (userId: string) => {
      const index = Number(userId.replace('user-', ''));
      return { id: userId, accountStatus: 'ACTIVE', role: index === 0 ? 'executive_chair' : 'executive_member', governanceWalletAddress: wallets[index]?.address };
    });
    mocks.project.mockResolvedValue({ projectId: '123', organizationId: 'owner', status: 'ACTIVE' });
    mocks.decision.mockImplementation(async () => decision);
    mocks.signatures.mockImplementation(async () => stored);
    mocks.consume.mockResolvedValue(true);
    mocks.epoch.mockResolvedValue(7n);
    mocks.seats.mockResolvedValue([wallets.map(wallet => wallet.address), [1n, 2n, 2n, 2n, 2n]]);
    mocks.lock.mockImplementation(async () => ({ amount: 100n, cleared: false, deadline: BigInt(Math.floor(new Date('2026-09-24T12:00:00Z').getTime() / 1000)) }));
    mocks.frozen.mockResolvedValue(false);
    mocks.sequence.mockResolvedValue(0n);
    mocks.projectSnapshot.mockResolvedValue({ exists: true, projectStatus: 1n });
    mocks.balance.mockResolvedValue(1000n);
    mocks.updateProject.mockResolvedValue({ projectId: '123', status: 'CLOSED' });
  });
  afterEach(() => vi.useRealTimers());

  it('trong hạn cho phép đúng Chair + 2 Member ký và dựng clearEvidenceLock', async () => {
    for (const index of [0, 1, 2]) await signSeat(index);
    const transaction = await prepareExecutorProjectTransaction('user-0', decision.decisionId);
    const parsed = new Interface(EXECUTOR_PROJECT_CONTROL_ABI).parseTransaction(transaction);
    expect(parsed?.name).toBe('clearEvidenceLock');
    expect(parsed?.args[0]).toBe(123n);
    expect(parsed?.args[1]).toBe(0n);
    expect(parsed?.args[2]).toBe(decision.reasonHash);
    expect(parsed?.args[3]).toHaveLength(3);
  });

  it('ba Member thiếu Chair không thể gỡ khóa', async () => {
    for (const index of [1, 2, 3]) await signSeat(index);
    await expect(prepareExecutorProjectTransaction('user-1', decision.decisionId)).rejects.toMatchObject({ errorCode: 'SIGNATURES_REQUIRED' });
  });

  it('sau hạn 14 ngày chỉ đúng 5/5 mới được dựng giao dịch', async () => {
    vi.setSystemTime(new Date('2026-09-25T12:00:00Z'));
    for (const index of [0, 1, 2, 3]) await signSeat(index);
    expect(stored.every(item => item.kind === 1)).toBe(true);
    await expect(prepareExecutorProjectTransaction('user-0', decision.decisionId)).rejects.toMatchObject({ errorCode: 'SIGNATURES_REQUIRED' });
    await signSeat(4);
    const transaction = await prepareExecutorProjectTransaction('user-0', decision.decisionId);
    expect(new Interface(EXECUTOR_PROJECT_CONTROL_ABI).parseTransaction(transaction)?.args[3]).toHaveLength(5);
  });

  it('không tái dùng chữ ký 3/5 khi khóa đã chuyển sang ngưỡng quá hạn', async () => {
    for (const index of [0, 1, 2]) await signSeat(index);
    vi.setSystemTime(new Date('2026-09-25T12:00:00Z'));
    await expect(prepareExecutorProjectTransaction('user-0', decision.decisionId)).rejects.toMatchObject({ errorCode: 'SIGNATURES_REQUIRED' });
  });

  it('đóng băng luôn cần 5/5 và subject sequence đúng Executor', async () => {
    decision = { ...decision, action: 'FREEZE', lockId: null, sequence: '1', subjectId: '0x' + 'bb'.repeat(32) };
    for (const index of [0, 1, 2]) await signSeat(index);
    await expect(prepareExecutorProjectTransaction('user-0', decision.decisionId)).rejects.toMatchObject({ errorCode: 'SIGNATURES_REQUIRED' });
    for (const index of [3, 4]) await signSeat(index);
    const transaction = await prepareExecutorProjectTransaction('user-0', decision.decisionId);
    expect(new Interface(EXECUTOR_PROJECT_CONTROL_ABI).parseTransaction(transaction)?.name).toBe('freezeProject');
  });

  it('đổi epoch sau phát challenge buộc ký lại', async () => {
    await prepareExecutorProjectSignature('user-0', decision.decisionId);
    const challenge = mocks.save.mock.calls.at(-1)![0] as ExecutorProjectSignature;
    const payload = buildExecutorProjectTypedData(decision, challenge);
    mocks.challenge.mockResolvedValue(challenge);
    mocks.epoch.mockResolvedValue(8n);
    const signature = await wallets[0].signTypedData(payload.domain, payload.types, payload.value);
    await expect(submitExecutorProjectSignature('user-0', decision.decisionId, challenge.signingRequestId, signature)).rejects.toMatchObject({ errorCode: 'SIGNING_REQUEST_INVALID' });
    expect(mocks.consume).not.toHaveBeenCalled();
  });

  it('không nhận chữ ký cùng ví nhưng sai domain', async () => {
    const payload = await prepareExecutorProjectSignature('user-0', decision.decisionId);
    mocks.challenge.mockResolvedValue(mocks.save.mock.calls.at(-1)![0]);
    const signature = await wallets[0].signTypedData({ ...payload.domain, name: 'CommitteeGovernance' }, payload.types, payload.value);
    await expect(submitExecutorProjectSignature('user-0', decision.decisionId, payload.signingRequestId, signature)).rejects.toMatchObject({ errorCode: 'INVALID_SIGNATURE' });
    expect(mocks.consume).not.toHaveBeenCalled();
  });

  it('receipt sai evidenceHash không được xác nhận là đã gỡ khóa', async () => {
    const event = new Interface(EXECUTOR_PROJECT_CONTROL_ABI).encodeEventLog('EvidenceLockCleared', [123n, 0n, id('wrong'), false]);
    mocks.receipt.mockResolvedValue({ status: 1, to: executor, confirmations: async () => 12, logs: [{ address: executor, ...event }] });
    await expect(confirmExecutorProjectTransaction('user-0', decision.decisionId, '0xhash')).rejects.toMatchObject({ errorCode: 'CHAIN_BINDING_MISMATCH' });
    expect(mocks.confirmed).not.toHaveBeenCalled();
  });

  it('vẫn đọc được hồ sơ đã gỡ khóa trên chain để khôi phục xác nhận hash', async () => {
    mocks.lock.mockResolvedValue({ amount: 100n, deadline: 1n, cleared: true });
    const detail = await getExecutorProjectDecisionDetail('user-0', decision.decisionId);
    expect(detail).toMatchObject({ decision, actionable: false, requiredSignatures: null });
    expect(detail.unavailableReason).toContain('đã được gỡ');
    const event = new Interface(EXECUTOR_PROJECT_CONTROL_ABI).encodeEventLog('EvidenceLockCleared', [123n, 0n, decision.reasonHash, false]);
    mocks.receipt.mockResolvedValue({ status: 1, to: executor, confirmations: async () => 12, logs: [{ address: executor, ...event }] });
    await confirmExecutorProjectTransaction('user-0', decision.decisionId, '0xhash');
    expect(mocks.confirmed).toHaveBeenCalledWith(decision.decisionId, '0xhash');
  });

  it('RPC hỏng không bị biến thành hồ sơ đã thực hiện hoặc có thể ký', async () => {
    mocks.lock.mockRejectedValue(new Error('RPC unavailable'));
    await expect(getExecutorProjectDecisionDetail('user-0', decision.decisionId)).rejects.toThrow('RPC unavailable');
  });

  it('hủy dự án cần năm chữ ký và chỉ đồng bộ CLOSED sau receipt đúng', async () => {
    decision = { ...decision, action: 'CLOSE_PROJECT', lockId: null, subjectId: '0x' + 'cc'.repeat(32) };
    for (const index of [0, 1, 2, 3]) await signSeat(index);
    await expect(prepareExecutorProjectTransaction('user-0', decision.decisionId)).rejects.toMatchObject({ errorCode: 'SIGNATURES_REQUIRED' });
    await signSeat(4);
    const transaction = await prepareExecutorProjectTransaction('user-0', decision.decisionId);
    expect(new Interface(EXECUTOR_PROJECT_CONTROL_ABI).parseTransaction(transaction)?.name).toBe('closeProject');
    const event = new Interface(EXECUTOR_PROJECT_CONTROL_ABI).encodeEventLog('ProjectClosedByCommittee', [123n, decision.reasonHash]);
    const rejected = new Interface(EXECUTOR_PROJECT_CONTROL_ABI).encodeEventLog('RequestStatusChanged', [12n, 1, 5, decision.reasonHash]);
    mocks.receipt.mockResolvedValue({ status: 1, to: executor, confirmations: async () => 12, logs: [{ address: executor, ...event }, { address: executor, ...rejected }] });
    await confirmExecutorProjectTransaction('user-0', decision.decisionId, '0xclosed');
    expect(mocks.rejectRequest).toHaveBeenCalledWith({ projectId: '123', chainId: 80002, executorAddress: executor, onChainRequestId: 12 });
    expect(mocks.updateProject).toHaveBeenCalledWith('123', 'ACTIVE', expect.objectContaining({ status: 'CLOSED', closureState: 'SYNCED' }));
  });

  it('phạt cọc dùng đúng ví/số tiền/mã vụ việc và không hoàn tất sổ nếu receipt sai amount', async () => {
    decision = { ...decision, action: 'SLASH_AUDITOR', lockId: null, subjectId: '0x' + 'dd'.repeat(32), penalty: { fieldReportId: 'report-1', auditorUserId: 'auditor-1', staker: wallets[4].address, amount: '100', reasonCode: 'CASE-1' } };
    for (const index of [0, 1, 2, 3, 4]) await signSeat(index);
    const transaction = await prepareExecutorProjectTransaction('user-0', decision.decisionId);
    const call = new Interface(EXECUTOR_PROJECT_CONTROL_ABI).parseTransaction(transaction);
    expect(call?.name).toBe('slashAuditor');
    expect(call?.args[0]).toBe(wallets[4].address);
    expect(call?.args[1]).toBe(100n);
    const event = new Interface(EXECUTOR_PROJECT_CONTROL_ABI).encodeEventLog('AuditorSlashedByCommittee', [wallets[4].address, 101n, id('CASE-1'), decision.reasonHash]);
    mocks.receipt.mockResolvedValue({ status: 1, to: executor, confirmations: async () => 12, logs: [{ address: executor, ...event }] });
    await expect(confirmExecutorProjectTransaction('user-0', decision.decisionId, '0xslash')).rejects.toMatchObject({ errorCode: 'CHAIN_BINDING_MISMATCH' });
    expect(mocks.completeLedger).not.toHaveBeenCalled();
    const valid = new Interface(EXECUTOR_PROJECT_CONTROL_ABI).encodeEventLog('AuditorSlashedByCommittee', [wallets[4].address, 100n, id('CASE-1'), decision.reasonHash]);
    mocks.receipt.mockResolvedValue({ status: 1, to: executor, confirmations: async () => 12, logs: [{ address: executor, ...valid }] });
    mocks.completeLedger.mockResolvedValue(false);
    await expect(confirmExecutorProjectTransaction('user-0', decision.decisionId, '0xslash')).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(mocks.confirmed).not.toHaveBeenCalled();
    mocks.completeLedger.mockResolvedValue(true);
    await confirmExecutorProjectTransaction('user-0', decision.decisionId, '0xslash');
    expect(mocks.completeLedger).toHaveBeenCalledWith({ fieldReportId: 'report-1', auditorUserId: 'auditor-1', amount: '100', reasonCode: 'CASE-1' }, '0xslash');
  });

  it('không cho gắn khoản phạt của biên bản khác vào dự án đang duyệt', async () => {
    mocks.report.mockResolvedValue({ reportId: 'correct-report', auditorUserId: 'auditor-1' });
    await expect(proposeExecutorProjectDecision('user-0', { projectId: '123', action: 'SLASH_AUDITOR', lockId: null, reason: decision.reason, evidenceCids: decision.evidenceCids, penaltyFieldReportId: 'wrong-report' })).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('dự án đã Closed không còn đường phát payload gỡ băng', async () => {
    decision = { ...decision, action: 'UNFREEZE', lockId: null, sequence: '1', subjectId: '0x' + 'bb'.repeat(32) };
    mocks.frozen.mockResolvedValue(true);
    mocks.projectSnapshot.mockResolvedValue({ exists: true, projectStatus: 3n });
    await expect(prepareExecutorProjectSignature('user-0', decision.decisionId)).rejects.toMatchObject({ errorCode: 'INVALID_STATUS_TRANSITION' });
    expect(mocks.save).not.toHaveBeenCalled();
  });
});
