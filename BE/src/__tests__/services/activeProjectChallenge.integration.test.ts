import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose, { type ClientSession } from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { Interface } from 'ethers';

const mocks = vi.hoisted(() => ({ user: vi.fn(), balance: vi.fn(), registry: vi.fn(), cleanup: vi.fn(), release: vi.fn(), receipt: vi.fn(), snapshot: vi.fn(), stakingAddress: vi.fn(), processPhotos: vi.fn() }));
vi.mock('../../models/authModel', () => ({ findUserById: mocks.user }));
vi.mock('../../repositories/projectRepository', async () => {
  const { default: db } = await import('mongoose');
  return {
    findProjectById: async (projectId: string) => db.model('ActiveChallengeTestProject').findOne({ projectId }).lean().exec(),
    updateProjectIfStatus: async (projectId: string, status: string, patch: object, session?: ClientSession) => db.model('ActiveChallengeTestProject').findOneAndUpdate({ projectId, status }, { $set: patch }, { session, returnDocument: 'after' }).lean().exec()
  };
});
vi.mock('../../models/projectModel', async () => {
  const { default: db } = await import('mongoose');
  return { findProjectByProjectId: async (projectId: string) => db.model('ActiveChallengeTestProject').findOne({ projectId }).lean().exec() };
});
vi.mock('../../config/auditorStakingContract', () => ({ getReadOnlyAuditorStakingContract: () => ({ stakedBalance: mocks.balance, minimumStakeThreshold: async () => 100n, getAddress: mocks.stakingAddress }) }));
vi.mock('../../repositories/evidencePhotoRegistryRepository', () => ({ createEvidencePhotoRegistryRecordsFromRepository: mocks.registry }));
vi.mock('../../services/evidencePhotoCapture.service', () => ({ processCapturedEvidencePhotos: mocks.processPhotos, cleanupCapturedEvidencePhotos: mocks.cleanup, releaseCapturedEvidencePhotoReservations: mocks.release }));
vi.mock('../../services/disbursementExecutorChain.service', () => ({ getDisbursementExecutorContext: async () => ({ address: '0x9999999999999999999999999999999999999999', chainId: 80002, confirmations: 12,
  contract: { committeeGovernance: async () => '0x8888888888888888888888888888888888888888', paused: async () => false },
  provider: { getBlock: async () => ({ timestamp: Math.floor(Date.now() / 1000) }), getTransactionReceipt: mocks.receipt } }) }));
vi.mock('ethers', async original => ({ ...await original<typeof import('ethers')>(), Contract: class {
  async committeeEpoch() { return 7n; }
  async getSeats() { return [[], []]; }
  async paused() { return false; }
  async projectFrozen() { return false; }
  async projectArbitrationSequence() { return 0n; }
  async projectArbitrationSubjectId() { return '0x' + 'bb'.repeat(32); }
  async auditorStaking() { return '0x6666666666666666666666666666666666666666'; }
  async donationRanking() { return '0x7777777777777777777777777777777777777777'; }
  async disbursementExecutor() { return '0x9999999999999999999999999999999999999999'; }
  getProjectSnapshot = mocks.snapshot;
} }));

import { submitActiveProjectChallenge } from '../../services/activeProjectChallenge.service';
import { ActiveProjectChallengeModel, listActiveProjectChallenges } from '../../models/activeProjectChallengeModel';
import { ProjectChallengeMongoModel } from '../../models/projectChallengeModel';
import { findAuditorStakeGuardByUserId, initializeAuditorStakeGuard, acquireAuditorUnstakeLock } from '../../models/auditorStakeGuardModel';
import { createExecutorProjectDecision, findExecutorProjectDecision } from '../../models/executorProjectDecisionModel';
import { EXECUTOR_PROJECT_CONTROL_ABI, confirmExecutorProjectTransaction } from '../../services/executorProjectDecision.service';

let replica: MongoMemoryReplSet;
const executor = '0x9999999999999999999999999999999999999999';
const reason = 'Auditor phát hiện chứng từ giải ngân không khớp với công trình tại hiện trường.';
const names = ['ActiveChallengeTestProject', 'ActiveProjectChallenge', 'ProjectChallenge', 'AuditorStakeGuard', 'ExecutorProjectDecision', 'EvidencePostHocLocalization'];

