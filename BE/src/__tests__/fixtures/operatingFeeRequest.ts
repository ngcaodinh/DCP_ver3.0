import { id } from 'ethers';
import { DisbursementMongoModel, type DisbursementRecord } from '../../models/disbursementModel';

export const FEE_TEST_TREASURY_ACCOUNT = 'fee-test-treasury';
export const FEE_TEST_ACCOUNT_HASH = id(FEE_TEST_TREASURY_ACCOUNT);

/** Lưu hồ sơ giải ngân thường hợp lệ thay vì chấp nhận evidence trỏ tới ID không tồn tại. */
export async function seedOperatingFeeRequest(overrides: Partial<DisbursementRecord> = {}): Promise<void> {
  await DisbursementMongoModel.create({
    requestId: 'request-1', organizationId: 'org-1', amount: 1_000_000, projectId: 'project-1', onChainProjectId: 1,
    onChainRequestId: 1, chainId: 80002, executorAddress: '0x1111111111111111111111111111111111111111',
    requestMode: 'NORMAL', requiredApprovals: 3, raisedRatioBpsAtCreation: 5000,
    beneficiaryWalletAddress: '0x2222222222222222222222222222222222222222',
    beneficiaryBankAccount: { bankName: 'MB', bankAccountNumber: 'test-vendor-account', accountHolderName: 'TEST VENDOR' },
    usagePurpose: 'Test binding phí', evidenceCid: 'test-cid', status: 'EXECUTING', approvals: [],
    transferIdempotencyKey: 'test-intent', payosTransferAttemptCount: 1,
    createdAt: new Date('2026-10-05T00:00:00Z'), updatedAt: new Date('2026-10-05T00:00:00Z'), ...overrides
  });
}

/** Mô phỏng GET provider; parser nghiệp vụ vẫn chạy thật để phân biệt payout ID với transaction ID. */
export function operatingFeePayoutSnapshot(referenceId = 'request-1', transactionId = 'provider-transfer-1', transactionOverrides: Record<string, unknown> = {}) {
  return {
    found: true, transferId: 'payout-envelope-id', providerTransactionId: transactionId, transferStatus: 'SUCCESS' as const, errorMessage: null,
    rawPayload: { code: '00', data: { payouts: [{
      id: 'payout-envelope-id', referenceId,
      transactions: [{ id: transactionId, referenceId, state: 'SUCCEEDED', amount: 1_000_000, toBin: '970422', toAccountNumber: 'test-vendor-account', ...transactionOverrides }]
    }], pagination: { hasMore: false, total: 1 } } }
  };
}
