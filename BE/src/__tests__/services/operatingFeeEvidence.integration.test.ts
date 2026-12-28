import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import {
  OperatingFeeEvidenceModel,
  OperatingFeeLedgerAccountModel,
  OperatingFeeLedgerEntryModel
} from '../../models/operatingFeeEvidenceModel';
import { recordVerifiedOperatingFeeEvidence, type VerifiedOperatingFeeEvidenceInput } from '../../services/operatingFeeEvidence.service';
import { DisbursementMongoModel } from '../../models/disbursementModel';
import { EmergencyDisbursementMongoModel } from '../../models/emergencyDisbursementModel';
import { EMERGENCY_EXECUTION_COLLECTION, bindEmergencyExecution, updateEmergencyExecution, claimEmergencyPayout } from '../../models/emergencyExecutionModel';
import { EMERGENCY_VENDOR_COLLECTION, createEmergencyVendor } from '../../models/emergencyVendorModel';
import { emergencyVendorCommitment } from '../../utils/emergencyEvidenceCommitment';
import { FEE_TEST_ACCOUNT_HASH, FEE_TEST_TREASURY_ACCOUNT, seedOperatingFeeRequest, operatingFeePayoutSnapshot } from '../fixtures/operatingFeeRequest';

const mocks = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock('../../services/payosService', async original => ({
  ...await original<typeof import('../../services/payosService')>(), getPayosTransferStatusByReferenceId: mocks.lookup
}));

let mongo: MongoMemoryReplSet;

/** Tạo evidence adapter giả lập; không coi chữ ký fixture là chứng từ ngân hàng thật. */
function evidence(overrides: Partial<VerifiedOperatingFeeEvidenceInput> = {}): VerifiedOperatingFeeEvidenceInput {
  return {
    evidenceId: 'fee-settled-1',
    disbursementRequestId: 'request-1',
    providerTransferId: 'provider-transfer-1',
    sourceReference: 'provider-fee-1',
    event: 'FEE_SETTLED',
    approvedAmountVnd: '1000000',
    actualFeeVnd: '2001',
    refundVnd: '0',
    evidenceHash: 'hash-1',
    occurredAt: new Date('2026-10-05T00:00:00.000Z'),
    proof: { data: { provider: 'test', reference: 'provider-fee-1' }, signature: 'verified-by-adapter' },
    organizationOwnerId: 'org-1',
    organizationTreasuryAccountHash: FEE_TEST_ACCOUNT_HASH,
    systemTreasuryAccountHash: FEE_TEST_ACCOUNT_HASH,
    ...overrides
  };
}

