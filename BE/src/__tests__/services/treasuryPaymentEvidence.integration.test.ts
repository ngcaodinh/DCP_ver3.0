import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { TreasuryPaymentEvidenceModel } from '../../models/treasuryPaymentEvidenceModel';
import { retainTreasuryPaymentEvidence } from '../../services/treasuryPaymentEvidence.service';
import { verifyRequiredTreasuryPaymentIndexes } from '../../config/treasuryPaymentIndexes';
import { TreasuryReconciliationSnapshotModel } from '../../models/treasuryReconciliationSnapshotModel';
import { OperatingFundingModel } from '../../models/operatingFundingModel';
import { TreasuryIncomingCheckpointModel, TreasuryIncomingCheckpointPageModel,
  TreasuryPayoutCheckpointPageModel, TreasuryPayoutSeenSourceModel } from '../../models/treasuryReconciliationCheckpointModel';
let mongo: MongoMemoryServer;
const key = 'treasury-source-proof-local-test';

/** Chứng từ HMAC thật cho nguồn nội bộ, tách input nguồn khỏi payload ngân hàng. */
function source(changes: Record<string, unknown> = {}) {
  const data = { orderCode: 12345, amount: 100000, code: '00', currency: 'VND', accountNumber: '00112233', reference: 'BANK-1', ...changes };
  const canonical = Object.entries(data).sort(([left], [right]) => left.localeCompare(right)).map(([name, value]) => `${name}=${String(value)}`).join('&');
  return { flow: 'ACCOUNT_DEPOSIT' as const, sourceId: 'deposit-1', orderCode: '12345', amountVnd: 100000,
    data, signature: createHmac('sha256', key).update(canonical).digest('hex') };
}

