import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { DisbursementRecord } from '../../models/disbursementModel';
import type { AuthUser } from '../../models/authModel';

const mockFinalizeDisbursement = vi.hoisted(() => vi.fn());
const mockRecordBlockchainTransaction = vi.hoisted(() => vi.fn());
const mockFindDisbursementByRequestId = vi.hoisted(() => vi.fn());
const mockUpdateDisbursementByRequestIdWithCondition = vi.hoisted(() => vi.fn());
const mockRemovePendingJobsByRequestId = vi.hoisted(() => vi.fn());
const mockOpenManualReviewQueueForDisbursement = vi.hoisted(() => vi.fn());
const mockWebhookEventsEmit = vi.hoisted(() => vi.fn());
const mockEventLoggerLogEvent = vi.hoisted(() => vi.fn());
const mockPayosLookup = vi.hoisted(() => vi.fn());
const mockReadExecutorRequest = vi.hoisted(() => vi.fn());
const mockFindExecutorFinalization = vi.hoisted(() => vi.fn());
const mockReconciliationPage = vi.hoisted(() => vi.fn());
const mockFinalizeReceipt = vi.hoisted(() => vi.fn());
const mockFinalizeBlock = vi.hoisted(() => vi.fn());
vi.mock('../../models/technicalSignerExecutionLockModel', () => ({
  claimTechnicalSignerExecutionLock: vi.fn(async () => ({ fencingToken: 1 })),
  renewTechnicalSignerExecutionLock: vi.fn(async () => true), releaseTechnicalSignerExecutionLock: vi.fn()
}));
vi.mock('../../services/disbursementExecutorChain.service', async original => ({
  ...await original<typeof import('../../services/disbursementExecutorChain.service')>(),
  readVerifiedExecutorRequest: mockReadExecutorRequest,
  findConfirmedExecutorFinalization: mockFindExecutorFinalization,
  getExecutorOperator: vi.fn(async () => ({ chainId: 80002, address: '0x1111111111111111111111111111111111111111', confirmations: 2, signerAddress: '0x2222222222222222222222222222222222222222',
    provider: { getTransactionReceipt: mockFinalizeReceipt, getBlock: mockFinalizeBlock },
    writable: { finalizeDisbursement: mockFinalizeDisbursement } }))
}));

vi.mock('ethers', async importOriginal => ({
  ...await importOriginal<typeof import('ethers')>(),
  ethers: {
    ...(await importOriginal<typeof import('ethers')>()).ethers,
    JsonRpcProvider: vi.fn(),
    Wallet: vi.fn(),
    Contract: vi.fn(() => ({
      finalizeDisbursement: mockFinalizeDisbursement
    })),
    Interface: vi.fn(() => ({ parseLog: vi.fn(() => null) }))
  }
}));

vi.mock('../../config/logger', () => ({
  getLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn()
  })
}));

vi.mock('../../utils/blockchainMetrics', () => ({
  recordBlockchainTransaction: mockRecordBlockchainTransaction
}));

vi.mock('../../events/webhookEvents', () => ({
  webhookEvents: {
    emit: mockWebhookEventsEmit
  }
}));

vi.mock('../../services/event-logger.service', () => ({
  logEvent: mockEventLoggerLogEvent
}));

vi.mock('../../models/disbursementModel', () => ({
  createDisbursementRecord: vi.fn(),
  findDisbursementByPayosTransferId: vi.fn(() => null),
  findDisbursementByRequestId: mockFindDisbursementByRequestId,
  findDisbursementsByOrganizationId: vi.fn(),
  findDisbursementsByProjectId: vi.fn(),
  findDisbursementsByStatus: vi.fn(),
  findDisbursementsForTransferReconciliation: mockReconciliationPage,
  findLatestDisbursements: vi.fn(),
  findPendingDisbursementByBeneficiary: vi.fn(),
  updateDisbursementByRequestId: vi.fn(),
  updateDisbursementByRequestIdWithCondition: mockUpdateDisbursementByRequestIdWithCondition
}));

vi.mock('../../models/authModel', () => ({
  findUserById: vi.fn(),
  updateUser: vi.fn()
}));

vi.mock('../../repositories/projectRepository', () => ({
  findProjectById: vi.fn()
}));

vi.mock('../../services/notificationService', () => ({
  createUserNotification: vi.fn()
}));

