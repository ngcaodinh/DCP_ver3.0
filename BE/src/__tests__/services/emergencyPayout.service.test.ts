import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Interface, Wallet, id } from 'ethers';
const mocks = vi.hoisted(() => ({ record: vi.fn(), vendor: vi.fn(), update: vi.fn(), claim: vi.fn(), chain: vi.fn(), request: vi.fn(), receipt: vi.fn(), lookup: vi.fn(), create: vi.fn(), execution: vi.fn(), paid: vi.fn(), authorized: vi.fn(), gdacs: vi.fn(), recoverHash: vi.fn(), lock: vi.fn(), renew: vi.fn(), release: vi.fn(), submit: vi.fn(), saveHash: vi.fn(), clearHash: vi.fn() }));
vi.mock('../../services/emergencyFinalizationRecovery.service', () => ({ findEmergencyFinalizationHash: mocks.recoverHash }));
vi.mock('../../models/technicalSignerExecutionLockModel', () => ({ claimTechnicalSignerExecutionLock: mocks.lock, renewTechnicalSignerExecutionLock: mocks.renew, releaseTechnicalSignerExecutionLock: mocks.release }));
vi.mock('../../models/projectModel', () => ({ findProjectByProjectId: async () => ({ status: 'ACTIVE', organizationId: 'owner' }) }));
vi.mock('../../models/projectGeofenceModel', () => ({ findGeofenceByProjectId: async () => ({ centroid: { lat: 20.5, lng: 105.5 } }) }));
vi.mock('../../services/gdacsDisaster.service', () => ({ findActiveGdacsEvidenceForProject: mocks.gdacs }));
vi.mock('../../models/emergencyDisbursementModel', () => ({ findEmergencyDisbursementById: mocks.record, markEmergencyDisbursementPaid: mocks.paid }));
vi.mock('../../models/emergencyVendorModel', () => ({ findEmergencyVendorById: mocks.vendor }));
vi.mock('../../models/emergencyExecutionModel', () => ({ updateEmergencyExecution: mocks.update, claimEmergencyPayout: mocks.claim, findEmergencyExecution: mocks.execution, saveEmergencyFinalizationSubmission: mocks.saveHash, clearFailedEmergencyFinalizationSubmission: mocks.clearHash }));
vi.mock('../../services/emergencyWorkflow.service', async original => ({ ...await original<typeof import('../../services/emergencyWorkflow.service')>(), getAuthorizedEmergencyRecord: mocks.authorized }));
vi.mock('../../services/emergencyChain.service', async original => ({ ...await original<typeof import('../../services/emergencyChain.service')>(), getEmergencyChainContext: mocks.chain, readEmergencyChainRequest: mocks.request, getEmergencyReceipt: mocks.receipt }));
vi.mock('../../services/payosService', async original => ({ ...await original<typeof import('../../services/payosService')>(), getPayosTransferStatusByReferenceId: mocks.lookup, createPayosTransfer: mocks.create }));
vi.mock('../../services/operatingFeeReservation.service', () => ({ claimEmergencyPayoutWithOperatingFees: mocks.claim }));
import { confirmEmergencyFinalization, prepareEmergencyFinalization, reconcileEmergencyPayout, reconcileEmergencyFinalization, emergencyProviderTransactionId } from '../../services/emergencyPayout.service';
import { computeEmergencyVendorReference } from '../../services/emergencyWorkflow.service';
import { EMERGENCY_EXECUTOR_ABI, EMERGENCY_VAULT_ABI } from '../../services/emergencyChain.service';
import { verifyPayosEmergencyTransfer } from '../../services/payosService';
import type { EmergencyExecutionRecord } from '../../models/emergencyExecutionModel';
import type { EmergencyDisbursementRecord } from '../../models/emergencyDisbursementModel';

