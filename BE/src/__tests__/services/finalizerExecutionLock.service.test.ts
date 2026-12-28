import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ claim: vi.fn(), renew: vi.fn(), release: vi.fn() }));
vi.mock('../../models/technicalSignerExecutionLockModel', () => ({ claimTechnicalSignerExecutionLock: mocks.claim, renewTechnicalSignerExecutionLock: mocks.renew, releaseTechnicalSignerExecutionLock: mocks.release }));
import { withFinalizerExecutionLock } from '../../services/finalizerExecutionLock.service';

describe('khóa ví dùng chung cho finalizer thường và CERF', () => {
  beforeEach(() => { vi.resetAllMocks(); mocks.claim.mockResolvedValue({ fencingToken: 7 }); mocks.renew.mockResolvedValue(true); });
  it('cùng chain/ví dùng một namespace, renew và release cùng fencing token', async () => {
    const send = vi.fn(async () => 'hash');
    expect(await withFinalizerExecutionLock(80002, '0xABC', async assertLease => { await assertLease(); return send(); })).toBe('hash');
    const [leaseId, , lockName] = mocks.claim.mock.calls[0];
    expect(lockName).toBe('disbursement-finalizer:80002:0xabc');
    expect(mocks.renew).toHaveBeenCalledWith(leaseId, 7, expect.any(Date), lockName);
    expect(mocks.release).toHaveBeenCalledWith(leaseId, 7, lockName);
    expect(mocks.renew.mock.invocationCallOrder[0]).toBeLessThan(send.mock.invocationCallOrder[0]);
  });
  it.each(['busy', 'expired', 'send-error'])('không gửi ngoài lease và dọn đúng quyền khi %s', async scenario => {
    if (scenario === 'busy') mocks.claim.mockResolvedValue(null);
    if (scenario === 'expired') mocks.renew.mockResolvedValue(false);
    const send = vi.fn(async () => { throw new Error('RPC'); });
    await expect(withFinalizerExecutionLock(80002, '0xABC', async assertLease => { await assertLease(); return send(); })).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(scenario === 'send-error' ? 1 : 0);
    expect(mocks.release).toHaveBeenCalledTimes(scenario === 'busy' ? 0 : 1);
  });
});