describe('G4 sổ chứng từ chung chống tính một nguồn hai lần', () => {
  beforeAll(async () => {
    mongo = await MongoMemoryServer.create(); await mongoose.connect(mongo.getUri());
    await Promise.all([TreasuryPaymentEvidenceModel.init(), OperatingFundingModel.init()]);
    vi.stubEnv('PAYOS_CHECKSUM_KEY', key); vi.stubEnv('PAYOS_TREASURY_ACCOUNT_NUMBER', '00112233');
  });
  afterAll(async () => { vi.unstubAllEnvs(); await mongoose.disconnect(); await mongo.stop(); });
  beforeEach(async () => { await TreasuryPaymentEvidenceModel.deleteMany({}); });

  it('retry đồng thời chỉ giữ một chứng từ, bản ký không xuất theo truy vấn mặc định', async () => {
    const input = source(); await Promise.all([retainTreasuryPaymentEvidence(input), retainTreasuryPaymentEvidence(input)]);
    expect(await TreasuryPaymentEvidenceModel.countDocuments()).toBe(1);
    expect(await TreasuryPaymentEvidenceModel.findOne({}).lean()).toMatchObject({ amountVnd: '100000', flow: 'ACCOUNT_DEPOSIT', orderCode: '12345' });
    expect(await TreasuryPaymentEvidenceModel.findOne({}).lean()).not.toHaveProperty('proof');
    expect(await TreasuryPaymentEvidenceModel.findOne({}).select('+proof').lean()).toMatchObject({ proof: { data: input.data, signature: input.signature } });
  });

  it('một giao dịch ngân hàng không thuộc đồng thời nguồn DAO và tiền dự án', async () => {
    const first = source(); const second = { ...source({ orderCode: 67890 }), orderCode: '67890', flow: 'DAO_FUNDING' as const, sourceId: 'funding-1' };
    const results = await Promise.allSettled([retainTreasuryPaymentEvidence(first), retainTreasuryPaymentEvidence(second)]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
    expect(await TreasuryPaymentEvidenceModel.countDocuments()).toBe(1);
  });

  it.each(['order', 'source', 'content'])('trùng %s với chứng từ khác không ghi đè bản gốc', async conflict => {
    const first = source(); await retainTreasuryPaymentEvidence(first);
    const second = conflict === 'order' ? { ...source({ reference: 'BANK-2' }), sourceId: 'deposit-2' }
      : conflict === 'source' ? { ...source({ orderCode: 67890, reference: 'BANK-2' }), orderCode: '67890' }
      : source({ description: 'nội dung bổ sung' });
    await expect(retainTreasuryPaymentEvidence(second)).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(await TreasuryPaymentEvidenceModel.countDocuments()).toBe(1);
    expect(await TreasuryPaymentEvidenceModel.findOne({}).select('+proof').lean()).toMatchObject({ proof: { data: first.data } });
  });

  it.each([{ amount: 99999 }, { orderCode: 999 }, { amount: 100000.5 }, { currency: 'USD' }, { reference: '' }, { accountNumber: 'other' }, { code: '01', status: 'PAID' }])('chứng từ sai %j không vào sổ', async changes => {
    await expect(retainTreasuryPaymentEvidence(source(changes))).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
    expect(await TreasuryPaymentEvidenceModel.countDocuments()).toBe(0);
  });

  it('HMAC không hợp lệ không ghi nguồn dù mọi trường đều đúng', async () => {
    await expect(retainTreasuryPaymentEvidence({ ...source(), signature: '0'.repeat(64) })).rejects.toMatchObject({ errorCode: 'INVALID_SIGNATURE' });
    expect(await TreasuryPaymentEvidenceModel.countDocuments()).toBe(0);
  });
  it.each(['missing_source', 'missing_order', 'missing_owner', 'partial', 'sparse', 'ttl'])('production không nhận callback khi index %s không an toàn', async failure => {
    const nodeEnvironment = process.env.NODE_ENV; process.env.NODE_ENV = 'production';
    const indexName = failure === 'missing_order' ? 'orderCode_1' : failure === 'missing_owner' ? 'flow_1_sourceId_1' : 'sourceKey_1';
    try {
      await expect(verifyRequiredTreasuryPaymentIndexes()).resolves.toBeUndefined();
      if (failure === 'ttl') await TreasuryPaymentEvidenceModel.collection.createIndex({ receivedAt: 1 }, { expireAfterSeconds: 3600, name: 'invalid_ttl' });
      else {
        await TreasuryPaymentEvidenceModel.collection.dropIndex(indexName);
        if (failure === 'partial') await TreasuryPaymentEvidenceModel.collection.createIndex({ sourceKey: 1 }, { unique: true, partialFilterExpression: { flow: 'ACCOUNT_DEPOSIT' }, name: 'invalid_partial' });
        if (failure === 'sparse') await TreasuryPaymentEvidenceModel.collection.createIndex({ sourceKey: 1 }, { unique: true, sparse: true, name: 'invalid_sparse' });
      }
      await expect(verifyRequiredTreasuryPaymentIndexes()).rejects.toThrow('Index sổ chứng từ');
    } finally {
      if (failure === 'ttl' || failure === 'partial' || failure === 'sparse') await TreasuryPaymentEvidenceModel.collection.dropIndex(`invalid_${failure}`);
      await TreasuryPaymentEvidenceModel.createIndexes();
      if (nodeEnvironment === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = nodeEnvironment;
    }
  });
  it('worker cần unique scopeKey trước startup để hai job không chèn hai bản đọc cùng phạm vi', async () => {
    const originalEnvironment = process.env.NODE_ENV;
    const originalFlag = process.env.ENABLE_TREASURY_RECONCILIATION_WORKER;
    process.env.NODE_ENV = 'production'; process.env.ENABLE_TREASURY_RECONCILIATION_WORKER = 'true';
    try {
      await Promise.all([TreasuryReconciliationSnapshotModel.init(), TreasuryIncomingCheckpointModel.init(), TreasuryIncomingCheckpointPageModel.init(),
        TreasuryPayoutCheckpointPageModel.init(), TreasuryPayoutSeenSourceModel.init()]);
      await expect(verifyRequiredTreasuryPaymentIndexes()).resolves.toBeUndefined();
      await TreasuryReconciliationSnapshotModel.collection.dropIndex('scopeKey_1');
      await expect(verifyRequiredTreasuryPaymentIndexes()).rejects.toThrow('Index sổ chứng từ');
    } finally {
      await TreasuryReconciliationSnapshotModel.createIndexes();
      if (originalEnvironment === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = originalEnvironment;
      if (originalFlag === undefined) delete process.env.ENABLE_TREASURY_RECONCILIATION_WORKER; else process.env.ENABLE_TREASURY_RECONCILIATION_WORKER = originalFlag;
    }
  });

  it.each(['funding', 'order', 'source', 'partial', 'ttl'])('nguồn kinh phí cần index %s đúng trước khi nhận tiền', async failure => {
    const originalEnvironment = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      await expect(verifyRequiredTreasuryPaymentIndexes()).resolves.toBeUndefined();
      if (failure === 'ttl') await OperatingFundingModel.collection.createIndex({ createdAt: 1 }, { expireAfterSeconds: 3600, name: 'invalid_ttl' });
      else {
        const indexName = failure === 'funding' ? 'fundingId_1' : failure === 'order' ? 'orderCode_1' : 'bankTransactionKey_1';
        await OperatingFundingModel.collection.dropIndex(indexName);
        if (failure === 'partial') await OperatingFundingModel.collection.createIndex({ bankTransactionKey: 1 }, {
          unique: true, partialFilterExpression: { ownerKind: 'SYSTEM' }, name: 'invalid_partial'
        });
      }
      await expect(verifyRequiredTreasuryPaymentIndexes()).rejects.toThrow('nguồn kinh phí');
    } finally {
      if (failure === 'ttl' || failure === 'partial') await OperatingFundingModel.collection.dropIndex(`invalid_${failure}`);
      await OperatingFundingModel.createIndexes();
      if (originalEnvironment === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = originalEnvironment;
    }
  });
});