const vaultAddress = '0x1111111111111111111111111111111111111111';
const record = { emergencyRequestId: 'business-1', projectId: '1', createdBy: 'owner', amount: 100_000, vendorId: 'vendor-1', timeCriticalAt: new Date(Date.now() + 7_200_000), gdacsEvidence: { eventType: 'FL', eventId: '1', fromAt: new Date('2026-09-01') } } as EmergencyDisbursementRecord;
const vendor = { vendorId: 'vendor-1', bankCode: '970422', bankAccountNumber: '000123', accountHolderName: 'BENH VIEN', taxIdentificationNumber: 'TAX', isActive: true, verifiedAt: new Date('2020-01-01') };
const payment = { requestId: 'CERF-business-1', amountVnd: 100_000, bankCode: '970422', bankAccountNumber: '000123' };
let execution: EmergencyExecutionRecord;

/** Fixture theo schema GET /v1/payouts chính thức, dùng transaction.id thay vì giả định mã ngân hàng luôn là số. */
function successPayload(overrides: Record<string, unknown> = {}) {
  return { code: '00', data: { payouts: [{ id: 'payout-1', referenceId: payment.requestId, transactions: [{ id: 'txn-1', referenceId: payment.requestId, state: 'SUCCEEDED', amount: payment.amountVnd, toBin: payment.bankCode, toAccountNumber: payment.bankAccountNumber, ...overrides }] }], pagination: { hasMore: false, total: 1 } } };
}

