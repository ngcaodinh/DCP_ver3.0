import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { DisbursementMongoModel, findDisbursementsForTransferReconciliation, updateDisbursementByRequestIdWithCondition } from '../../models/disbursementModel';

describe('trang đối soát chi thường không bỏ quên lỗi chốt', () => {
  let mongo: MongoMemoryServer;
  beforeAll(async () => { mongo = await MongoMemoryServer.create(); await mongoose.connect(mongo.getUri()); });
  afterAll(async () => { await mongoose.disconnect(); await mongo?.stop(); });
  beforeEach(async () => { await DisbursementMongoModel.deleteMany({}); });
  it('CAS hash chốt nhận dữ liệu legacy thiếu field, không để claim cũ ghi đè hoặc xóa hash mới', async () => {
    await DisbursementMongoModel.collection.insertOne({ requestId: 'pending', status: 'APPROVED', finalizeClaimId: 'owner', transferIdempotencyKey: 'key' });
    const condition = { status: { $in: ['APPROVED', 'EXECUTING'] }, finalizeClaimId: 'owner', transferIdempotencyKey: 'key', finalizeSubmittedTransactionHash: null };
    expect(await updateDisbursementByRequestIdWithCondition('pending', { ...condition, finalizeClaimId: 'old' }, { finalizeSubmittedTransactionHash: 'old-hash' })).toBeNull();
    const writers = await Promise.all(['hash-a', 'hash-b'].map(hash => updateDisbursementByRequestIdWithCondition('pending', condition, { finalizeSubmittedTransactionHash: hash })));
    const winner = writers.filter(Boolean);
    expect(winner).toHaveLength(1);
    const saved = winner[0]!.finalizeSubmittedTransactionHash;
    expect(await updateDisbursementByRequestIdWithCondition('pending', { finalizeSubmittedTransactionHash: 'other-hash', finalizeClaimId: 'owner' }, { finalizeSubmittedTransactionHash: null })).toBeNull();
    expect((await DisbursementMongoModel.findOne({ requestId: 'pending' }).lean())?.finalizeSubmittedTransactionHash).toBe(saved);
  });
  it('chỉ lấy nghĩa vụ còn mở, gồm Executor MANUAL_REVIEW/FAILED; không lấy legacy manual hoặc lệnh đã đóng', async () => {
    const executorAddress = '0x1111111111111111111111111111111111111111';
    // Chèn collection để tái hiện cả dữ liệu legacy thiếu field, không giả lập hành vi Mongo.
    await DisbursementMongoModel.collection.insertMany([
      { requestId: 'a', status: 'EXECUTING' }, { requestId: 'b', status: 'APPROVED', payosTransferStatus: 'PROCESSING' },
      { requestId: 'c', status: 'APPROVED', payosTransferStatus: 'MANUAL_REVIEW', executorAddress },
      { requestId: 'd', status: 'APPROVED', payosTransferStatus: 'FAILED', executorAddress },
      { requestId: 'e', status: 'APPROVED', payosTransferStatus: 'MANUAL_REVIEW' },
      { requestId: 'f', status: 'CANCELLED', payosTransferStatus: 'MANUAL_REVIEW', executorAddress },
      { requestId: 'g', status: 'COMPLETED', executorAddress }, { requestId: 'h', status: 'PENDING', executorAddress }
    ]);
    expect((await findDisbursementsForTransferReconciliation(null, 2)).map(item => item.requestId)).toEqual(['a', 'b']);
    expect((await findDisbursementsForTransferReconciliation('b', 100)).map(item => item.requestId)).toEqual(['c', 'd']);
  });
});