vi.mock('../../services/payosService', async importOriginal => ({
  ...await importOriginal<typeof import('../../services/payosService')>(),
  getPayosTransferStatusByReferenceId: mockPayosLookup,
  verifyPayosTransferWebhookChecksum: vi.fn(() => true)
}));

vi.mock('../../queues/disbursementTransferQueue', () => ({
  removePendingJobsByRequestId: mockRemovePendingJobsByRequestId
}));

vi.mock('../../workers/payosTransferWorker', () => ({
  triggerPayosTransferForApprovedDisbursement: vi.fn()
}));

vi.mock('../../services/manualReviewService', () => ({
  openManualReviewQueueForDisbursement: mockOpenManualReviewQueueForDisbursement
}));

vi.mock('../../services/zeroDevService', () => ({
  createKernelClientFromEncryptedOwnerKey: vi.fn()
}));

import { processDisbursementTransferWebhook, rejectDisbursementRequest, signDisbursementRequest, synchronizeDisbursementTransferStatusByReferenceId, sweepExecutingDisbursementsOnce } from '../../services/disbursementService';
import { findUserById } from '../../models/authModel';
import { createKernelClientFromEncryptedOwnerKey } from '../../services/zeroDevService';
import { recordBlockchainTransaction } from '../../utils/blockchainMetrics';
import { triggerPayosTransferForApprovedDisbursement } from '../../workers/payosTransferWorker';

describe('API ký legacy không nhận hồ sơ Executor khi thiếu cấu hình', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('DISBURSEMENT_EXECUTOR_ADDRESS', '');
    vi.mocked(findUserById).mockResolvedValue({ id: 'operator-1', role: 'admin', smartAccountOwnerEncryptedPrivateKey: 'encrypted-test-owner' } as AuthUser);
    vi.mocked(createKernelClientFromEncryptedOwnerKey).mockRejectedValue(new Error('Ví legacy không khả dụng trong fixture.'));
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each(['sign', 'reject'])('%s chặn theo record trước khi chạm ví, kể cả config trống và các vai legacy', async action => {
    for (const configuredAddress of ['', '   ']) {
      vi.stubEnv('DISBURSEMENT_EXECUTOR_ADDRESS', configuredAddress);
      for (const role of ['admin', 'organizations', 'regulatory']) {
        vi.mocked(findUserById).mockResolvedValue({ id: 'operator-1', role, smartAccountOwnerEncryptedPrivateKey: 'encrypted-test-owner' } as AuthUser);
        mockFindDisbursementByRequestId.mockResolvedValue(makeDisbursement({ status: 'PENDING', executorAddress: '0x1111111111111111111111111111111111111111', chainId: 80002 }));
        const operation = action === 'sign' ? signDisbursementRequest('operator-1', 'DS-RACE-001') : rejectDisbursementRequest('operator-1', 'DS-RACE-001', 'Lý do từ chối hợp lệ.');
        await expect(operation).rejects.toMatchObject({ statusCode: 409, errorCode: 'INVALID_STATUS_TRANSITION' });
      }
    }
    expect(createKernelClientFromEncryptedOwnerKey).not.toHaveBeenCalled();
    expect(mockUpdateDisbursementByRequestIdWithCondition).not.toHaveBeenCalled();
    expect(triggerPayosTransferForApprovedDisbursement).not.toHaveBeenCalled();
  });

  it.each(['sign', 'reject'])('%s vẫn chặn sớm khi đã cấu hình Executor', async action => {
    vi.stubEnv('DISBURSEMENT_EXECUTOR_ADDRESS', '0x1111111111111111111111111111111111111111');
    const operation = action === 'sign' ? signDisbursementRequest('operator-1', 'DS-RACE-001') : rejectDisbursementRequest('operator-1', 'DS-RACE-001', 'Lý do từ chối hợp lệ.');
    await expect(operation).rejects.toMatchObject({ errorCode: 'INVALID_STATUS_TRANSITION' });
    expect(findUserById).not.toHaveBeenCalled();
    expect(createKernelClientFromEncryptedOwnerKey).not.toHaveBeenCalled();
  });

  it.each(['sign', 'reject'])('%s không khởi tạo ví cho hồ sơ không tồn tại', async action => {
    mockFindDisbursementByRequestId.mockResolvedValue(null);
    const operation = action === 'sign' ? signDisbursementRequest('operator-1', 'missing') : rejectDisbursementRequest('operator-1', 'missing', 'Lý do từ chối hợp lệ.');
    await expect(operation).rejects.toMatchObject({ statusCode: 404, errorCode: 'NOT_FOUND' });
    expect(createKernelClientFromEncryptedOwnerKey).not.toHaveBeenCalled();
  });

  it.each(['sign', 'reject'])('%s giữ đường ví cho hồ sơ legacy thực sự khi tắt Executor', async action => {
    mockFindDisbursementByRequestId.mockResolvedValue(makeDisbursement({ status: 'PENDING', executorAddress: null }));
    const operation = action === 'sign' ? signDisbursementRequest('operator-1', 'DS-RACE-001') : rejectDisbursementRequest('operator-1', 'DS-RACE-001', 'Lý do từ chối hợp lệ.');
    await expect(operation).rejects.toMatchObject({ errorCode: 'INTERNAL_ERROR' });
    expect(createKernelClientFromEncryptedOwnerKey).toHaveBeenCalledOnce();
    expect(createKernelClientFromEncryptedOwnerKey).toHaveBeenCalledWith('encrypted-test-owner');
  });
});