describe('CERF PayOS đối soát và chống chi trùng', () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });
  beforeEach(async () => {
    vi.resetAllMocks();
    mocks.record.mockResolvedValue(record);
    mocks.vendor.mockResolvedValue(vendor);
    mocks.gdacs.mockResolvedValue(record.gdacsEvidence);
    const vendorRef = await computeEmergencyVendorReference(record);
    execution = { emergencyRequestId: record.emergencyRequestId, chainId: 80002, vaultAddress, onChainRequestId: '4', vendorRef, creationTransactionHash: '0xcreate', approvalTransactionHash: '0xapprove', payoutStartedAt: null, payoutStatus: 'NOT_STARTED', providerTransactionId: null, finalizedTransactionHash: null, lastCheckedAt: new Date() };
    mocks.request.mockResolvedValue({ projectId: 1n, amount: 100_000n, vendorRef, exists: true, approved: true, expired: false, executed: false });
    mocks.chain.mockResolvedValue({ chainId: 80002, vaultAddress, vault: { paused: async () => false }, executor: { paused: async () => false }, governance: { paused: async () => false } });
    const event = new Interface(EMERGENCY_VAULT_ABI).encodeEventLog('EmergencyApproved', [4n, 1n, 100_000n, vendorRef, vaultAddress, vaultAddress, vaultAddress]);
    mocks.receipt.mockResolvedValue({ logs: [{ address: vaultAddress, ...event }] });
    mocks.claim.mockResolvedValue(true);
    mocks.lookup.mockResolvedValue({ found: false, transferStatus: 'PROCESSING' });
    mocks.execution.mockResolvedValue(execution);
    mocks.lock.mockResolvedValue({ fencingToken: 1 }); mocks.renew.mockResolvedValue(true);
    mocks.recoverHash.mockResolvedValue(null); mocks.saveHash.mockResolvedValue(true);
    mocks.paid.mockResolvedValue({ ...record, status: 'PAID' });
  });

  /** Dựng RPC/signer transport giả; verifier PayOS, binding và lease orchestration vẫn chạy thật. */
  function setupAutomaticFinalizer() {
    vi.stubEnv('DISBURSEMENT_FINALIZER_PRIVATE_KEY', `0x${'11'.repeat(32)}`);
    const context = { chainId: 80002, vaultAddress, confirmations: 2,
      provider: { getTransactionReceipt: vi.fn(), getBlock: vi.fn() },
      vault: { paused: vi.fn(async () => false), hasRole: vi.fn(async (role: string) => role === id('FINALIZER_ROLE')), connect: () => ({ finalizeEmergencyRequest: mocks.submit }) },
      executor: { paused: async () => false }, governance: { paused: async () => false, getSeats: vi.fn(async () => [[vaultAddress], [1n]]) } };
    mocks.chain.mockResolvedValue(context);
    mocks.lookup.mockResolvedValue({ found: true, rawPayload: successPayload() });
    return context;
  }

  it.each(['FAILED', 'PROCESSING', 'not-found', 'wrong-amount'])('tự chốt không gửi transaction khi bằng chứng %s', async scenario => {
    setupAutomaticFinalizer();
    mocks.lookup.mockResolvedValue(scenario === 'not-found' ? { found: false } : { found: true, rawPayload: successPayload(scenario === 'wrong-amount' ? { amount: 1 } : { state: scenario }) });
    await reconcileEmergencyFinalization(execution).catch(() => undefined);
    expect(mocks.submit).not.toHaveBeenCalled(); expect(mocks.lock).not.toHaveBeenCalled(); expect(mocks.paid).not.toHaveBeenCalled(); expect(mocks.create).not.toHaveBeenCalled();
  });

  it('lưu hash trước chờ receipt; timeout giữ nghĩa vụ, không ghi PAID hoặc chuyển tiền lại', async () => {
    setupAutomaticFinalizer();
    const wait = vi.fn().mockRejectedValue(new Error('RPC timeout'));
    const hash = `0x${'a'.repeat(64)}`;
    mocks.submit.mockResolvedValue({ hash, wait });
    await expect(reconcileEmergencyFinalization(execution)).rejects.toThrow('RPC timeout');
    expect(mocks.submit).toHaveBeenCalledWith('4', emergencyProviderTransactionId('txn-1'));
    expect(mocks.saveHash).toHaveBeenCalledWith('business-1', 'txn-1', hash);
    expect(mocks.saveHash.mock.invocationCallOrder[0]).toBeLessThan(wait.mock.invocationCallOrder[0]);
    expect(mocks.paid).not.toHaveBeenCalled(); expect(mocks.create).not.toHaveBeenCalled(); expect(mocks.release).toHaveBeenCalledOnce();
  });

  it.each(['busy', 'lost-lease', 'missing-role', 'regulatory', 'committee', 'paused', 'pending'])('không gửi finalize mới khi %s', async scenario => {
    const context = setupAutomaticFinalizer();
    if (scenario === 'busy') mocks.lock.mockResolvedValue(null);
    if (scenario === 'lost-lease') mocks.renew.mockResolvedValue(false);
    if (scenario === 'missing-role') context.vault.hasRole.mockResolvedValue(false);
    if (scenario === 'regulatory') context.vault.hasRole.mockResolvedValue(true);
    if (scenario === 'committee') context.governance.getSeats.mockResolvedValue([[new Wallet(`0x${'11'.repeat(32)}`).address], [1n]]);
    if (scenario === 'paused') context.vault.paused.mockResolvedValue(true);
    if (scenario === 'pending') execution.finalizationSubmittedHash = `0x${'b'.repeat(64)}`;
    await reconcileEmergencyFinalization(execution).catch(() => undefined);
    expect(mocks.submit).not.toHaveBeenCalled(); expect(mocks.clearHash).not.toHaveBeenCalled(); expect(mocks.paid).not.toHaveBeenCalled();
  });

  it.each(['confirmed-revert', 'unconfirmed-revert', 'reorg', 'wrong-contract'])('chỉ bỏ hash gửi lỗi khi receipt revert đủ xác nhận: %s', async scenario => {
    const context = setupAutomaticFinalizer();
    const hash = `0x${'d'.repeat(64)}`; execution.finalizationSubmittedHash = hash;
    context.provider.getTransactionReceipt.mockResolvedValue({ status: 0, blockNumber: 100, blockHash: 'original',
      to: scenario === 'wrong-contract' ? '0xother' : vaultAddress,
      confirmations: async () => scenario === 'unconfirmed-revert' ? 1 : 2 });
    context.provider.getBlock.mockResolvedValue({ hash: scenario === 'reorg' ? 'changed' : 'original' });
    await reconcileEmergencyFinalization(execution).catch(() => undefined);
    expect(mocks.clearHash).toHaveBeenCalledTimes(scenario === 'confirmed-revert' ? 1 : 0);
    expect(mocks.submit).not.toHaveBeenCalled(); expect(mocks.create).not.toHaveBeenCalled();
  });

  it.each(['new', 'recovered', 'projection-conflict', 'projection-retry'])('chỉ ghi PAID sau đúng event/lock/tiền ngân hàng: %s', async scenario => {
    const context = setupAutomaticFinalizer();
    const hash = `0x${'c'.repeat(64)}`;
    const executorAddress = '0x2222222222222222222222222222222222222222';
    Object.assign(context.executor, { getAddress: async () => executorAddress, getEvidenceLock: async () => ({ amount: 100_000n, deadline: 2_000_000_000n }) });
    const approvalReceipt = await mocks.receipt();
    const event = new Interface(EMERGENCY_VAULT_ABI).encodeEventLog('EmergencyFinalized', [4n, 1n, 100_000n, execution.vendorRef, emergencyProviderTransactionId('txn-1')]);
    const lock = new Interface(EMERGENCY_EXECUTOR_ABI).encodeEventLog('EvidenceLockOpened', [1n, 3n, 100_000n]);
    const receipt = { status: 1, blockNumber: 100, getBlock: async () => ({ timestamp: 1_999_000_000 }), logs: [{ address: vaultAddress, ...event }, { address: executorAddress, ...lock }] };
    mocks.receipt.mockImplementation(async (_context, txHash) => txHash === hash ? receipt : approvalReceipt);
    const before = await mocks.request();
    mocks.request.mockImplementation(async () => ({ ...before, executed: scenario === 'recovered' || mocks.submit.mock.calls.length > 0 }));
    mocks.submit.mockResolvedValue({ hash, wait: async () => receipt });
    mocks.paid.mockResolvedValue({ ...record, status: 'PAID' });
    if (scenario.startsWith('projection')) {
      mocks.paid.mockResolvedValue(null);
      if (scenario === 'projection-retry') mocks.record.mockResolvedValue({ ...record, status: 'POST_AUDIT_SUBMITTED', paidAt: new Date(1_999_000_000_000), postAuditDeadline: new Date(2_000_000_000_000) });
    }
    if (scenario === 'projection-conflict') {
      await expect(reconcileEmergencyFinalization(execution)).rejects.toMatchObject({ errorCode: 'CONFLICT' });
      expect(mocks.update).not.toHaveBeenCalledWith('business-1', expect.objectContaining({ finalizedTransactionHash: hash }));
      return;
    }
    if (scenario === 'recovered') { mocks.recoverHash.mockResolvedValue(hash); vi.stubEnv('DISBURSEMENT_FINALIZER_PRIVATE_KEY', ''); }
    await reconcileEmergencyFinalization(execution);
    expect(mocks.paid).toHaveBeenCalledWith('business-1', new Date(1_999_000_000_000), new Date(2_000_000_000_000));
    expect(mocks.update).toHaveBeenCalledWith('business-1', expect.objectContaining({ finalizedTransactionHash: hash, evidenceLockId: '3' }));
    expect(mocks.submit).toHaveBeenCalledTimes(scenario === 'recovered' ? 0 : 1);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('POST lần đầu lấy tài khoản từ whitelist và dùng reference/idempotency cố định', async () => {
    await reconcileEmergencyPayout(execution);
    expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({ ...payment, idempotencyKey: payment.requestId, accountHolderName: vendor.accountHolderName }));
    expect(mocks.claim.mock.invocationCallOrder[0]).toBeLessThan(mocks.create.mock.invocationCallOrder[0]);
  });

  it('CERF không POST PayOS khi thiếu cặp reservation HELD', async () => {
    mocks.claim.mockRejectedValueOnce(new Error('OPERATING_FEE_RESERVATION_REQUIRED'));
    await expect(reconcileEmergencyPayout(execution)).rejects.toThrow('OPERATING_FEE_RESERVATION_REQUIRED');
    expect(mocks.claim).toHaveBeenCalledWith('business-1', 'owner');
    expect(mocks.create).not.toHaveBeenCalled();
  });
  it('API không cấp calldata ký mới khi worker đã lưu hash pending', async () => {
    mocks.authorized.mockResolvedValue({ user: { role: 'admin' }, record });
    execution.finalizationSubmittedHash = `0x${'e'.repeat(64)}`;
    await expect(prepareEmergencyFinalization('admin', record.emergencyRequestId)).rejects.toMatchObject({ errorCode: 'CHAIN_UNCONFIRMED' });
    expect(mocks.chain).not.toHaveBeenCalled(); expect(mocks.lookup).not.toHaveBeenCalled();
  });

  it.each(['claimed', 'timeout', 'processing', 'failed', 'executed'])('không gửi POST thứ hai khi %s', async state => {
    if (state === 'claimed') mocks.claim.mockResolvedValue(false);
    if (state === 'timeout') execution.payoutStartedAt = new Date();
    if (state === 'processing' || state === 'failed') mocks.lookup.mockResolvedValue({ found: true, transferStatus: state.toUpperCase(), rawPayload: successPayload({ state: state.toUpperCase() }) });
    if (state === 'executed') mocks.request.mockResolvedValue({ projectId: 1n, amount: 100_000n, vendorRef: execution.vendorRef, exists: true, approved: false, expired: false, executed: true });
    await reconcileEmergencyPayout(execution);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('SUCCESS chỉ được ghi khi response khớp đầy đủ khoản chuyển', async () => {
    mocks.lookup.mockResolvedValue({ found: true, transferStatus: 'SUCCESS', rawPayload: successPayload() });
    await reconcileEmergencyPayout(execution);
    expect(mocks.update).toHaveBeenCalledWith('business-1', { payoutStatus: 'SUCCESS', providerTransactionId: 'txn-1' });
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('đang giữ hủy vẫn GET nhưng không kiểm GDACS hoặc POST mới; tiền bất thường được ghi để chặn hủy', async () => {
    execution.cancellation = { reason: 'Nhu cầu đã được đáp ứng đầy đủ.', reasonHash: `0x${'a'.repeat(64)}`, requestedBy: 'admin', requestedAt: new Date() };
    await reconcileEmergencyPayout(execution);
    expect(mocks.lookup).toHaveBeenCalledWith(payment.requestId);
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.gdacs).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
    mocks.lookup.mockResolvedValue({ found: true, rawPayload: successPayload() });
    await reconcileEmergencyPayout(execution);
    expect(mocks.update).toHaveBeenCalledWith('business-1', { payoutStatus: 'SUCCESS', providerTransactionId: 'txn-1' });
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it.each([undefined, null, '', ['SUCCEEDED'], { state: 'SUCCEEDED' }])('không dùng approvalState để thay trạng thái giao dịch thiếu/sai kiểu: %j', async state => {
    const payload = successPayload({ state });
    Object.assign(payload.data.payouts[0], { approvalState: 'SUCCEEDED', state: 'SUCCESS', status: 'SUCCESS' });
    mocks.lookup.mockResolvedValue({ found: true, transferStatus: 'SUCCESS', rawPayload: payload });
    await expect(reconcileEmergencyPayout(execution)).rejects.toThrow('thiếu trạng thái giao dịch');
    expect(mocks.update).toHaveBeenCalledTimes(1);
    expect(mocks.update).toHaveBeenCalledWith('business-1', {});
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
    expect(() => verifyPayosEmergencyTransfer(payload, payment)).toThrow('thiếu trạng thái giao dịch');
  });

  it.each(['PROCESSING', 'FAILED'])('lệnh đã duyệt nhưng giao dịch %s thì không được xác minh thành công', async state => {
    const payload = successPayload({ state });
    Object.assign(payload.data.payouts[0], { approvalState: 'SUCCEEDED' });
    mocks.lookup.mockResolvedValue({ found: true, transferStatus: 'SUCCESS', rawPayload: payload });
    await reconcileEmergencyPayout(execution);
    expect(mocks.update).toHaveBeenCalledWith('business-1', { payoutStatus: state });
    expect(() => verifyPayosEmergencyTransfer(payload, payment)).toThrow('chưa có bằng chứng thành công');
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it.each(['PROCESSING', 'FAILED'])('không ghi nhãn %s từ giao dịch sai tài khoản', async state => {
    mocks.lookup.mockResolvedValue({ found: true, transferStatus: state, rawPayload: successPayload({ state, toAccountNumber: 'ANOTHER_ACCOUNT' }) });
    await expect(reconcileEmergencyPayout(execution)).rejects.toThrow('chưa có bằng chứng khớp');
    expect(mocks.update).toHaveBeenCalledTimes(1);
    expect(mocks.update).toHaveBeenCalledWith('business-1', {});
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('kết quả ngân hàng mới có thể phục hồi hồ sơ FAILED sang SUCCESS mà không phát POST mới', async () => {
    execution.payoutStatus = 'FAILED';
    execution.payoutStartedAt = new Date();
    mocks.lookup.mockResolvedValue({ found: true, transferStatus: 'FAILED', rawPayload: successPayload() });
    await reconcileEmergencyPayout(execution);
    expect(mocks.update).toHaveBeenCalledWith('business-1', { payoutStatus: 'SUCCESS', providerTransactionId: 'txn-1' });
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('sự kiện GDACS hết hiệu lực chặn trước claim và POST, nhưng không chặn đối soát khoản đã chi', async () => {
    mocks.gdacs.mockResolvedValue(null);
    await expect(reconcileEmergencyPayout(execution)).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
    mocks.lookup.mockResolvedValue({ found: true, transferStatus: 'SUCCESS', rawPayload: successPayload() });
    await reconcileEmergencyPayout(execution);
    expect(mocks.update).toHaveBeenCalledWith('business-1', { payoutStatus: 'SUCCESS', providerTransactionId: 'txn-1' });
  });

  it('không phát lệnh chi mới khi mốc cứu sinh đã qua', async () => {
    mocks.record.mockResolvedValue({ ...record, timeCriticalAt: new Date(Date.now() - 1000) });
    await expect(reconcileEmergencyPayout(execution)).rejects.toMatchObject({ errorCode: 'VALIDATION_ERROR' });
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('mốc cứu sinh hết trong lúc đợi GDACS phải chặn trước claim/POST nhưng vẫn đối soát khoản đã chi', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date(record.timeCriticalAt.getTime() - 1000));
    mocks.gdacs.mockImplementation(async () => { vi.setSystemTime(record.timeCriticalAt); return record.gdacsEvidence; });
    await expect(reconcileEmergencyPayout(execution)).rejects.toMatchObject({ errorCode: 'VALIDATION_ERROR' });
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
    mocks.lookup.mockResolvedValue({ found: true, rawPayload: successPayload() });
    await reconcileEmergencyPayout(execution);
    expect(mocks.update).toHaveBeenCalledWith('business-1', { payoutStatus: 'SUCCESS', providerTransactionId: 'txn-1' });
  });

  it('vẫn đối soát khoản đã chi sau mốc cứu sinh để không bỏ dở sổ ngân hàng', async () => {
    mocks.record.mockResolvedValue({ ...record, timeCriticalAt: new Date(Date.now() - 1000) });
    mocks.lookup.mockResolvedValue({ found: true, transferStatus: 'SUCCESS', rawPayload: successPayload() });
    await reconcileEmergencyPayout(execution);
    expect(mocks.update).toHaveBeenCalledWith('business-1', { payoutStatus: 'SUCCESS', providerTransactionId: 'txn-1' });
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it.each([{ amount: 1 }, { toAccountNumber: 'ATTACKER' }, { toBin: 'WRONG' }, { state: 'PROCESSING' }, { id: '' }, { referenceId: 'ANOTHER' }])('từ chối bằng chứng PayOS sai %j', payload => {
    expect(() => verifyPayosEmergencyTransfer(successPayload(payload), payment)).toThrow();
  });

  it('không chốt sổ từ trang PayOS chưa đầy đủ hoặc body báo lỗi', () => {
    const incomplete = successPayload();
    incomplete.data.pagination.hasMore = true;
    expect(() => verifyPayosEmergencyTransfer(incomplete, payment)).toThrow('chưa trả đủ');
    expect(() => verifyPayosEmergencyTransfer({ ...successPayload(), code: '99' }, payment)).toThrow('chưa trả kết quả');
  });

  it('RPC/event mismatch chặn trước khi đọc hoặc tạo lệnh PayOS', async () => {
    mocks.receipt.mockResolvedValue({ logs: [] });
    await expect(reconcileEmergencyPayout(execution)).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
    expect(mocks.lookup).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('mã provider được ánh xạ ổn định và không sinh mã theo thời gian khi thiếu dữ liệu', () => {
    expect(emergencyProviderTransactionId('123')).toBe(123n);
    expect(emergencyProviderTransactionId('txn-1')).toBe(emergencyProviderTransactionId('txn-1'));
    expect(() => emergencyProviderTransactionId('')).toThrow();
    expect(() => emergencyProviderTransactionId('0')).toThrow();
  });

  it.each(['valid', 'wrong-project', 'wrong-amount', 'missing-lock', 'wrong-lock'])('chốt hậu kiểm chỉ theo khóa trong đúng receipt: %s', async scenario => {
    const executorAddress = '0x2222222222222222222222222222222222222222';
    const getEvidenceLock = vi.fn().mockResolvedValue({ amount: scenario === 'wrong-lock' ? 1n : 100_000n, deadline: 2_000_000_000n });
    mocks.authorized.mockResolvedValue({ user: { role: 'admin' }, record });
    mocks.execution.mockResolvedValue(execution);
    mocks.request.mockResolvedValue({ projectId: 1n, amount: 100_000n, vendorRef: execution.vendorRef, exists: true, approved: false, expired: false, executed: true });
    mocks.chain.mockResolvedValue({ chainId: 80002, vaultAddress, executor: { getAddress: async () => executorAddress, getEvidenceLock } });
    mocks.lookup.mockResolvedValue({ found: true, transferStatus: 'SUCCESS', rawPayload: successPayload() });
    const finalEvent = new Interface(EMERGENCY_VAULT_ABI).encodeEventLog('EmergencyFinalized', [4n, scenario === 'wrong-project' ? 2n : 1n, scenario === 'wrong-amount' ? 1n : 100_000n, execution.vendorRef, emergencyProviderTransactionId('txn-1')]);
    const lockEvent = new Interface(EMERGENCY_EXECUTOR_ABI).encodeEventLog('EvidenceLockOpened', [1n, 3n, 100_000n]);
    mocks.receipt.mockResolvedValueOnce(await mocks.receipt()).mockResolvedValueOnce({
      blockNumber: 100, getBlock: async () => ({ timestamp: 1_999_000_000 }),
      logs: [{ address: vaultAddress, ...finalEvent }, ...(scenario === 'missing-lock' ? [] : [{ address: executorAddress, ...lockEvent }])]
    });
    if (scenario === 'valid') {
      await confirmEmergencyFinalization('admin', 'business-1', '0xfinalized');
      expect(getEvidenceLock).toHaveBeenCalledWith(1n, 3n, { blockTag: 100 });
      expect(mocks.paid).toHaveBeenCalledWith('business-1', new Date(1_999_000_000_000), new Date(2_000_000_000_000));
    } else {
      await expect(confirmEmergencyFinalization('admin', 'business-1', '0xfinalized')).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
      expect(mocks.paid).not.toHaveBeenCalled();
    }
  });
});
