import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { bindEmergencyExecution, claimEmergencyPayout, claimEmergencyCancellation, confirmEmergencyCancellationRecord, findEmergencyExecution, findEmergencyExecutionsForReconciliation, updateEmergencyExecution, saveEmergencyFinalizationSubmission, clearFailedEmergencyFinalizationSubmission } from '../../models/emergencyExecutionModel';

let mongo: MongoMemoryServer;
const cancellation = { reason: 'Hủy trước khi gửi vì nhu cầu đã được đáp ứng.', reasonHash: `0x${'a'.repeat(64)}`, requestedBy: 'admin', requestedAt: new Date('2026-09-27T00:00:00Z') };

describe('CERF payout reconciliation persistence', () => {
  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri());
    await mongoose.model('EmergencyExecution').init();
  });
  afterAll(async () => { await mongoose.disconnect(); await mongo?.stop(); });
  beforeEach(async () => {
    await mongoose.model('EmergencyExecution').deleteMany({});
    await bindEmergencyExecution({ emergencyRequestId: 'cerf-1', chainId: 80002, vaultAddress: '0x1111111111111111111111111111111111111111', onChainRequestId: '1', vendorRef: 'vendor-ref', creationTransactionHash: '0xcreate' });
    await updateEmergencyExecution('cerf-1', { approvalTransactionHash: '0xapprove' });
  });

  it('hai worker cạnh tranh chỉ một worker được quyền POST lần đầu', async () => {
    const results = await Promise.all([claimEmergencyPayout('cerf-1'), claimEmergencyPayout('cerf-1')]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await findEmergencyExecution('cerf-1')).toMatchObject({ payoutStatus: 'PROCESSING', payoutStartedAt: expect.any(Date) });
  });
  it('giữ hash chốt đúng mã tiền đã chuyển; không ghi đè hoặc xóa hash của lần gửi khác', async () => {
    const first = `0x${'a'.repeat(64)}`; const second = `0x${'b'.repeat(64)}`;
    expect(await saveEmergencyFinalizationSubmission('cerf-1', 'txn-1', first)).toBe(false);
    await updateEmergencyExecution('cerf-1', { payoutStatus: 'SUCCESS', providerTransactionId: 'txn-1' });
    expect(await saveEmergencyFinalizationSubmission('cerf-1', 'wrong', first)).toBe(false);
    expect(await saveEmergencyFinalizationSubmission('cerf-1', 'txn-1', first)).toBe(true);
    expect(await saveEmergencyFinalizationSubmission('cerf-1', 'txn-1', first)).toBe(true);
    expect(await saveEmergencyFinalizationSubmission('cerf-1', 'txn-1', second)).toBe(false);
    expect(await clearFailedEmergencyFinalizationSubmission('cerf-1', second)).toBe(false);
    expect((await findEmergencyExecution('cerf-1'))?.finalizationSubmittedHash).toBe(first);
    expect(await clearFailedEmergencyFinalizationSubmission('cerf-1', first)).toBe(true);
    expect(await saveEmergencyFinalizationSubmission('cerf-1', 'txn-1', second)).toBe(true);
  });

  it('worker và hủy cạnh tranh chỉ một bên thắng, kể cả document cũ chưa có trường hủy', async () => {
    await mongoose.model('EmergencyExecution').updateOne({ emergencyRequestId: 'cerf-1' }, { $unset: { cancellation: '', cancelledTransactionHash: '' } });
    const results = await Promise.all([claimEmergencyPayout('cerf-1'), claimEmergencyCancellation('cerf-1', cancellation)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const record = await findEmergencyExecution('cerf-1');
    if (results[0]) expect(record?.cancellation).toBeUndefined();
    else expect(record).toMatchObject({ payoutStartedAt: null, payoutStatus: 'NOT_STARTED', cancellation });
  });

  it('ý định hủy cố định chặn mọi worker và không tự mở lại theo thời gian', async () => {
    expect(await claimEmergencyCancellation('cerf-1', cancellation)).toBe(true);
    expect(await claimEmergencyCancellation('cerf-1', { ...cancellation, reason: 'Lý do khác không được ghi đè.' })).toBe(false);
    expect(await claimEmergencyPayout('cerf-1')).toBe(false);
    expect(await confirmEmergencyCancellationRecord('cerf-1', 'wrong-reason', '0xcancel')).toBe(false);
    expect(await confirmEmergencyCancellationRecord('cerf-1', cancellation.reasonHash, '0xcancel')).toBe(true);
    expect(await confirmEmergencyCancellationRecord('cerf-1', cancellation.reasonHash, '0xcancel')).toBe(true);
    expect(await confirmEmergencyCancellationRecord('cerf-1', cancellation.reasonHash, '0xother')).toBe(false);
    expect(await claimEmergencyPayout('cerf-1')).toBe(false);
    expect(await findEmergencyExecutionsForReconciliation()).toEqual([]);
  });

  it.each(['PROCESSING', 'FAILED', 'SUCCESS'] as const)('sau claim trạng thái %s không thể mở hủy', async payoutStatus => {
    await claimEmergencyPayout('cerf-1');
    await updateEmergencyExecution('cerf-1', { payoutStatus });
    expect(await claimEmergencyCancellation('cerf-1', cancellation)).toBe(false);
    expect(await claimEmergencyPayout('cerf-1')).toBe(false);
  });

  it('provider báo SUCCESS bất thường trong khi giữ khóa thì không xác nhận hủy được', async () => {
    await claimEmergencyCancellation('cerf-1', cancellation);
    await updateEmergencyExecution('cerf-1', { payoutStatus: 'SUCCESS', providerTransactionId: 'bank-1' });
    expect(await confirmEmergencyCancellationRecord('cerf-1', cancellation.reasonHash, '0xcancel')).toBe(false);
    expect(await claimEmergencyPayout('cerf-1')).toBe(false);
  });

  it('FAILED vẫn được GET đối soát lại; finalized đã chốt được loại khỏi hàng đợi', async () => {
    await updateEmergencyExecution('cerf-1', { payoutStatus: 'FAILED' });
    expect((await findEmergencyExecutionsForReconciliation()).map(item => item.emergencyRequestId)).toEqual(['cerf-1']);
    await updateEmergencyExecution('cerf-1', { payoutStatus: 'SUCCESS', providerTransactionId: 'txn-1', finalizedTransactionHash: '0xfinal' });
    expect(await findEmergencyExecutionsForReconciliation()).toEqual([]);
  });

  it('SUCCESS không bị các phản hồi PROCESSING/FAILED đến muộn hạ trạng thái', async () => {
    await updateEmergencyExecution('cerf-1', { payoutStatus: 'SUCCESS', providerTransactionId: 'txn-1' });
    await Promise.all([updateEmergencyExecution('cerf-1', { payoutStatus: 'FAILED' }), updateEmergencyExecution('cerf-1', { payoutStatus: 'PROCESSING' })]);
    expect(await findEmergencyExecution('cerf-1')).toMatchObject({ payoutStatus: 'SUCCESS', providerTransactionId: 'txn-1' });
  });

  it('không thay mã ngân hàng của khoản SUCCESS và cho phép retry đúng mã', async () => {
    await updateEmergencyExecution('cerf-1', { payoutStatus: 'SUCCESS', providerTransactionId: 'txn-1' });
    await expect(updateEmergencyExecution('cerf-1', { payoutStatus: 'SUCCESS', providerTransactionId: 'txn-2' })).rejects.toThrow('mã ngân hàng khác');
    await expect(updateEmergencyExecution('cerf-1', { payoutStatus: 'SUCCESS', providerTransactionId: 'txn-1' })).resolves.toBeUndefined();
    expect((await findEmergencyExecution('cerf-1'))?.providerTransactionId).toBe('txn-1');
  });
});