/** Tạo disbursement fixture đủ field cho webhook transfer race tests. */
function makeDisbursement(overrides: Partial<DisbursementRecord> = {}): DisbursementRecord {
  const now = new Date('2026-08-01T00:00:00.000Z');
  return {
    requestId: 'DS-RACE-001',
    onChainRequestId: 1,
    projectId: 'project-001',
    onChainProjectId: 1,
    organizationId: 'org-001',
    requestMode: 'NORMAL',
    emergencyReason: null,
    requiredApprovals: 2,
    raisedRatioBpsAtCreation: 5000,
    beneficiaryWalletAddress: '0x0000000000000000000000000000000000000000',
    beneficiaryBankAccount: {
      bankName: 'VCB',
      bankAccountNumber: '1234567890',
      accountHolderName: 'Nguyen Van A'
    },
    amount: 100000,
    usagePurpose: 'Test',
    evidenceCid: 'QmTest',
    status: 'APPROVED',
    approvals: [],
    rejection: null,
    timeoutDeadline: null,
    payosTransferId: 'payos-001',
    payosTransferStatus: 'PROCESSING',
    payosTransferAttemptCount: 3,
    payosTransferLastError: null,
    transferIdempotencyKey: 'key-001',
    transactionHash: null,
    finalizeTransactionHash: null,
    createdAt: now,
    updatedAt: now,
    expiredAt: null,
    completedAt: null,
    ...overrides
  };
}