/** Dựng receipt đúng commitment để kiểm projector bằng DB thật, không giả trạng thái từ trình duyệt. */
async function receiptFor(decisionId: string, frozen: boolean, confirmations = 12): Promise<void> {
  const decision = (await findExecutorProjectDecision(decisionId))!;
  const event = new Interface(EXECUTOR_PROJECT_CONTROL_ABI).encodeEventLog('ProjectFreezeUpdated', [123n, frozen, BigInt(decision.sequence!), decision.reasonHash]);
  mocks.receipt.mockResolvedValue({ status: 1, to: executor, confirmations: async () => confirmations, logs: [{ address: executor, ...event }] });
}

describe('ACTIVE project challenge atomicity and receipt projection', () => {
  beforeAll(async () => {
    mongoose.model('ActiveChallengeTestProject', new mongoose.Schema({ projectId: String, status: String, organizationId: String, updatedAt: Date }));
    replica = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(replica.getUri());
    await Promise.all(names.map(name => mongoose.model(name).init()));
  }, 60000);
  afterAll(async () => { await mongoose.disconnect(); await replica?.stop(); });
  beforeEach(async () => {
    vi.resetAllMocks();
    await Promise.all(names.map(name => mongoose.model(name).deleteMany({})));
    await mongoose.model('ActiveChallengeTestProject').create(Array.from({ length: 8 }, (_, index) => ({ projectId: String(123 + index), status: 'ACTIVE', organizationId: 'owner', updatedAt: new Date() })));
    mocks.user.mockImplementation(async (id: string) => ({ id, role: id === 'operator' ? 'regulatory' : 'auditor', accountStatus: 'ACTIVE', isSybil: false, walletAddress: '0x1111111111111111111111111111111111111111' }));
    mocks.balance.mockResolvedValue(100n);
    mocks.stakingAddress.mockResolvedValue('0x6666666666666666666666666666666666666666');
    mocks.snapshot.mockResolvedValue({ exists: true, projectStatus: 1n });
    mocks.processPhotos.mockResolvedValue([]);
  });

  it('ghi một hồ sơ và một đề xuất khi hai auditor gửi đồng thời, giữ dự án ACTIVE', async () => {
    const results = await Promise.allSettled(['auditor-1', 'auditor-2'].map(user => submitActiveProjectChallenge(user, { projectId: '123', reason })));
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find(result => result.status === 'rejected')).toMatchObject({ reason: { errorCode: 'DUPLICATE_SUBMISSION' } });
    const record = await ActiveProjectChallengeModel.findOne().lean();
    expect(record).toMatchObject({ projectId: '123', status: 'AWAITING_SIGNATURES', active: true, freezeTransactionHash: null });
    expect(await mongoose.model('ExecutorProjectDecision').countDocuments()).toBe(1);
    expect(await findExecutorProjectDecision(record!.freezeDecisionId)).toMatchObject({ activeChallengeId: record!.challengeId, action: 'FREEZE', sequence: '1' });
    expect((await findAuditorStakeGuardByUserId(record!.auditorUserId))?.openCaseIds).toEqual([`ACTIVE_PROJECT_CHALLENGE:${record!.challengeId}`]);
    expect(await mongoose.model('ActiveChallengeTestProject').findOne({ projectId: '123' })).toMatchObject({ status: 'ACTIVE' });
    await expect(submitActiveProjectChallenge(record!.auditorUserId, { projectId: '123', reason })).rejects.toMatchObject({ errorCode: 'DUPLICATE_SUBMISSION' });
  });

  it('rollback hồ sơ, đề xuất và guard khi DB lỗi; lần thử lại tạo đúng một hồ sơ', async () => {
    mocks.registry.mockRejectedValueOnce(new Error('DB write failed'));
    await expect(submitActiveProjectChallenge('auditor-1', { projectId: '123', reason })).rejects.toThrow('DB write failed');
    expect(await ActiveProjectChallengeModel.countDocuments()).toBe(0);
    expect(await mongoose.model('ExecutorProjectDecision').countDocuments()).toBe(0);
    expect((await findAuditorStakeGuardByUserId('auditor-1'))?.openCaseIds).toEqual([]);
    expect(mocks.release).toHaveBeenCalledTimes(1);
    expect(mocks.cleanup).toHaveBeenCalledTimes(1);
    await expect(submitActiveProjectChallenge('auditor-1', { projectId: '123', reason })).resolves.toMatchObject({ freezeStatus: 'AWAITING_SIGNATURES' });
    expect(await ActiveProjectChallengeModel.countDocuments()).toBe(1);
  });

  it.each(['RPC', 'staking', 'snapshot'])('không ghi hồ sơ khi %s lỗi hoặc sai deployment', async failure => {
    if (failure === 'RPC') mocks.snapshot.mockRejectedValue(new Error('RPC unavailable'));
    if (failure === 'staking') mocks.stakingAddress.mockResolvedValue('0x5555555555555555555555555555555555555555');
    if (failure === 'snapshot') mocks.snapshot.mockResolvedValue({ exists: true, projectStatus: 3n });
    await expect(submitActiveProjectChallenge('auditor-1', { projectId: '123', reason })).rejects.toThrow();
    expect(await ActiveProjectChallengeModel.countDocuments()).toBe(0);
    expect(await mongoose.model('ExecutorProjectDecision').countDocuments()).toBe(0);
    expect((await findAuditorStakeGuardByUserId('auditor-1'))?.openCaseIds).toEqual([]);
  });

  it.each(['wrong-role', 'suspended', 'sybil', 'own-project', 'low-stake', 'wallet-lock'])('chặn auditor không hợp lệ: %s', async failure => {
    const actor = await mocks.user('auditor-1');
    if (failure === 'wrong-role') actor.role = 'donor';
    if (failure === 'suspended') actor.accountStatus = 'SUSPENDED';
    if (failure === 'sybil') actor.isSybil = true;
    mocks.user.mockResolvedValue(actor);
    if (failure === 'own-project') await mongoose.model('ActiveChallengeTestProject').updateOne({ projectId: '123' }, { $set: { organizationId: 'auditor-1' } });
    if (failure === 'low-stake') mocks.balance.mockResolvedValue(99n);
    if (failure === 'wallet-lock') { await initializeAuditorStakeGuard('auditor-1'); await acquireAuditorUnstakeLock('auditor-1', 'unstake-1'); }
    await expect(submitActiveProjectChallenge('auditor-1', { projectId: '123', reason })).rejects.toMatchObject({ statusCode: failure === 'wallet-lock' ? 409 : 403 });
    expect(await ActiveProjectChallengeModel.countDocuments()).toBe(0);
  });

  it('quota dùng chung với niêm yết và không vượt ngưỡng khi gửi song song ở nhiều dự án', async () => {
    await ProjectChallengeMongoModel.collection.insertMany(Array.from({ length: 4 }, (_, index) => ({ challengeId: `listing-${index}`, projectId: `listing-${index}`, round: 1, challengerUserId: 'auditor-1', submittedAt: new Date() })));
    await initializeAuditorStakeGuard('auditor-1');
    const results = await Promise.allSettled(['123', '124', '125'].map(projectId => submitActiveProjectChallenge('auditor-1', { projectId, reason })));
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected').every(result => result.reason.errorCode === 'RATE_LIMIT_EXCEEDED')).toBe(true);
    expect(await ActiveProjectChallengeModel.countDocuments()).toBe(1);
  });

  it('chỉ đánh dấu FROZEN sau receipt đủ block và chỉ trả lịch sử của đúng auditor', async () => {
    const result = await submitActiveProjectChallenge('auditor-1', { projectId: '123', reason });
    await receiptFor(result.freezeDecisionId, true, 11);
    await expect(confirmExecutorProjectTransaction('operator', result.freezeDecisionId, '0xfreeze')).rejects.toMatchObject({ errorCode: 'CHAIN_UNCONFIRMED' });
    expect(await ActiveProjectChallengeModel.findOne()).toMatchObject({ status: 'AWAITING_CONFIRMATIONS', freezeTransactionHash: null });
    await receiptFor(result.freezeDecisionId, true);
    await confirmExecutorProjectTransaction('operator', result.freezeDecisionId, '0xfreeze');
    await confirmExecutorProjectTransaction('operator', result.freezeDecisionId, '0xfreeze');
    expect(await ActiveProjectChallengeModel.findOne()).toMatchObject({ status: 'FROZEN', freezeTransactionHash: '0xfreeze' });
    expect(await listActiveProjectChallenges('auditor-2', 1)).toEqual([]);
    const history = await listActiveProjectChallenges('auditor-1', 1);
    expect(history).toHaveLength(1);
    expect(history[0]).not.toHaveProperty('evidencePhotos');
    expect(history[0]).not.toHaveProperty('auditorUserId');
  });

  it('gỡ băng nhả đúng guard; xác nhận đóng băng đến muộn không mở lại vụ đã xử', async () => {
    const result = await submitActiveProjectChallenge('auditor-1', { projectId: '123', reason });
    const freeze = (await findExecutorProjectDecision(result.freezeDecisionId))!;
    await createExecutorProjectDecision({ ...freeze, decisionId: 'unfreeze-1', action: 'UNFREEZE', sequence: '2' });
    await receiptFor('unfreeze-1', false);
    await confirmExecutorProjectTransaction('operator', 'unfreeze-1', '0xunfreeze');
    expect((await findAuditorStakeGuardByUserId('auditor-1'))?.openCaseIds).toEqual([]);
    const newer = await submitActiveProjectChallenge('auditor-2', { projectId: '123', reason });
    await confirmExecutorProjectTransaction('operator', 'unfreeze-1', '0xunfreeze');
    await receiptFor(result.freezeDecisionId, true);
    await confirmExecutorProjectTransaction('operator', result.freezeDecisionId, '0xfreeze');
    expect(await ActiveProjectChallengeModel.findOne({ challengeId: result.challengeId })).toMatchObject({ status: 'RESOLVED', active: false, freezeTransactionHash: '0xfreeze' });
    expect(await ActiveProjectChallengeModel.findOne({ challengeId: newer.challengeId })).toMatchObject({ status: 'AWAITING_SIGNATURES', active: true });
    expect((await findAuditorStakeGuardByUserId('auditor-2'))?.openCaseIds).toEqual([`ACTIVE_PROJECT_CHALLENGE:${newer.challengeId}`]);
  });

  it('hủy vĩnh viễn giải quyết cả khiếu nại mở sau lúc lập đề xuất hủy', async () => {
    const result = await submitActiveProjectChallenge('auditor-1', { projectId: '123', reason });
    const freeze = (await findExecutorProjectDecision(result.freezeDecisionId))!;
    await createExecutorProjectDecision({ ...freeze, decisionId: 'close-1', action: 'CLOSE_PROJECT', activeChallengeId: null, sequence: null });
    const event = new Interface(EXECUTOR_PROJECT_CONTROL_ABI).encodeEventLog('ProjectClosedByCommittee', [123n, freeze.reasonHash]);
    mocks.receipt.mockResolvedValue({ status: 1, to: executor, confirmations: async () => 12, logs: [{ address: executor, ...event }] });
    await confirmExecutorProjectTransaction('operator', 'close-1', '0xclose');
    expect(await ActiveProjectChallengeModel.findOne()).toMatchObject({ status: 'RESOLVED', active: false, resolutionTransactionHash: '0xclose' });
    expect((await findAuditorStakeGuardByUserId('auditor-1'))?.openCaseIds).toEqual([]);
    expect(await mongoose.model('ActiveChallengeTestProject').findOne({ projectId: '123' })).toMatchObject({ status: 'CLOSED' });
  });

  it('giữ CID và metadata ảnh trong hồ sơ, gắn đúng commitment của đề xuất', async () => {
    const photo = { cid: 'bafy' + 'a'.repeat(30), contentSha256: 'a'.repeat(64), fileName: 'evidence.jpg', mimeType: 'image/jpeg', gps: null, accuracyMeters: null,
      assuranceLevel: 'L0', lowAccuracyOverride: false, capturedAt: new Date(), capturedAtClient: new Date(), geolocationTimestamp: new Date().toISOString(), clockSkewSeconds: 0 };
    mocks.processPhotos.mockResolvedValue([photo]);
    const result = await submitActiveProjectChallenge('auditor-1', { projectId: '123', reason });
    const record = await ActiveProjectChallengeModel.findOne({ challengeId: result.challengeId }).lean();
    expect(record!.evidencePhotos[0]).toMatchObject({ cid: photo.cid, contentSha256: photo.contentSha256, isLowAccuracyOverride: false });
    expect((await findExecutorProjectDecision(result.freezeDecisionId))?.evidenceCids).toEqual([photo.cid]);
    expect(mocks.registry).toHaveBeenCalledWith([expect.objectContaining({ refId: result.challengeId, cid: photo.cid, module: 'PROJECT_CHALLENGE' })], expect.objectContaining({}));
    expect(mocks.cleanup).not.toHaveBeenCalled();
    expect(await mongoose.model('EvidencePostHocLocalization').findOne()).toMatchObject({ refId: result.challengeId, photoContentSha256: photo.contentSha256, status: 'NO_IMPROVEMENT' });
  });
});
