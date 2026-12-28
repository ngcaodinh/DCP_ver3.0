import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';

const mocks = vi.hoisted(() => ({ execution: vi.fn(), context: vi.fn(), users: vi.fn(), notify: vi.fn(), request: vi.fn(), lock: vi.fn(), block: vi.fn(), seats: vi.fn() }));
vi.mock('../../models/authModel', () => ({ findUsersByRole: mocks.users }));
vi.mock('../../models/emergencyExecutionModel', () => ({ findEmergencyExecution: mocks.execution }));
vi.mock('../../services/emergencyChain.service', () => ({ getEmergencyChainContext: mocks.context }));
vi.mock('../../services/notificationService', () => ({ createUserNotification: mocks.notify }));
vi.mock('../../config/logger', () => ({ getLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn() }) }));
import { reconcileEmergencyPostAudit, reconcileEmergencyPostAudits } from '../../services/emergencyPostAuditEscalation.service';
import { EmergencyDisbursementMongoModel, findEmergencyDisbursementById, findEmergencyPostAuditsForEscalation, openEmergencyPostAuditEscalation, markEmergencyPostAuditCleared, touchEmergencyPostAuditCheck } from '../../models/emergencyDisbursementModel';
import { NotificationModel } from '../../models/notificationModel';
import { UserNotificationPreferenceModel } from '../../models/notificationPreferenceModel';

const deadline = Math.floor(Date.now() / 1000) - 3600;
const addresses = Array.from({ length: 6 }, (_, index) => `0x${String(index + 1).repeat(40)}`);
const vault = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const executor = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const recipients = addresses.slice(0, 5).map((address, index) => ({ id: `seat-${index}`, governanceWalletAddress: address, role: index === 0 ? 'executive_chair' : 'executive_member', accountStatus: 'ACTIVE', isSybil: false }));
let replica: MongoMemoryReplSet;

/** Đọc record thật sau mỗi lần xử lý để kiểm retry và cạnh tranh không dựa trên mock persistence. */
async function currentRecord() {
  const record = await findEmergencyDisbursementById('cerf-1');
  if (!record) throw new Error('Thiếu fixture CERF.');
  return record;
}