describe('Executor phục hồi tiền đã chuyển nhưng chưa chốt', () => {
  let current: DisbursementRecord;
  /** Dữ liệu GET transaction thật được service kiểm tuple và trạng thái, không mock verifier. */
  function payout(state = 'SUCCEEDED', amount = 100000) {
    return { found: true, transferId: 'payout-1', transferStatus: 'FAILED', providerTransactionId: 'txn-1', rawPayload: {
      code: '00', data: { payouts: [{ id: 'payout-1', referenceId: current.requestId, transactions: [
        { id: 'txn-1', referenceId: current.requestId, state, amount, toBin: '970436', toAccountNumber: '1234567890' }
      ] }], pagination: { total: 1, hasMore: false } }
    } };
  }
  beforeEach(() => {
    vi.clearAllMocks();
    [mockFindDisbursementByRequestId, mockUpdateDisbursementByRequestIdWithCondition, mockReadExecutorRequest,
      mockFindExecutorFinalization, mockPayosLookup, mockFinalizeDisbursement, mockReconciliationPage, mockFinalizeReceipt, mockFinalizeBlock].forEach(mock => mock.mockReset());
    current = makeDisbursement({ chainId: 80002, executorAddress: '0x1111111111111111111111111111111111111111', payosTransferStatus: 'MANUAL_REVIEW' });
    current.beneficiaryBankAccount.bankName = 'VIETCOMBANK';
    mockFindDisbursementByRequestId.mockImplementation(async () => current);
    mockUpdateDisbursementByRequestIdWithCondition.mockImplementation(async (_id, _condition, patch) => { current = { ...current, ...patch }; return current; });
    mockReadExecutorRequest.mockResolvedValue({ status: 2 });
    mockFindExecutorFinalization.mockResolvedValue(null);
    mockPayosLookup.mockResolvedValue(payout());
    mockFinalizeDisbursement.mockResolvedValue({ hash: '0xfinalize', wait: vi.fn(async () => {
      mockFindExecutorFinalization.mockResolvedValue('0xfinalize');
      return { status: 1 };
    }) });
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each(['MANUAL_REVIEW', 'FAILED'] as const)('GET thành công phục hồi %s, chỉ chốt on-chain, không enqueue chuyển tiền', async status => {
    current.payosTransferStatus = status;
    await synchronizeDisbursementTransferStatusByReferenceId(current.requestId);
    expect(current).toMatchObject({ status: 'COMPLETED', payosTransferStatus: 'SUCCESS', finalizeTransactionHash: '0xfinalize', transferIdempotencyKey: 'key-001' });
    expect(mockFinalizeDisbursement).toHaveBeenCalledOnce();
    expect(triggerPayosTransferForApprovedDisbursement).not.toHaveBeenCalled();
  });

  it.each(['FAILED', 'PROCESSING', 'wrong-amount', 'not-found', 'rpc-error'])('không burn hoặc mở lại trạng thái nếu bằng chứng %s', async scenario => {
    if (scenario === 'rpc-error') mockPayosLookup.mockRejectedValue(new Error('provider offline'));
    else mockPayosLookup.mockResolvedValue(scenario === 'not-found' ? { found: false } : payout(scenario === 'wrong-amount' ? 'SUCCEEDED' : scenario, scenario === 'wrong-amount' ? 1 : 100000));
    await synchronizeDisbursementTransferStatusByReferenceId(current.requestId).catch(() => undefined);
    expect(current.payosTransferStatus).toBe('MANUAL_REVIEW');
    expect(mockFinalizeDisbursement).not.toHaveBeenCalled();
    expect(mockUpdateDisbursementByRequestIdWithCondition).not.toHaveBeenCalled();
  });

  it('chain đã burn thì phục hồi hash, không gửi finalize lần hai', async () => {
    mockReadExecutorRequest.mockResolvedValue({ status: 4 });
    mockFindExecutorFinalization.mockResolvedValue('0xconfirmed');
    await synchronizeDisbursementTransferStatusByReferenceId(current.requestId);
    expect(current).toMatchObject({ status: 'COMPLETED', finalizeTransactionHash: '0xconfirmed' });
    expect(mockFinalizeDisbursement).not.toHaveBeenCalled();
  });

  it('chain sai trạng thái hoặc CAS thua không mở quyền chốt', async () => {
    mockReadExecutorRequest.mockResolvedValue({ status: 5 });
    await expect(synchronizeDisbursementTransferStatusByReferenceId(current.requestId)).rejects.toMatchObject({ errorCode: 'CHAIN_BINDING_MISMATCH' });
    expect(mockUpdateDisbursementByRequestIdWithCondition).not.toHaveBeenCalled();
    mockReadExecutorRequest.mockResolvedValue({ status: 2 });
    mockUpdateDisbursementByRequestIdWithCondition.mockResolvedValue(null);
    await synchronizeDisbursementTransferStatusByReferenceId(current.requestId);
    expect(mockFinalizeDisbursement).not.toHaveBeenCalled();
  });

  it('lỗi RPC khi finalize giữ nghĩa vụ; lần GET tiếp theo chốt được và không chuyển tiền lại', async () => {
    mockFinalizeDisbursement.mockRejectedValueOnce(new Error('RPC unavailable'));
    await synchronizeDisbursementTransferStatusByReferenceId(current.requestId);
    expect(current).toMatchObject({ status: 'APPROVED', payosTransferStatus: 'MANUAL_REVIEW' });
    await synchronizeDisbursementTransferStatusByReferenceId(current.requestId);
    expect(current.status).toBe('COMPLETED');
    expect(triggerPayosTransferForApprovedDisbursement).not.toHaveBeenCalled();
  });

  it('timeout sau broadcast giữ hash qua retry, chờ event đã burn thay vì gửi giao dịch mới', async () => {
    const wait = vi.fn().mockRejectedValue(new Error('confirmation timeout'));
    mockFinalizeDisbursement.mockResolvedValue({ hash: '0xsubmitted', wait });
    await synchronizeDisbursementTransferStatusByReferenceId(current.requestId);
    expect(current).toMatchObject({ payosTransferStatus: 'MANUAL_REVIEW', finalizeSubmittedTransactionHash: '0xsubmitted' });
    const hashWrite = mockUpdateDisbursementByRequestIdWithCondition.mock.calls.findIndex(args => args[2].finalizeSubmittedTransactionHash === '0xsubmitted');
    expect(hashWrite).toBeGreaterThanOrEqual(0);
    expect(mockUpdateDisbursementByRequestIdWithCondition.mock.invocationCallOrder[hashWrite]).toBeLessThan(wait.mock.invocationCallOrder[0]);
    mockFinalizeReceipt.mockResolvedValue(null);
    await synchronizeDisbursementTransferStatusByReferenceId(current.requestId);
    expect(mockFinalizeDisbursement).toHaveBeenCalledOnce();
    expect(current.finalizeSubmittedTransactionHash).toBe('0xsubmitted');
    mockFindExecutorFinalization.mockResolvedValue('0xconfirmed');
    await synchronizeDisbursementTransferStatusByReferenceId(current.requestId);
    expect(current).toMatchObject({ status: 'COMPLETED', finalizeTransactionHash: '0xconfirmed' });
    expect(mockFinalizeDisbursement).toHaveBeenCalledOnce();
    expect(triggerPayosTransferForApprovedDisbursement).not.toHaveBeenCalled();
  });

  it.each(['missing-event', 'mismatched-event', 'confirmed-replacement'])('receipt SUCCESS vẫn phải đối chiếu event: %s', async scenario => {
    mockFinalizeDisbursement.mockResolvedValue({ hash: '0xsubmitted', wait: vi.fn(async () => {
      if (scenario === 'mismatched-event') mockFindExecutorFinalization.mockRejectedValue(new Error('Mã ngân hàng trong event không khớp'));
      else mockFindExecutorFinalization.mockResolvedValue(scenario === 'confirmed-replacement' ? '0xcanonical' : null);
      return { status: 1 };
    }) });
    await synchronizeDisbursementTransferStatusByReferenceId(current.requestId);
    if (scenario === 'confirmed-replacement') {
      expect(current).toMatchObject({ status: 'COMPLETED', finalizeTransactionHash: '0xcanonical' });
    } else {
      expect(current).toMatchObject({ status: 'APPROVED', payosTransferStatus: 'MANUAL_REVIEW', finalizeSubmittedTransactionHash: '0xsubmitted' });
      expect(current.finalizeTransactionHash).toBeNull();
    }
    expect(mockFinalizeDisbursement).toHaveBeenCalledOnce();
    expect(triggerPayosTransferForApprovedDisbursement).not.toHaveBeenCalled();
  });

  it.each(['confirmed-revert', 'unconfirmed', 'wrong-contract', 'reorg', 'success-without-event'])('hash chốt %s không gây gửi lại ngay', async scenario => {
    current.finalizeSubmittedTransactionHash = '0xpending';
    mockFinalizeReceipt.mockResolvedValue({ status: scenario === 'success-without-event' ? 1 : 0, blockNumber: 100, blockHash: 'block',
      to: scenario === 'wrong-contract' ? '0xother' : current.executorAddress, confirmations: async () => scenario === 'unconfirmed' ? 1 : 2 });
    mockFinalizeBlock.mockResolvedValue({ hash: scenario === 'reorg' ? 'different' : 'block' });
    await synchronizeDisbursementTransferStatusByReferenceId(current.requestId);
    expect(current.finalizeSubmittedTransactionHash).toBe(scenario === 'confirmed-revert' ? null : '0xpending');
    expect(current.status).not.toBe('COMPLETED'); expect(mockFinalizeDisbursement).not.toHaveBeenCalled();
  });

  it('quét sang trang tiếp dù khoản đầu lỗi; không chạy hai chu kỳ chồng nhau', async () => {
    vi.stubEnv('DISBURSEMENT_TRANSFER_SWEEP_BATCH_SIZE', '2');
    mockReconciliationPage.mockResolvedValueOnce([{ requestId: 'a' }, { requestId: 'b' }]).mockResolvedValueOnce([{ requestId: 'c' }]);
    mockFindDisbursementByRequestId.mockRejectedValueOnce(new Error('broken record')).mockResolvedValue(null);
    await sweepExecutingDisbursementsOnce();
    await sweepExecutingDisbursementsOnce();
    expect(mockFindDisbursementByRequestId.mock.calls.map(args => args[0])).toEqual(['a', 'b', 'c']);
    expect(mockReconciliationPage).toHaveBeenNthCalledWith(2, 'b', 2);
    let resolvePage!: (records: DisbursementRecord[]) => void;
    mockReconciliationPage.mockImplementationOnce(() => new Promise(resolve => { resolvePage = resolve; }));
    const running = sweepExecutingDisbursementsOnce();
    await sweepExecutingDisbursementsOnce();
    expect(mockReconciliationPage).toHaveBeenCalledTimes(3);
    resolvePage([]); await running;
  });
});

describe('processDisbursementTransferWebhook race guards', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.BLOCKCHAIN_RPC_URL = 'http://localhost:8545';
    process.env.MULTISIG_DISBURSEMENT_ADDRESS = '0x0000000000000000000000000000000000000001';
    process.env.DONATION_ADMIN_PRIVATE_KEY = '0xabc';
    mockFinalizeDisbursement.mockResolvedValue({
      hash: '0xfinalize',
      wait: vi.fn().mockResolvedValue({ status: 1 })
    });
  });

  it('does not overwrite manual reject when SUCCESS webhook completes after reject', async () => {
    const approved = makeDisbursement();
    const rejected = makeDisbursement({ status: 'REJECTED', payosTransferStatus: 'FAILED' });
    mockFindDisbursementByRequestId
      .mockResolvedValueOnce(approved)
      .mockResolvedValueOnce(rejected);
    mockUpdateDisbursementByRequestIdWithCondition
      .mockResolvedValueOnce(approved)
      .mockResolvedValueOnce(null);

    const result = await processDisbursementTransferWebhook(
      { requestId: 'DS-RACE-001', status: 'SUCCESS' },
      { skipChecksumVerify: true }
    );

    expect(result.status).toBe('REJECTED');
    expect(result.payosTransferStatus).toBe('FAILED');
    expect(mockUpdateDisbursementByRequestIdWithCondition).toHaveBeenCalledWith(
      'DS-RACE-001',
      expect.objectContaining({
        status: { $in: ['APPROVED', 'EXECUTING'] },
        payosTransferStatus: 'PROCESSING',
        finalizeClaimId: expect.any(String)
      }),
      expect.objectContaining({ status: 'COMPLETED', payosTransferStatus: 'SUCCESS' })
    );
    expect(recordBlockchainTransaction).toHaveBeenCalledWith(expect.objectContaining({
      operation: 'finalize_disbursement',
      receipt: expect.objectContaining({ status: 1 })
    }));
    expect(mockRemovePendingJobsByRequestId).not.toHaveBeenCalled();
  });

  it('does not let a delayed PROCESSING webhook overwrite a concurrently completed transfer', async () => {
    mockFindDisbursementByRequestId.mockResolvedValueOnce(makeDisbursement())
      .mockResolvedValueOnce(makeDisbursement({ status: 'COMPLETED', payosTransferStatus: 'SUCCESS' }));
    mockUpdateDisbursementByRequestIdWithCondition.mockResolvedValue(null);
    const result = await processDisbursementTransferWebhook({ requestId: 'DS-RACE-001', status: 'PROCESSING' }, { skipChecksumVerify: true });
    expect(result.status).toBe('COMPLETED');
    expect(mockUpdateDisbursementByRequestIdWithCondition).toHaveBeenCalledWith('DS-RACE-001', expect.objectContaining({
      status: { $in: ['APPROVED', 'EXECUTING'] }, payosTransferStatus: { $in: ['PROCESSING', null] }
    }), expect.objectContaining({ status: 'EXECUTING' }));
    expect(mockFinalizeDisbursement).not.toHaveBeenCalled();
  });

  it('Executor không finalize từ approvalState nếu giao dịch người nhận thiếu trạng thái', async () => {
    const approved = makeDisbursement({ executorAddress: '0x1111111111111111111111111111111111111111' });
    const manual = makeDisbursement({ ...approved, payosTransferStatus: 'MANUAL_REVIEW' });
    mockFindDisbursementByRequestId.mockResolvedValueOnce(approved);
    mockUpdateDisbursementByRequestIdWithCondition.mockResolvedValueOnce(approved).mockResolvedValueOnce(manual);
    mockPayosLookup.mockResolvedValue({ found: true, transferStatus: 'SUCCESS', rawPayload: {
      code: '00', data: { payouts: [{ id: 'payout-1', referenceId: approved.requestId, approvalState: 'SUCCEEDED',
        transactions: [{ id: 'txn-1', referenceId: approved.requestId, amount: approved.amount, toBin: '970436', toAccountNumber: approved.beneficiaryBankAccount.bankAccountNumber }] }], pagination: { total: 1 } }
    } });

    const result = await processDisbursementTransferWebhook({ requestId: approved.requestId, status: 'SUCCESS' }, { skipChecksumVerify: true });

    expect(result.payosTransferStatus).toBe('MANUAL_REVIEW');
    expect(mockFinalizeDisbursement).not.toHaveBeenCalled();
    expect(mockUpdateDisbursementByRequestIdWithCondition).toHaveBeenLastCalledWith(approved.requestId, expect.any(Object), expect.objectContaining({
      payosTransferStatus: 'MANUAL_REVIEW', payosTransferLastError: expect.stringContaining('thiếu trạng thái giao dịch người nhận')
    }));
    expect(mockOpenManualReviewQueueForDisbursement).toHaveBeenCalledWith(expect.objectContaining({ disbursement: manual, source: 'finalize_failed' }));
  });

  it('does not reopen manual review when finalize failure loses race to reject', async () => {
    const approved = makeDisbursement();
    const rejected = makeDisbursement({ status: 'REJECTED', payosTransferStatus: 'FAILED' });
    mockFinalizeDisbursement.mockRejectedValue(new Error('finalize failed'));
    mockFindDisbursementByRequestId
      .mockResolvedValueOnce(approved)
      .mockResolvedValueOnce(rejected);
    mockUpdateDisbursementByRequestIdWithCondition
      .mockResolvedValueOnce(approved)
      .mockResolvedValueOnce(null);

    const result = await processDisbursementTransferWebhook(
      { requestId: 'DS-RACE-001', status: 'SUCCESS' },
      { skipChecksumVerify: true }
    );

    expect(result.status).toBe('REJECTED');
    expect(result.payosTransferStatus).toBe('FAILED');
    expect(mockUpdateDisbursementByRequestIdWithCondition).toHaveBeenCalledWith(
      'DS-RACE-001',
      expect.objectContaining({
        status: { $nin: ['COMPLETED', 'REJECTED', 'CANCELLED'] },
        payosTransferStatus: { $nin: ['SUCCESS', 'FAILED'] }
      }),
      expect.objectContaining({ payosTransferStatus: 'MANUAL_REVIEW' })
    );
    expect(mockOpenManualReviewQueueForDisbursement).not.toHaveBeenCalled();
  });

  it('does not finalize internal poll result after idempotency key rotation', async () => {
    const rotated = makeDisbursement({
      transferIdempotencyKey: 'key-002',
      payosTransferStatus: 'PROCESSING'
    });
    mockFindDisbursementByRequestId.mockResolvedValue(rotated);

    const result = await processDisbursementTransferWebhook(
      { requestId: 'DS-RACE-001', transferId: 'payos-001', status: 'SUCCESS' },
      {
        skipChecksumVerify: true,
        source: 'internal_poll',
        expectedTransferIdempotencyKey: 'key-001'
      }
    );

    expect(result.status).toBe('APPROVED');
    expect(result.payosTransferStatus).toBe('PROCESSING');
    expect(mockFinalizeDisbursement).not.toHaveBeenCalled();
    expect(mockUpdateDisbursementByRequestIdWithCondition).not.toHaveBeenCalled();
  });

  it('does not call finalize when another caller already owns the atomic claim', async () => {
    const approved = makeDisbursement();
    const claimed = makeDisbursement({ finalizeClaimId: 'other-claim' });
    mockFindDisbursementByRequestId
      .mockResolvedValueOnce(approved)
      .mockResolvedValueOnce(claimed);
    mockUpdateDisbursementByRequestIdWithCondition.mockResolvedValue(null);

    const result = await processDisbursementTransferWebhook(
      { requestId: 'DS-RACE-001', transferId: 'payos-001', status: 'SUCCESS' },
      { skipChecksumVerify: true, source: 'internal_poll', expectedTransferIdempotencyKey: 'key-001' }
    );

    expect(result.status).toBe('APPROVED');
    expect(mockFinalizeDisbursement).not.toHaveBeenCalled();
    expect(mockUpdateDisbursementByRequestIdWithCondition).toHaveBeenCalledWith(
      'DS-RACE-001',
      expect.objectContaining({
        status: { $in: ['APPROVED', 'EXECUTING'] },
        payosTransferStatus: { $in: ['PROCESSING', null] },
        transferIdempotencyKey: 'key-001'
      }),
      expect.objectContaining({ finalizeClaimId: expect.any(String), finalizeClaimedAt: expect.any(Date) })
    );
  });

  it('emits success notification when internal polling wins the finalize claim', async () => {
    const approved = makeDisbursement();
    const completed = makeDisbursement({ status: 'COMPLETED', payosTransferStatus: 'SUCCESS' });
    mockFindDisbursementByRequestId.mockResolvedValue(approved);
    mockUpdateDisbursementByRequestIdWithCondition
      .mockResolvedValueOnce(approved)
      .mockResolvedValueOnce(completed);

    const result = await processDisbursementTransferWebhook(
      { requestId: 'DS-RACE-001', transferId: 'payos-001', status: 'SUCCESS' },
      {
        skipChecksumVerify: true,
        source: 'internal_poll',
        expectedTransferIdempotencyKey: 'key-001'
      }
    );

    expect(result.status).toBe('COMPLETED');
    expect(mockWebhookEventsEmit).toHaveBeenCalledWith(
      'DISBURSEMENT_TRANSFERRED',
      expect.objectContaining({ requestId: 'DS-RACE-001', organizationId: 'org-001' })
    );
    expect(mockEventLoggerLogEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'DISBURSEMENT_TRANSFERRED' })
    );
  });

  it('moves the webhook to manual review when finalize returns no receipt', async () => {
    const approved = makeDisbursement();
    const manualReview = makeDisbursement({ payosTransferStatus: 'MANUAL_REVIEW' });
    mockFinalizeDisbursement.mockResolvedValue({
      hash: '0xmissing-receipt',
      wait: vi.fn().mockResolvedValue(null)
    });
    mockFindDisbursementByRequestId.mockResolvedValueOnce(approved);
    mockUpdateDisbursementByRequestIdWithCondition.mockResolvedValue(manualReview);

    const result = await processDisbursementTransferWebhook(
      { requestId: 'DS-RACE-001', status: 'SUCCESS' },
      { skipChecksumVerify: true }
    );

    expect(result.payosTransferStatus).toBe('MANUAL_REVIEW');
    expect(mockUpdateDisbursementByRequestIdWithCondition).toHaveBeenCalledWith(
      'DS-RACE-001',
      expect.objectContaining({
        status: { $nin: ['COMPLETED', 'REJECTED', 'CANCELLED'] },
        payosTransferStatus: { $nin: ['SUCCESS', 'FAILED'] }
      }),
      expect.objectContaining({ payosTransferStatus: 'MANUAL_REVIEW' })
    );
    expect(recordBlockchainTransaction).not.toHaveBeenCalled();
    expect(mockOpenManualReviewQueueForDisbursement).toHaveBeenCalledTimes(1);
    expect(mockWebhookEventsEmit).toHaveBeenCalledWith(
      'DISBURSEMENT_TRANSFER_FAILED',
      expect.objectContaining({ requestId: 'DS-RACE-001', payosTransferStatus: 'MANUAL_REVIEW' })
    );
  });

  it('records a reverted finalize receipt and moves the webhook to manual review', async () => {
    const approved = makeDisbursement();
    const manualReview = makeDisbursement({ payosTransferStatus: 'MANUAL_REVIEW' });
    const revertedReceipt = { status: 0, gasUsed: 21000n };
    mockFinalizeDisbursement.mockResolvedValue({
      hash: '0xreverted-finalize',
      wait: vi.fn().mockResolvedValue(revertedReceipt)
    });
    mockFindDisbursementByRequestId.mockResolvedValueOnce(approved);
    mockUpdateDisbursementByRequestIdWithCondition.mockResolvedValue(manualReview);

    const result = await processDisbursementTransferWebhook(
      { requestId: 'DS-RACE-001', status: 'SUCCESS' },
      { skipChecksumVerify: true }
    );

    expect(result.payosTransferStatus).toBe('MANUAL_REVIEW');
    expect(recordBlockchainTransaction).toHaveBeenCalledWith(expect.objectContaining({
      operation: 'finalize_disbursement',
      receipt: revertedReceipt
    }));
    expect(mockOpenManualReviewQueueForDisbursement).toHaveBeenCalledTimes(1);
  });
});
