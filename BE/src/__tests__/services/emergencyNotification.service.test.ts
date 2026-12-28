import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EmergencyExecutionRecord } from '../../models/emergencyExecutionModel';
const mocks = vi.hoisted(() => ({ users: vi.fn(), record: vi.fn(), update: vi.fn(), context: vi.fn(), request: vi.fn(), binding: vi.fn(), notify: vi.fn(), existing: vi.fn(), unpaused: vi.fn(), epoch: vi.fn(), seats: vi.fn(), hasRole: vi.fn() }));
vi.mock('../../models/authModel', () => ({ findUsersByRole: mocks.users }));
vi.mock('../../models/emergencyDisbursementModel', () => ({ findEmergencyDisbursementById: mocks.record }));
vi.mock('../../models/emergencyExecutionModel', () => ({ updateEmergencyExecution: mocks.update }));
vi.mock('../../services/emergencyChain.service', () => ({ getEmergencyChainContext: mocks.context, readEmergencyChainRequest: mocks.request, ensureEmergencyChainUnpaused: mocks.unpaused }));
vi.mock('../../services/emergencyWorkflow.service', () => ({ assertEmergencyChainBinding: mocks.binding }));
vi.mock('../../services/notificationService', () => ({ createUserNotification: mocks.notify, findNotificationById: mocks.existing }));
import { notifyEmergencySigners } from '../../services/emergencyNotification.service';

const chair = '0x1111111111111111111111111111111111111111';
const member = '0x2222222222222222222222222222222222222222';
const regulatory = '0x3333333333333333333333333333333333333333';
const execution = { emergencyRequestId: 'request-1', onChainRequestId: '1', notifiedDrawKey: null } as EmergencyExecutionRecord;
const users = [{ id: 'chair', role: 'executive_chair', governanceWalletAddress: chair }, { id: 'member', role: 'executive_member', governanceWalletAddress: member }, { id: 'reg', role: 'regulatory', governanceWalletAddress: regulatory }].map(user => ({ ...user, accountStatus: 'ACTIVE', isSybil: false }));

