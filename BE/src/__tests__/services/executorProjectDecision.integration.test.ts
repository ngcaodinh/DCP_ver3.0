import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';

const executor = '0x9999999999999999999999999999999999999999';
vi.mock('../../models/authModel', () => ({ findUserById: async (userId: string) => ({ id: userId, accountStatus: 'ACTIVE', role: userId === 'operator' ? 'regulatory' : 'auditor', walletAddress: '0x1111111111111111111111111111111111111111' }) }));
vi.mock('../../models/projectModel', () => ({ findProjectByProjectId: async () => ({ projectId: '123', organizationId: 'owner', status: 'ACTIVE' }) }));
vi.mock('../../models/auditorFieldReportModel', () => ({ findAuditorFieldReportByProjectId: async () => ({ reportId: 'report-1', auditorUserId: 'auditor-1' }) }));
vi.mock('../../services/disbursementExecutorChain.service', () => ({ getDisbursementExecutorContext: async () => ({ address: '0x9999999999999999999999999999999999999999', chainId: 80002,
  contract: { committeeGovernance: async () => '0x8888888888888888888888888888888888888888', paused: async () => false }, provider: { getBlock: async () => ({ timestamp: Math.floor(Date.now() / 1000) }) } }) }));
vi.mock('ethers', async original => ({ ...await original<typeof import('ethers')>(), Contract: class {
  async committeeEpoch() { return 7n; }
  async getSeats() { return [[], []]; }
  async paused() { return false; }
  async auditorStaking() { return '0x6666666666666666666666666666666666666666'; }
  async disbursementExecutor() { return '0x9999999999999999999999999999999999999999'; }
  async stakedBalance() { return 1000n; }
  async auditorSlashSubjectId() { return '0x' + 'dd'.repeat(32); }
} }));

import { proposeExecutorProjectDecision } from '../../services/executorProjectDecision.service';
import { createExecutorProjectDecision, findExecutorProjectSignatures } from '../../models/executorProjectDecisionModel';
import { claimAuditorLedgerEntry, countAuditorPenalties, confirmCommitteeAuditorPenalty } from '../../models/auditorPenaltyLedgerModel';
import { runMongoTransaction } from '../../utils/mongoTransaction';

let replica: MongoMemoryReplSet;
const proposal = { projectId: '123', action: 'SLASH_AUDITOR' as const, lockId: null, reason: 'Đề xuất phạt sau khi đối chiếu biên bản và chứng từ hiện trường.', evidenceCids: ['bafy' + 'a'.repeat(30)], penaltyFieldReportId: 'report-1', penaltyAmountVnd: 100 };

describe('Executor penalty proposal atomicity', () => {
  beforeAll(async () => {
    replica = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(replica.getUri());
    await Promise.all(['ExecutorProjectDecision', 'ExecutorProjectSignature', 'AuditorPenaltyLedger'].map(name => mongoose.model(name).init()));
  }, 60000);
  afterAll(async () => { await mongoose.disconnect(); await replica?.stop(); });
  beforeEach(async () => { await Promise.all(['ExecutorProjectDecision', 'ExecutorProjectSignature', 'AuditorPenaltyLedger'].map(name => mongoose.model(name).deleteMany({}))); });

  it('hai đề xuất khác số tiền không thể tạo hai khoản phạt cho cùng biên bản', async () => {
    const results = await Promise.allSettled([proposeExecutorProjectDecision('operator', proposal), proposeExecutorProjectDecision('operator', { ...proposal, penaltyAmountVnd: 101 })]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(await mongoose.model('AuditorPenaltyLedger').countDocuments()).toBe(1);
    expect(await mongoose.model('ExecutorProjectDecision').countDocuments()).toBe(1);
    const ledger = await mongoose.model('AuditorPenaltyLedger').findOne().lean<{ amount: string }>();
    const decision = await mongoose.model('ExecutorProjectDecision').findOne().lean<{ penalty: { amount: string } }>();
    expect(decision?.penalty.amount).toBe(ledger?.amount);
    expect(await countAuditorPenalties('auditor-1')).toBe(0);
  });

  it('rollback khoản phạt nếu ghi đề xuất thất bại, không để khoản PENDING mồ côi', async () => {
    await expect(runMongoTransaction(async session => {
      await claimAuditorLedgerEntry({ ledgerId: 'ledger-1', auditorUserId: 'auditor-1', fieldReportId: 'report-1', fieldCaseId: 'case-1', milestoneIndex: 0, entryType: 'PENALTY', amount: '100', reasonCode: 'CASE-1', txHash: null, status: 'PENDING', payableAt: null, createdAt: new Date() }, session);
      await createExecutorProjectDecision({ decisionId: 'decision-1', projectId: '123', action: 'SLASH_AUDITOR', reason: '', evidenceCids: proposal.evidenceCids, reasonHash: 'hash', subjectId: 'subject', sequence: null, lockId: null, chainId: 80002, executorAddress: executor, createdBy: 'operator', createdAt: new Date(), confirmedTransactionHash: null }, session);
    }, true)).rejects.toThrow();
    expect(await mongoose.model('AuditorPenaltyLedger').countDocuments()).toBe(0);
    expect(await mongoose.model('ExecutorProjectDecision').countDocuments()).toBe(0);
  });

  it('số tiền vượt cọc bị chặn trước khi ghi sổ', async () => {
    await expect(proposeExecutorProjectDecision('operator', { ...proposal, penaltyAmountVnd: 1001 })).rejects.toMatchObject({ errorCode: 'INVALID_STATUS_TRANSITION' });
    expect(await mongoose.model('AuditorPenaltyLedger').countDocuments()).toBe(0);
  });

  it('xác nhận sổ phạt chỉ chấp nhận đúng nội dung và retry cùng hash', async () => {
    const decision = await proposeExecutorProjectDecision('operator', proposal);
    const { fieldReportId, auditorUserId, amount, reasonCode } = decision.penalty!;
    const penalty = { fieldReportId, auditorUserId, amount, reasonCode };
    expect(await confirmCommitteeAuditorPenalty({ ...penalty, amount: '101' }, '0xfirst')).toBe(false);
    expect(await countAuditorPenalties(auditorUserId)).toBe(0);
    expect(await confirmCommitteeAuditorPenalty(penalty, '0xfirst')).toBe(true);
    expect(await confirmCommitteeAuditorPenalty(penalty, '0xfirst')).toBe(true);
    expect(await confirmCommitteeAuditorPenalty(penalty, '0xother')).toBe(false);
    expect(await confirmCommitteeAuditorPenalty({ ...penalty, fieldReportId: 'missing' }, '0xfirst')).toBe(false);
    expect(await countAuditorPenalties(auditorUserId)).toBe(1);
  });

  it('chữ ký ghế cũ không chiếm hết giới hạn đọc của roster hiện tại', async () => {
    const entries = Array.from({ length: 61 }, (_, index) => ({ signingRequestId: `sig-${index}`, decisionId: 'decision-1', userId: `user-${index}`, signer: `0x${(index + 1).toString(16).padStart(40, '0')}`, seat: 2, kind: 1, committeeEpoch: index === 60 ? '7' : '6', nonce: String(index), deadline: String(Math.floor(Date.now() / 1000) + 3600), expiresAt: new Date(Date.now() + 3600000), signature: '0x1234' }));
    await mongoose.model('ExecutorProjectSignature').insertMany(entries);
    const current = await findExecutorProjectSignatures('decision-1', { signers: [entries[60].signer], committeeEpoch: '7', kind: 1 });
    expect(current.map(item => item.signingRequestId)).toEqual(['sig-60']);
  });
});
