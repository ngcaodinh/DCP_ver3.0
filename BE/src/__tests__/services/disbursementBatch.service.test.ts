import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ summary: vi.fn(), verification: vi.fn(), snapshot: vi.fn(), network: vi.fn(), destroy: vi.fn() }));
vi.mock('../../models/disbursementModel', () => ({ getCompletedDisbursementSummaryByProjectId: mocks.summary }));
vi.mock('../../models/disbursementFieldVerificationModel', () => ({ findDisbursementFieldVerification: mocks.verification, claimDisbursementFieldVerification: vi.fn() }));
vi.mock('ethers', async importOriginal => ({
  ...await importOriginal<typeof import('ethers')>(),
  JsonRpcProvider: class { getNetwork = mocks.network; destroy = mocks.destroy; },
  Contract: class { getProjectSnapshot = mocks.snapshot; }
}));
import { ensureDisbursementBatchEligible } from '../../services/disbursementBatch.service';

describe('disbursement batch gate', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('BLOCKCHAIN_RPC_URL', 'https://rpc.test.invalid');
    vi.stubEnv('BLOCKCHAIN_CHAIN_ID', '80002');
    vi.stubEnv('DONATION_RANKING_CONTRACT_ADDRESS', '0x1111111111111111111111111111111111111111');
    mocks.summary.mockResolvedValue({ completedCount: 0, totalCompletedAmount: 0 });
    mocks.network.mockResolvedValue({ chainId: 80002n });
    mocks.snapshot.mockResolvedValue({ exists: true, totalDonationAmount: 1_000_000n });
  });

  it('allows the exact 25% raw-raised boundary, without applying the retention ratio twice', async () => {
    await expect(ensureDisbursementBatchEligible('123', 250_000)).resolves.toEqual({ batchIndex: 1, fieldVerificationId: null });
    await expect(ensureDisbursementBatchEligible('123', 250_001)).rejects.toMatchObject({ errorCode: 'FIRST_BATCH_CAP_EXCEEDED' });
    expect(mocks.verification).not.toHaveBeenCalled();
  });

  it('fails closed for zero raised, wrong chain, absent project and unsafe amounts', async () => {
    mocks.snapshot.mockResolvedValue({ exists: true, totalDonationAmount: 0n });
    await expect(ensureDisbursementBatchEligible('123', 1)).rejects.toMatchObject({ errorCode: 'FIRST_BATCH_CAP_EXCEEDED' });
    mocks.network.mockResolvedValue({ chainId: 1n });
    await expect(ensureDisbursementBatchEligible('123', 1)).rejects.toMatchObject({ errorCode: 'CHAIN_MISMATCH' });
    mocks.network.mockResolvedValue({ chainId: 80002n });
    mocks.snapshot.mockResolvedValue({ exists: false });
    await expect(ensureDisbursementBatchEligible('123', 1)).rejects.toMatchObject({ errorCode: 'PROJECT_NOT_ON_CHAIN' });
    await expect(ensureDisbursementBatchEligible('123', Number.MAX_SAFE_INTEGER + 1)).rejects.toMatchObject({ errorCode: 'VALIDATION_ERROR' });
    expect(mocks.destroy).toHaveBeenCalledTimes(3);
  });

  it('requires an unused verification for the exact next completed batch', async () => {
    mocks.summary.mockResolvedValue({ completedCount: 2, totalCompletedAmount: 500_000 });
    mocks.verification.mockResolvedValue(null);
    await expect(ensureDisbursementBatchEligible('123', 1)).rejects.toMatchObject({ errorCode: 'FIELD_VERIFICATION_REQUIRED' });
    mocks.verification.mockResolvedValue({ verificationId: 'v3', consumedByDisbursementRequestId: 'DS-1' });
    await expect(ensureDisbursementBatchEligible('123', 1)).rejects.toMatchObject({ errorCode: 'FIELD_VERIFICATION_REQUIRED' });
    mocks.verification.mockResolvedValue({ verificationId: 'v3', consumedByDisbursementRequestId: null });
    await expect(ensureDisbursementBatchEligible('123', 1)).resolves.toEqual({ batchIndex: 3, fieldVerificationId: 'v3' });
    expect(mocks.verification).toHaveBeenLastCalledWith('123', 3);
    expect(mocks.snapshot).not.toHaveBeenCalled();
  });
});