describe('sổ phí vận hành kiểm binding hồ sơ và giao dịch gốc', () => {
  beforeAll(async () => {
    mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(mongo.getUri());
    await Promise.all([
      OperatingFeeEvidenceModel.init(),
      OperatingFeeLedgerAccountModel.init(),
      OperatingFeeLedgerEntryModel.init(), DisbursementMongoModel.init(), EmergencyDisbursementMongoModel.init(),
      mongoose.model('EmergencyExecution').init(), mongoose.model('EmergencyVendor').init()
    ]);
  });

  beforeEach(async () => {
    vi.resetAllMocks();
    vi.stubEnv('PAYOS_TREASURY_ACCOUNT_NUMBER', FEE_TEST_TREASURY_ACCOUNT);
    mocks.lookup.mockResolvedValue(operatingFeePayoutSnapshot());
    await Promise.all([
      OperatingFeeEvidenceModel.deleteMany({}),
      OperatingFeeLedgerAccountModel.deleteMany({}),
      OperatingFeeLedgerEntryModel.deleteMany({}), DisbursementMongoModel.deleteMany({}), EmergencyDisbursementMongoModel.deleteMany({}),
      mongoose.connection.collection(EMERGENCY_EXECUTION_COLLECTION).deleteMany({}), mongoose.connection.collection(EMERGENCY_VENDOR_COLLECTION).deleteMany({})
    ]);
    await seedOperatingFeeRequest();
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await mongoose.disconnect();
    await mongo.stop();
  });

  it('ghi phí thu một lần, tách đúng hai owner và ẩn proof khỏi truy vấn mặc định', async () => {
    const result = await recordVerifiedOperatingFeeEvidence(evidence());
    expect(result).toMatchObject({ organizationAmountVnd: '1000', systemAmountVnd: '1001', direction: 'DEBIT', idempotent: false });
    expect(await OperatingFeeEvidenceModel.countDocuments()).toBe(1);
    expect(await OperatingFeeLedgerAccountModel.find({}).sort({ ownerKind: 1 }).lean()).toMatchObject([
      { ownerKind: 'ORGANIZATION', ownerId: 'org-1', chargedVnd: '1000', refundedVnd: '0' },
      { ownerKind: 'SYSTEM', ownerId: 'SYSTEM', chargedVnd: '1001', refundedVnd: '0' }
    ]);
    expect(await OperatingFeeLedgerEntryModel.countDocuments({ direction: 'DEBIT' })).toBe(2);
    expect(await OperatingFeeEvidenceModel.findOne({}).lean()).not.toHaveProperty('proof');
  });

  it('giữ unique source/evidence/owner-entry và không đặt TTL cho sổ phí', async () => {
    const indexes = await Promise.all([
      OperatingFeeEvidenceModel.collection.indexes(),
      OperatingFeeLedgerAccountModel.collection.indexes(),
      OperatingFeeLedgerEntryModel.collection.indexes()
    ]);
    expect(indexes[0]).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: { evidenceId: 1 }, unique: true }),
      expect.objectContaining({ key: { sourceReference: 1 }, unique: true }),
      expect.objectContaining({ key: { disbursementRequestId: 1, event: 1 }, unique: true, partialFilterExpression: { event: 'FEE_SETTLED' } })
    ]));
    expect(indexes[1]).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: { disbursementRequestId: 1, ownerKind: 1 }, unique: true })
    ]));
    expect(indexes[2]).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: { entryId: 1 }, unique: true }),
      expect.objectContaining({ key: { evidenceId: 1, ownerKind: 1 }, unique: true })
    ]));
    expect(indexes.flat().every(index => index.expireAfterSeconds === undefined)).toBe(true);
  });

  it('retry cùng sourceReference không ghi trùng và trả kết quả idempotent', async () => {
    const input = evidence();
    await recordVerifiedOperatingFeeEvidence(input);
    const retry = await recordVerifiedOperatingFeeEvidence(input);
    expect(retry).toMatchObject({ evidenceId: input.evidenceId, organizationAmountVnd: '1000', systemAmountVnd: '1001', idempotent: true });
    expect(await OperatingFeeEvidenceModel.countDocuments()).toBe(1);
    expect(await OperatingFeeLedgerEntryModel.countDocuments()).toBe(2);
  });

  it('retry cùng sourceReference nhưng đổi owner không được coi là idempotent', async () => {
    const input = evidence();
    await recordVerifiedOperatingFeeEvidence(input);
    await expect(recordVerifiedOperatingFeeEvidence({ ...input, organizationOwnerId: 'org-other' }))
      .rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(await OperatingFeeLedgerAccountModel.countDocuments({ ownerId: 'org-other' })).toBe(0);
  });

  it('retry đồng thời cùng evidence không tạo hai settlement', async () => {
    const results = await Promise.allSettled([
      recordVerifiedOperatingFeeEvidence(evidence()),
      recordVerifiedOperatingFeeEvidence(evidence())
    ]);
    expect(results.every(result => result.status === 'fulfilled')).toBe(true);
    expect(await OperatingFeeEvidenceModel.countDocuments()).toBe(1);
    expect(await OperatingFeeLedgerAccountModel.countDocuments()).toBe(2);
    expect(await OperatingFeeLedgerEntryModel.countDocuments()).toBe(2);
  });

  it('cho phép chứng từ hoàn dùng cùng provider transfer nhưng sourceReference riêng', async () => {
    await recordVerifiedOperatingFeeEvidence(evidence());
    const firstRefund = await recordVerifiedOperatingFeeEvidence(evidence({
      evidenceId: 'fee-refund-1', sourceReference: 'provider-refund-1', event: 'FEE_REFUNDED', refundVnd: '1'
    }));
    const secondRefund = await recordVerifiedOperatingFeeEvidence(evidence({
      evidenceId: 'fee-refund-2', sourceReference: 'provider-refund-2', event: 'FEE_REFUNDED', refundVnd: '2000'
    }));
    expect(firstRefund).toMatchObject({ organizationAmountVnd: '0', systemAmountVnd: '1', direction: 'CREDIT' });
    expect(secondRefund).toMatchObject({ organizationAmountVnd: '1000', systemAmountVnd: '1000', direction: 'CREDIT' });
    expect(await OperatingFeeLedgerAccountModel.find({}).sort({ ownerKind: 1 }).lean()).toMatchObject([
      { ownerKind: 'ORGANIZATION', chargedVnd: '1000', refundedVnd: '1000' },
      { ownerKind: 'SYSTEM', chargedVnd: '1001', refundedVnd: '1001' }
    ]);
  });

  it('rollback toàn bộ chứng từ hoàn khi vượt phí còn lại', async () => {
    await recordVerifiedOperatingFeeEvidence(evidence());
    await recordVerifiedOperatingFeeEvidence(evidence({ evidenceId: 'fee-refund-1', sourceReference: 'provider-refund-1', event: 'FEE_REFUNDED', refundVnd: '2001' }));
    await expect(recordVerifiedOperatingFeeEvidence(evidence({
      evidenceId: 'fee-refund-2', sourceReference: 'provider-refund-2', event: 'FEE_REFUNDED', refundVnd: '1'
    }))).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(await OperatingFeeEvidenceModel.countDocuments()).toBe(2);
    expect(await OperatingFeeLedgerEntryModel.countDocuments()).toBe(4);
  });

  it('cạnh tranh hai khoản hoàn không thể hoàn vượt tổng phí', async () => {
    await recordVerifiedOperatingFeeEvidence(evidence());
    const results = await Promise.allSettled([
      recordVerifiedOperatingFeeEvidence(evidence({ evidenceId: 'fee-refund-1', sourceReference: 'provider-refund-1', event: 'FEE_REFUNDED', refundVnd: '1500' })),
      recordVerifiedOperatingFeeEvidence(evidence({ evidenceId: 'fee-refund-2', sourceReference: 'provider-refund-2', event: 'FEE_REFUNDED', refundVnd: '1500' }))
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
    const accounts = await OperatingFeeLedgerAccountModel.find({}).lean();
    expect(BigInt(accounts[0].refundedVnd) + BigInt(accounts[1].refundedVnd)).toBe(1500n);
  });

  it('không ghi hoàn trước khi có chứng từ thu gốc', async () => {
    await expect(recordVerifiedOperatingFeeEvidence(evidence({
      event: 'FEE_REFUNDED', evidenceId: 'fee-refund-1', sourceReference: 'provider-refund-1', refundVnd: '1'
    }))).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(await OperatingFeeEvidenceModel.countDocuments()).toBe(0);
    expect(await OperatingFeeLedgerAccountModel.countDocuments()).toBe(0);
  });

  it('không cho refund đổi owner hoặc phí gốc', async () => {
    await recordVerifiedOperatingFeeEvidence(evidence());
    await expect(recordVerifiedOperatingFeeEvidence(evidence({
      event: 'FEE_REFUNDED', evidenceId: 'fee-refund-owner', sourceReference: 'provider-refund-owner', refundVnd: '1', organizationOwnerId: 'org-other'
    }))).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    await expect(recordVerifiedOperatingFeeEvidence(evidence({
      event: 'FEE_REFUNDED', evidenceId: 'fee-refund-fee', sourceReference: 'provider-refund-fee', refundVnd: '1', actualFeeVnd: '2000'
    }))).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(await OperatingFeeEvidenceModel.countDocuments()).toBe(1);
  });

  it('từ chối sourceReference đổi nội dung hoặc đổi khoản giải ngân', async () => {
    await recordVerifiedOperatingFeeEvidence(evidence());
    await expect(recordVerifiedOperatingFeeEvidence(evidence({ evidenceId: 'other', actualFeeVnd: '2000' }))).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    await expect(recordVerifiedOperatingFeeEvidence(evidence({ evidenceId: 'fee-settled-1', sourceReference: 'other-source', disbursementRequestId: 'request-2' }))).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(await OperatingFeeEvidenceModel.countDocuments()).toBe(1);
  });

  it('từ chối settlement thứ hai của cùng khoản khi source khác', async () => {
    await recordVerifiedOperatingFeeEvidence(evidence());
    await expect(recordVerifiedOperatingFeeEvidence(evidence({
      evidenceId: 'fee-settled-2', sourceReference: 'provider-fee-2'
    }))).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(await OperatingFeeEvidenceModel.countDocuments()).toBe(1);
  });

  it.each([
    { approvedAmountVnd: '0' },
    { actualFeeVnd: '2.5' },
    { refundVnd: '0', event: 'FEE_REFUNDED' as const },
    { sourceReference: '' }
  ])('từ chối evidence chưa chuẩn hóa %j trước transaction', async changes => {
    await expect(recordVerifiedOperatingFeeEvidence(evidence(changes))).rejects.toMatchObject({ errorCode: 'VALIDATION_ERROR' });
    expect(await OperatingFeeEvidenceModel.countDocuments()).toBe(0);
  });

  it.each([
    { disbursementRequestId: 'missing' }, { organizationOwnerId: 'other-org' }, { approvedAmountVnd: '999999' },
    { organizationTreasuryAccountHash: 'other-account' }, { systemTreasuryAccountHash: 'other-account' }
  ])('không ghi sổ khi lần đầu nhận sai binding %j', async changes => {
    await expect(recordVerifiedOperatingFeeEvidence(evidence(changes))).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(mocks.lookup).not.toHaveBeenCalled();
    expect(await OperatingFeeEvidenceModel.countDocuments()).toBe(0);
    expect(await OperatingFeeLedgerEntryModel.countDocuments()).toBe(0);
  });

  it.each([
    { id: 'other-transaction' }, { referenceId: 'other-request' }, { amount: 999_999 },
    { toBin: '970436' }, { toAccountNumber: 'other-vendor' }
  ])('không tin riêng nhãn SUCCESS khi tuple provider sai %j', async changes => {
    mocks.lookup.mockResolvedValue(operatingFeePayoutSnapshot('request-1', 'provider-transfer-1', changes));
    await expect(recordVerifiedOperatingFeeEvidence(evidence())).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
    expect(await OperatingFeeEvidenceModel.countDocuments()).toBe(0);
  });

  it('không dùng mã payout tổng hợp thay mã giao dịch người nhận', async () => {
    await expect(recordVerifiedOperatingFeeEvidence(evidence({ providerTransferId: 'payout-envelope-id' }))).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
    expect(await OperatingFeeLedgerEntryModel.countDocuments()).toBe(0);
  });

  it('thiếu kết quả hoặc lỗi GET giữ nguyên sổ, không coi phí bằng không', async () => {
    mocks.lookup.mockResolvedValueOnce({ found: false }).mockRejectedValueOnce(new Error('test timeout'));
    await expect(recordVerifiedOperatingFeeEvidence(evidence({ actualFeeVnd: '0' }))).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
    await expect(recordVerifiedOperatingFeeEvidence(evidence())).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
    expect(await OperatingFeeLedgerAccountModel.countDocuments()).toBe(0);
  });

  it('không ghi phí từ hồ sơ chưa có ý định chi', async () => {
    await DisbursementMongoModel.updateOne({ requestId: 'request-1' }, { $set: { transferIdempotencyKey: null, payosTransferAttemptCount: 0 } });
    await expect(recordVerifiedOperatingFeeEvidence(evidence())).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(mocks.lookup).not.toHaveBeenCalled();
  });

  it.each(['PENDING', 'REJECTED', 'CANCELLED'])('không ghi phí từ request thường ở trạng thái %s', async status => {
    await DisbursementMongoModel.updateOne({ requestId: 'request-1' }, { $set: { status } });
    await expect(recordVerifiedOperatingFeeEvidence(evidence())).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(mocks.lookup).not.toHaveBeenCalled();
    expect(await OperatingFeeEvidenceModel.countDocuments()).toBe(0);
  });

  it('kiểm lại hồ sơ khi chủ tiền thay đổi trong lúc chờ GET provider', async () => {
    mocks.lookup.mockImplementationOnce(async () => {
      await DisbursementMongoModel.updateOne({ requestId: 'request-1' }, { $set: { organizationId: 'changed-owner' } });
      return operatingFeePayoutSnapshot();
    });
    await expect(recordVerifiedOperatingFeeEvidence(evidence())).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(await OperatingFeeEvidenceModel.countDocuments()).toBe(0);
    expect(await OperatingFeeLedgerAccountModel.countDocuments()).toBe(0);
  });

  it('lệnh FAILED vẫn có thể có phí thực do adapter xác minh, không suy ra phí bằng không', async () => {
    mocks.lookup.mockResolvedValue(operatingFeePayoutSnapshot('request-1', 'provider-transfer-1', { state: 'FAILED' }));
    await expect(recordVerifiedOperatingFeeEvidence(evidence())).resolves.toMatchObject({ organizationAmountVnd: '1000', systemAmountVnd: '1001' });
  });

  it('CERF dùng owner từ hồ sơ, commitment vendor và reference có tiền tố CERF', async () => {
    await DisbursementMongoModel.deleteMany({});
    const vendor = await createEmergencyVendor({ vendorId: 'vendor-1', legalName: 'TEST', taxIdentificationNumber: 'TEST-TAX',
      bankCode: '970422', bankAccountNumber: 'test-vendor-account', accountHolderName: 'TEST VENDOR', vendorType: 'HOSPITAL',
      verifiedBy: 'regulator', verifiedAt: new Date('2026-01-01'), isActive: true });
    await EmergencyDisbursementMongoModel.create({ emergencyRequestId: 'request-1', projectId: '1', createdBy: 'org-1', vendorId: vendor.vendorId,
      amount: 1_000_000, timeCriticalAt: new Date('2026-10-05T12:00:00Z'), timeCriticalBasis: 'test emergency', category: 'MEDICAL_EMERGENCY',
      vndmsAttestationId: 'attestation', vndmsPublicationUrl: 'https://example.test/report', vndmsEvidenceCid: 'cid', vndmsAttachedBy: 'regulator',
      gdacsEvidence: { eventType: 'FL', eventId: 'event', episodeId: 'episode' }, status: 'APPROVED' });
    await bindEmergencyExecution({ emergencyRequestId: 'request-1', chainId: 80002, vaultAddress: '0x1111111111111111111111111111111111111111',
      onChainRequestId: '1', vendorRef: emergencyVendorCommitment('request-1', vendor), creationTransactionHash: 'test-create' });
    await updateEmergencyExecution('request-1', { approvalTransactionHash: 'test-approval' });
    await claimEmergencyPayout('request-1');
    mocks.lookup.mockResolvedValue(operatingFeePayoutSnapshot('CERF-request-1'));
    await expect(recordVerifiedOperatingFeeEvidence(evidence())).resolves.toMatchObject({ direction: 'DEBIT' });
    expect(mocks.lookup).toHaveBeenCalledWith('CERF-request-1');
    // Cùng ID ở hai collection không được tự chọn một luồng để ghi phí.
    await seedOperatingFeeRequest();
    await expect(recordVerifiedOperatingFeeEvidence(evidence())).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    await DisbursementMongoModel.deleteMany({});
    await mongoose.connection.collection(EMERGENCY_VENDOR_COLLECTION).updateOne({ vendorId: vendor.vendorId }, { $set: { bankAccountNumber: 'changed-account' } });
    await expect(recordVerifiedOperatingFeeEvidence(evidence({ event: 'FEE_REFUNDED', refundVnd: '1', evidenceId: 'refund', sourceReference: 'refund' }))).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(await OperatingFeeEvidenceModel.countDocuments()).toBe(1);
  });

  it('CERF đã hủy không được dùng để ghi evidence dù execution còn tồn tại', async () => {
    await DisbursementMongoModel.deleteMany({});
    const vendor = await createEmergencyVendor({ vendorId: 'cancelled-vendor', legalName: 'TEST', taxIdentificationNumber: 'CANCELLED-TAX',
      bankCode: '970422', bankAccountNumber: 'test-vendor-account', accountHolderName: 'TEST VENDOR', vendorType: 'HOSPITAL',
      verifiedBy: 'regulator', verifiedAt: new Date('2026-01-01'), isActive: true });
    await EmergencyDisbursementMongoModel.create({ emergencyRequestId: 'request-1', projectId: '1', createdBy: 'org-1', vendorId: vendor.vendorId,
      amount: 1_000_000, timeCriticalAt: new Date('2026-10-05T12:00:00Z'), timeCriticalBasis: 'test emergency', category: 'MEDICAL_EMERGENCY',
      vndmsAttestationId: 'cancelled-attestation', vndmsPublicationUrl: 'https://example.test/report', vndmsEvidenceCid: 'cid', vndmsAttachedBy: 'regulator',
      gdacsEvidence: { eventType: 'FL', eventId: 'event', episodeId: 'episode' }, status: 'CANCELLED' });
    await bindEmergencyExecution({ emergencyRequestId: 'request-1', chainId: 80002, vaultAddress: '0x1111111111111111111111111111111111111111',
      onChainRequestId: '1', vendorRef: emergencyVendorCommitment('request-1', vendor), creationTransactionHash: 'cancelled-create' });
    await updateEmergencyExecution('request-1', { approvalTransactionHash: 'cancelled-approval' });
    await claimEmergencyPayout('request-1');
    mocks.lookup.mockResolvedValue(operatingFeePayoutSnapshot('CERF-request-1'));
    await expect(recordVerifiedOperatingFeeEvidence(evidence())).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(mocks.lookup).not.toHaveBeenCalled();
  });

  it('refund không được đổi mã giao dịch gốc dù GET hiện tại trả mã mới', async () => {
    await recordVerifiedOperatingFeeEvidence(evidence());
    mocks.lookup.mockResolvedValue(operatingFeePayoutSnapshot('request-1', 'replacement-transfer'));
    await expect(recordVerifiedOperatingFeeEvidence(evidence({ event: 'FEE_REFUNDED', refundVnd: '1', evidenceId: 'refund',
      sourceReference: 'refund', providerTransferId: 'replacement-transfer' }))).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(await OperatingFeeEvidenceModel.countDocuments()).toBe(1);
    expect(await OperatingFeeLedgerEntryModel.countDocuments()).toBe(2);
    expect(await OperatingFeeLedgerAccountModel.countDocuments({ refundedVnd: '0' })).toBe(2);
  });

  it('cấu hình tài khoản thay đổi trong lúc GET thì không ghi sổ theo cấu hình cũ', async () => {
    mocks.lookup.mockImplementationOnce(async () => {
      vi.stubEnv('PAYOS_TREASURY_ACCOUNT_NUMBER', 'changed-treasury');
      return operatingFeePayoutSnapshot();
    });
    await expect(recordVerifiedOperatingFeeEvidence(evidence())).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(await OperatingFeeLedgerEntryModel.countDocuments()).toBe(0);
  });

  it('thiếu cấu hình tài khoản nguồn thì từ chối trước GET và không ghi sổ', async () => {
    vi.stubEnv('PAYOS_TREASURY_ACCOUNT_NUMBER', '');
    await expect(recordVerifiedOperatingFeeEvidence(evidence())).rejects.toMatchObject({ errorCode: 'SIGNING_UNAVAILABLE' });
    expect(mocks.lookup).not.toHaveBeenCalled();
    expect(await OperatingFeeEvidenceModel.countDocuments()).toBe(0);
  });
});