describe('CERF signature notifications', () => {
  beforeEach(() => {
    vi.resetAllMocks(); vi.stubEnv('FRONTEND_URL', 'https://dcp.example');
    mocks.record.mockResolvedValue({ emergencyRequestId: 'request-1', timeCriticalAt: new Date(Date.now() + 3600000) });
    mocks.request.mockResolvedValue({ approved: false, executed: false, expired: false, drawnMember: member, memberResponseDeadline: BigInt(Math.floor(Date.now() / 1000) + 1800), committeeEpoch: 1n, drawBlock: 100n });
    mocks.context.mockResolvedValue({ governance: { getSeats: mocks.seats, committeeEpoch: mocks.epoch }, vault: { hasRole: mocks.hasRole } });
    mocks.seats.mockResolvedValue([[chair, member], [1n, 2n]]); mocks.epoch.mockResolvedValue(1n);
    mocks.hasRole.mockResolvedValue(true); mocks.users.mockResolvedValue(users);
    mocks.notify.mockResolvedValue({ channels: ['IN_APP', 'EMAIL'], deliveryStatus: { IN_APP: 'SENT', EMAIL: 'SENT' } });
    mocks.existing.mockResolvedValue({ channels: ['IN_APP', 'EMAIL'], deliveryStatus: { IN_APP: 'SENT', EMAIL: 'SENT' } });
  });
  afterEach(() => vi.unstubAllEnvs());

  it('chỉ gửi đúng ba danh tính, link không chứa token và chỉ ghi khóa sau khi đã gửi', async () => {
    mocks.users.mockResolvedValue([...users, { ...users[1], id: 'other-member', governanceWalletAddress: regulatory }]);
    await notifyEmergencySigners(execution);
    expect(mocks.notify.mock.calls.map(([payload]) => payload.userId)).toEqual(['chair', 'member', 'reg']);
    for (const [payload] of mocks.notify.mock.calls) {
      expect(payload.metadata.actionUrl).toBe('https://dcp.example/emergency-disbursement?requestId=request-1');
      expect(Date.parse(payload.metadata.expiresAt)).toBeGreaterThan(Date.now());
      expect(payload).toMatchObject({ priority: 'CRITICAL', notificationType: 'CERF_SIGNATURE_REQUIRED' });
    }
    expect(mocks.update).toHaveBeenLastCalledWith('request-1', { notifiedDrawKey: expect.stringMatching(/^0x[\da-f]{64}$/) });
  });

  it('không ghi đã thông báo khi mới enqueue hoặc Redis lỗi; retry giữ nguyên khóa nghiệp vụ', async () => {
    mocks.notify.mockResolvedValue({ channels: ['IN_APP', 'EMAIL'], deliveryStatus: { IN_APP: 'SENT', EMAIL: 'PENDING' } });
    await notifyEmergencySigners(execution);
    expect(mocks.update).toHaveBeenCalledTimes(1);
    const keys = mocks.notify.mock.calls.map(([payload]) => payload.deduplicationKey);
    mocks.notify.mockRejectedValueOnce(new Error('queue down'));
    await expect(notifyEmergencySigners(execution)).rejects.toThrow('queue down');
    expect(mocks.notify.mock.calls.slice(3).map(([payload]) => payload.deduplicationKey)).toEqual(keys);
    expect(mocks.update.mock.calls.every(([, payload]) => !payload.notifiedDrawKey)).toBe(true);
  });

  it.each(['chair', 'member', 'reg'])('không mời tài khoản Sybil ký: %s', async userId => {
    mocks.users.mockResolvedValue(users.map(user => ({ ...user, isSybil: user.id === userId })));
    await expect(notifyEmergencySigners(execution)).rejects.toThrow();
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  it('không gửi khi epoch đổi hoặc cửa sổ cứu sinh đã đóng', async () => {
    mocks.epoch.mockResolvedValue(2n);
    await notifyEmergencySigners(execution);
    expect(mocks.notify).not.toHaveBeenCalled();
    mocks.epoch.mockResolvedValue(1n); mocks.record.mockResolvedValue({ timeCriticalAt: new Date(0) });
    await notifyEmergencySigners(execution);
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  it('không chọn nhầm tài khoản khi nhiều danh tính ánh xạ cùng ví ghế', async () => {
    mocks.users.mockResolvedValue([...users, { ...users[0], id: 'duplicate' }]);
    await expect(notifyEmergencySigners(execution)).rejects.toThrow('duy nhất');
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  it('không gửi lại một lượt bốc đã hoàn tất thông báo', async () => {
    await notifyEmergencySigners(execution);
    const notifiedDrawKey = mocks.update.mock.calls.at(-1)![1].notifiedDrawKey;
    mocks.notify.mockClear();
    await notifyEmergencySigners({ ...execution, notifiedDrawKey });
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  it.each([{ approved: true }, { executed: true }, { expired: true }, { drawnMember: '0x0000000000000000000000000000000000000000' }, { memberResponseDeadline: 0n }])('không gửi khi request chưa bốc hoặc đã đóng cửa sổ ký: %o', async change => {
    mocks.request.mockResolvedValue({ ...await mocks.request(), ...change });
    await notifyEmergencySigners(execution);
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  it.each([null, { channels: ['IN_APP', 'EMAIL'], deliveryStatus: { IN_APP: 'SENT', EMAIL: 'PENDING' } }])('phục hồi khóa enqueue cũ khi delivery chưa hoàn tất: %o', async stored => {
    await notifyEmergencySigners(execution);
    const notifiedDrawKey = mocks.update.mock.calls.at(-1)![1].notifiedDrawKey;
    const keys = mocks.notify.mock.calls.map(([payload]) => payload.deduplicationKey);
    mocks.notify.mockClear();
    mocks.existing.mockResolvedValueOnce(stored);
    await notifyEmergencySigners({ ...execution, notifiedDrawKey });
    expect(mocks.notify.mock.calls.map(([payload]) => payload.deduplicationKey)).toEqual(keys);
    expect(mocks.existing.mock.calls.map(([key]) => key)).toEqual(keys);
  });

  it('lỗi kiểm trạng thái chain không được gửi lời mời ký', async () => {
    mocks.unpaused.mockRejectedValue(new Error('paused'));
    await expect(notifyEmergencySigners(execution)).rejects.toThrow('paused');
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  it('Regulatory phải có role Vault và link email không được mang userinfo', async () => {
    mocks.hasRole.mockResolvedValue(false);
    await expect(notifyEmergencySigners(execution)).rejects.toThrow('ba ví');
    mocks.hasRole.mockResolvedValue(true); vi.stubEnv('FRONTEND_URL', 'https://username:password@dcp.example');
    await expect(notifyEmergencySigners(execution)).rejects.toThrow('FRONTEND_URL');
    expect(mocks.notify).not.toHaveBeenCalled();
  });
});