describe('CERF overdue post-audit escalation', () => {
  beforeAll(async () => {
    replica = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(replica.getUri());
    await Promise.all([EmergencyDisbursementMongoModel.init(), NotificationModel.init(), UserNotificationPreferenceModel.init()]);
  }, 60000);
  afterAll(async () => { await mongoose.disconnect(); await replica?.stop(); });
  beforeEach(async () => {
    vi.resetAllMocks();
    await Promise.all([EmergencyDisbursementMongoModel.deleteMany({}), NotificationModel.deleteMany({}), UserNotificationPreferenceModel.deleteMany({})]);
    await EmergencyDisbursementMongoModel.collection.insertOne({ emergencyRequestId: 'cerf-1', projectId: '123', amount: 1000,
      status: 'PAID', createdBy: 'org-1', paidAt: new Date((deadline - 14 * 86400) * 1000), postAuditDeadline: new Date(deadline * 1000) });
    mocks.execution.mockResolvedValue({ emergencyRequestId: 'cerf-1', chainId: 80002, vaultAddress: vault, onChainRequestId: '7',
      vendorRef: 'vendor-ref', payoutStatus: 'SUCCESS', finalizedTransactionHash: '0xfinalized', evidenceLockId: '0' });
    mocks.request.mockResolvedValue({ exists: true, executed: true, projectId: 123n, amount: 1000n, vendorRef: 'vendor-ref' });
    mocks.lock.mockResolvedValue({ amount: 1000n, deadline: BigInt(deadline), cleared: false });
    mocks.block.mockResolvedValue({ timestamp: deadline + 1 });
    mocks.seats.mockResolvedValue([addresses.slice(0, 5), [1n, 2n, 2n, 2n, 2n]]);
    mocks.context.mockResolvedValue({ chainId: 80002, vaultAddress: vault, confirmations: 3,
      provider: { getBlockNumber: async () => 102, getBlock: mocks.block }, vault: { getRequest: mocks.request },
      executor: { getEvidenceLock: mocks.lock, getAddress: async () => executor }, governance: { getSeats: mocks.seats } });
    mocks.users.mockResolvedValue(recipients); mocks.notify.mockResolvedValue({ notificationId: 'saved' });
  });

  it('mở một vụ tại block đã xác nhận và lưu đúng năm thông báo; retry không phát lại', async () => {
    await reconcileEmergencyPostAudit(await currentRecord());
    const opened = await currentRecord();
    expect(opened.postAuditEscalation).toMatchObject({ observedBlock: 100, chainId: 80002, executorAddress: executor, lockId: '0' });
    expect(mocks.request).toHaveBeenCalledWith('7', { blockTag: 100 });
    expect(mocks.lock).toHaveBeenCalledWith('123', '0', { blockTag: 100 });
    expect(mocks.notify.mock.calls.map(([payload]) => payload.userId)).toEqual(recipients.map(user => user.id));
    expect(mocks.notify.mock.calls[0][0]).toMatchObject({ directInsert: true, channels: ['IN_APP'], metadata: { emergencyRequestId: 'cerf-1', kind: 'CERF_POST_AUDIT_OVERDUE' } });
    await reconcileEmergencyPostAudit(opened);
    expect(mocks.notify).toHaveBeenCalledTimes(5);
    expect((await currentRecord()).postAuditEscalation?.openedAt).toEqual(opened.postAuditEscalation?.openedAt);
    expect((await currentRecord()).status).toBe('PAID');
  });

  it('notification thật xuất hiện trong danh sách của từng ghế và không trùng khi hai worker chạy', async () => {
    const notifications = await vi.importActual<typeof import('../../services/notificationService')>('../../services/notificationService');
    mocks.notify.mockImplementation(notifications.createUserNotification);
    const record = await currentRecord();
    await Promise.all([reconcileEmergencyPostAudit(record), reconcileEmergencyPostAudit(record)]);
    expect(await NotificationModel.countDocuments()).toBe(5);
    for (const user of recipients) {
      const result = await notifications.getUserNotifications(user.id);
      expect(result.unreadCount).toBe(1);
      expect(result.notifications).toHaveLength(1);
      expect(result.notifications[0]).toMatchObject({ notificationType: 'CERF_POST_AUDIT_OVERDUE', channels: ['IN_APP'], metadata: { emergencyRequestId: 'cerf-1' } });
    }
    expect((await notifications.getUserNotifications('outside-user')).notifications).toHaveLength(0);
  }, 30000);

  it.each([-1, 0])('chưa quá hạn theo block thì không mở vụ dù đồng hồ server đã qua: %s', async offset => {
    mocks.block.mockResolvedValue({ timestamp: deadline + offset });
    await reconcileEmergencyPostAudit(await currentRecord());
    expect((await currentRecord()).postAuditEscalation).toBeFalsy();
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  it('nộp ảnh muộn vẫn giữ vụ; chỉ trạng thái cleared thật mới đóng và không đổi khoản chi', async () => {
    await reconcileEmergencyPostAudit(await currentRecord());
    await EmergencyDisbursementMongoModel.updateOne({ emergencyRequestId: 'cerf-1' }, { $set: { status: 'POST_AUDIT_SUBMITTED' } });
    await reconcileEmergencyPostAudit(await currentRecord());
    expect((await currentRecord()).postAuditClearedAt).toBeFalsy();
    mocks.lock.mockResolvedValue({ amount: 1000n, deadline: BigInt(deadline), cleared: true });
    await reconcileEmergencyPostAudit(await currentRecord());
    expect(await currentRecord()).toMatchObject({ status: 'POST_AUDIT_SUBMITTED', amount: 1000, postAuditClearedAt: new Date((deadline + 1) * 1000) });
    expect(await findEmergencyPostAuditsForEscalation(new Date())).toHaveLength(0);
  });

  it.each([{ amount: 999n }, { deadline: BigInt(deadline + 1) }])('khóa sai tuple không tạo vụ hoặc thông báo: %o', async change => {
    mocks.lock.mockResolvedValue({ amount: 1000n, deadline: BigInt(deadline), cleared: false, ...change });
    await expect(reconcileEmergencyPostAudit(await currentRecord())).rejects.toMatchObject({ errorCode: 'CHAIN_BINDING_MISMATCH' });
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  it('request sai deployment hoặc chưa executed không được mở vụ', async () => {
    mocks.execution.mockResolvedValueOnce({ ...await mocks.execution(), chainId: 1 });
    await expect(reconcileEmergencyPostAudit(await currentRecord())).rejects.toMatchObject({ errorCode: 'CHAIN_BINDING_MISMATCH' });
    mocks.request.mockResolvedValue({ ...await mocks.request(), executed: false });
    await expect(reconcileEmergencyPostAudit(await currentRecord())).rejects.toMatchObject({ errorCode: 'CHAIN_BINDING_MISMATCH' });
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  it('chưa finalize hoặc chưa có lock ID thì giữ hồ sơ chờ đối soát', async () => {
    mocks.execution.mockResolvedValue({ finalizedTransactionHash: null });
    await reconcileEmergencyPostAudit(await currentRecord());
    expect(mocks.context).not.toHaveBeenCalled();
    expect((await currentRecord()).postAuditCheckedAt).toBeInstanceOf(Date);
  });

  it('lỗi lưu notification được retry cùng khóa nghiệp vụ, không báo hoàn tất giả', async () => {
    mocks.notify.mockRejectedValueOnce(new Error('database unavailable'));
    await expect(reconcileEmergencyPostAudit(await currentRecord())).rejects.toThrow('database unavailable');
    const beforeRetry = await currentRecord();
    expect(beforeRetry.postAuditEscalation).toBeTruthy(); expect(beforeRetry.postAuditNotifiedKey).toBeFalsy();
    const keys = mocks.notify.mock.calls.map(([payload]) => payload.deduplicationKey);
    await reconcileEmergencyPostAudit(beforeRetry);
    expect(mocks.notify.mock.calls.slice(5).map(([payload]) => payload.deduplicationKey)).toEqual(keys);
    expect((await currentRecord()).postAuditNotifiedKey).toMatch(/^0x[\da-f]{64}$/);
  });

  it.each(['sybil', 'duplicate', 'inactive', 'missing'])('không đánh đã báo khi roster tài khoản chưa hợp lệ: %s', async problem => {
    const users = recipients.map(user => ({ ...user }));
    if (problem === 'sybil') users[2].isSybil = true;
    if (problem === 'inactive') users[2].accountStatus = 'SUSPENDED';
    if (problem === 'missing') users.pop();
    if (problem === 'duplicate') users.push({ ...users[2], id: 'other' });
    mocks.users.mockResolvedValue(users);
    await expect(reconcileEmergencyPostAudit(await currentRecord())).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(mocks.notify).not.toHaveBeenCalled(); expect((await currentRecord()).postAuditNotifiedKey).toBeFalsy();
  });

  it('thay ghế chuyển vụ tới người mới; khóa dedup của người cũ không đổi', async () => {
    await reconcileEmergencyPostAudit(await currentRecord());
    mocks.seats.mockResolvedValue([[...addresses.slice(0, 4), addresses[5]], [1n, 2n, 2n, 2n, 2n]]);
    mocks.users.mockResolvedValue([...recipients.slice(0, 4), { ...recipients[4], id: 'replacement', governanceWalletAddress: addresses[5] }]);
    await reconcileEmergencyPostAudit(await currentRecord());
    expect(mocks.notify.mock.calls.slice(5).map(([payload]) => payload.userId)).toEqual(['seat-0', 'seat-1', 'seat-2', 'seat-3', 'replacement']);
    expect(mocks.notify.mock.calls[5][0].deduplicationKey).toBe(mocks.notify.mock.calls[0][0].deduplicationKey);
  });

  it('hai lượt mở cạnh tranh giữ nguyên vụ đầu tiên; bản đọc cũ không mở lại sau cleared', async () => {
    const escalation = { openedAt: new Date(), observedBlock: 100, chainId: 80002, executorAddress: executor, lockId: '0' };
    await Promise.all([openEmergencyPostAuditEscalation('cerf-1', escalation), openEmergencyPostAuditEscalation('cerf-1', { ...escalation, observedBlock: 101 })]);
    const first = (await currentRecord()).postAuditEscalation;
    await markEmergencyPostAuditCleared('cerf-1', new Date());
    await openEmergencyPostAuditEscalation('cerf-1', { ...escalation, observedBlock: 102 });
    expect((await currentRecord()).postAuditEscalation).toEqual(first);
  });

  it('quét giới hạn 25, luân phiên hồ sơ lỗi và loại hồ sơ chưa đến hạn', async () => {
    await EmergencyDisbursementMongoModel.collection.insertMany(Array.from({ length: 27 }, (_, index) => ({ emergencyRequestId: `more-${String(index).padStart(2, '0')}`, vndmsAttestationId: `attestation-${index}`, projectId: '123', status: 'PAID', postAuditDeadline: new Date(deadline * 1000) })));
    await EmergencyDisbursementMongoModel.collection.insertMany([
      { emergencyRequestId: 'future', vndmsAttestationId: 'future', status: 'PAID', postAuditDeadline: new Date(Date.now() + 86400000) },
      { emergencyRequestId: 'unpaid', vndmsAttestationId: 'unpaid', status: 'APPROVED', postAuditDeadline: new Date(0) }
    ]);
    const batch = await findEmergencyPostAuditsForEscalation(new Date());
    expect(batch).toHaveLength(25);
    await Promise.all(batch.map(record => touchEmergencyPostAuditCheck(record.emergencyRequestId)));
    const next = await findEmergencyPostAuditsForEscalation(new Date());
    expect(next.slice(0, 3).every(record => !batch.some(prior => prior.emergencyRequestId === record.emergencyRequestId))).toBe(true);
    expect(next.some(record => ['future', 'unpaid'].includes(record.emergencyRequestId))).toBe(false);
    mocks.execution.mockRejectedValue(new Error('unavailable'));
    await expect(reconcileEmergencyPostAudits()).resolves.toBeUndefined();
    expect(mocks.execution).toHaveBeenCalledTimes(25);
  });
});
