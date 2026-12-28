import { randomUUID } from 'node:crypto';
import { claimTechnicalSignerExecutionLock, releaseTechnicalSignerExecutionLock, renewTechnicalSignerExecutionLock } from '../models/technicalSignerExecutionLockModel';
import { ApplicationError } from '../utils/applicationError';

const FINALIZER_LEASE_MS = 120_000;

/** Khóa chung theo chain/ví để finalizer thường và CERF không tranh nonce; luôn kiểm lease trước gửi. */
export async function withFinalizerExecutionLock<T>(chainId: number, signerAddress: string, operation: (assertLease: () => Promise<void>) => Promise<T>): Promise<T> {
  const lockName = `disbursement-finalizer:${chainId}:${signerAddress.toLowerCase()}`;
  const leaseId = randomUUID();
  const lease = await claimTechnicalSignerExecutionLock(leaseId, new Date(Date.now() + FINALIZER_LEASE_MS), lockName);
  if (!lease) throw new ApplicationError('Ví chốt đang xử lý khoản khác; sẽ thử lại.', 409, 'CONFLICT');
  /** Holder đã mất quyền không được gửi giao dịch sau RPC chậm hoặc instance mới nhận lease. */
  const assertLease = async (): Promise<void> => {
    if (!await renewTechnicalSignerExecutionLock(leaseId, lease.fencingToken, new Date(Date.now() + FINALIZER_LEASE_MS), lockName)) {
      throw new ApplicationError('Mất khóa finalizer; giữ nghĩa vụ để đối soát lại.', 409, 'CONFLICT');
    }
  };
  try { return await operation(assertLease); }
  finally { await releaseTechnicalSignerExecutionLock(leaseId, lease.fencingToken, lockName); }
}
