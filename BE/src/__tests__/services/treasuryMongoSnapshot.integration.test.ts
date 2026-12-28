import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { TreasuryPaymentEvidenceModel } from '../../models/treasuryPaymentEvidenceModel';
import { TreasuryMongoSnapshotReader, type TreasuryMongoSnapshotAnchor } from '../../services/treasuryMongoSnapshot.service';

let mongo: MongoMemoryReplSet;
const collection = 'treasury_snapshot_reader_fixtures';
const related = 'treasury_snapshot_reader_related';

/** Ghi fixture có majority để mốc được chọn sau ghi không phụ thuộc tốc độ replication. */
async function seed(): Promise<void> {
  await mongoose.connection.db!.collection(collection).insertMany([
    { id: 'a', amount: 100 }, { id: 'b', amount: 200 }
  ], { writeConcern: { w: 'majority' } });
  await mongoose.connection.db!.collection(related).insertOne({ id: 'a', approved: true }, { writeConcern: { w: 'majority' } });
}

describe('G4 mốc Mongo đọc lại được qua phiên mới', () => {
  beforeAll(async () => {
    mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(mongo.getUri());
    await TreasuryPaymentEvidenceModel.init();
    await mongoose.connection.db!.createCollection(collection);
    await mongoose.connection.db!.createCollection(related);
  });
  afterAll(async () => { await mongoose.disconnect(); await mongo.stop(); });
  beforeEach(async () => {
    vi.restoreAllMocks();
    await Promise.all([mongoose.connection.db!.collection(collection).deleteMany({}), mongoose.connection.db!.collection(related).deleteMany({})]);
  });

  it('sửa/xóa/chèn sau khi đóng phiên đầu không đổi kết quả ở mốc serialize/deserialize', async () => {
    await seed();
    const initial = await TreasuryMongoSnapshotReader.open();
    const saved = JSON.parse(JSON.stringify(initial.anchor)) as TreasuryMongoSnapshotAnchor;
    const before = await initial.find(collection, {}, { projection: { _id: 0 }, sort: { id: 1 }, limit: 10 });
    await initial.close();
    const rows = mongoose.connection.db!.collection(collection);
    await rows.updateOne({ id: 'a' }, { $set: { amount: 999 } }, { writeConcern: { w: 'majority' } });
    await rows.deleteOne({ id: 'b' }, { writeConcern: { w: 'majority' } });
    await rows.insertOne({ id: 'c', amount: 300 }, { writeConcern: { w: 'majority' } });
    const resumed = await TreasuryMongoSnapshotReader.open({ anchor: saved });
    try { expect(await resumed.find(collection, {}, { projection: { _id: 0 }, sort: { id: 1 }, limit: 10 })).toEqual(before); }
    finally { await resumed.close(); }
    const current = await TreasuryMongoSnapshotReader.open();
    try { expect(await current.find(collection, {}, { projection: { _id: 0 }, sort: { id: 1 }, limit: 10 })).toEqual([{ id: 'a', amount: 999 }, { id: 'c', amount: 300 }]); }
    finally { await current.close(); }
    expect(before).toEqual([{ id: 'a', amount: 100 }, { id: 'b', amount: 200 }]);
  });

  it('lookup giữ cùng mốc cả hai collection, không ghép bản nguồn cũ với chứng thực mới', async () => {
    await seed();
    const reader = await TreasuryMongoSnapshotReader.open();
    await mongoose.connection.db!.collection(related).updateOne({ id: 'a' }, { $set: { approved: false } });
    try {
      expect(await reader.aggregate(collection, [
        { $match: { id: 'a' } }, { $lookup: { from: related, localField: 'id', foreignField: 'id', as: 'proof' } },
        { $project: { _id: 0, id: 1, 'proof.approved': 1 } }
      ], 1)).toEqual([{ id: 'a', proof: [{ approved: true }] }]);
    } finally { await reader.close(); }
  });

  it('mốc quá cũ lỗi từ Mongo, không fallback sang nguồn hiện tại', async () => {
    await seed();
    const reader = await TreasuryMongoSnapshotReader.open({ anchor: { databaseName: mongoose.connection.db!.databaseName, seconds: 1, increment: 1 } });
    try { await expect(reader.find(collection, {}, { limit: 10 })).rejects.toMatchObject({ code: 239, codeName: 'SnapshotTooOld' }); }
    finally { await reader.close(); }
  });

  it.each([
    { seconds: 0 }, { seconds: 1.5 }, { seconds: 4_294_967_296 }, { increment: -1 }, { increment: 1.5 },
    { increment: 4_294_967_296 }, { databaseName: 'another-database' }, { databaseName: '' }
  ])('từ chối mốc hỏng %j trước mở session', async changes => {
    const start = vi.spyOn(mongoose, 'startSession');
    await expect(TreasuryMongoSnapshotReader.open({ anchor: { databaseName: mongoose.connection.db!.databaseName, seconds: 100, increment: 1, ...changes } }))
      .rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
    expect(start).not.toHaveBeenCalled();
  });

  it('mốc null bị từ chối, không chọn mốc mới khi dữ liệu lưu hỏng', async () => {
    await expect(TreasuryMongoSnapshotReader.open({ anchor: null as unknown as TreasuryMongoSnapshotAnchor })).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
  });

  it('server thiếu atClusterTime thì từ chối và đóng session mới, không dùng operationTime thay thế', async () => {
    const session = await mongoose.startSession({ causalConsistency: false });
    vi.spyOn(mongoose, 'startSession').mockResolvedValueOnce(session);
    vi.spyOn(mongoose.connection.db!, 'command').mockResolvedValueOnce({ ok: 1, operationTime: new mongoose.mongo.Timestamp({ t: 100, i: 1 }), cursor: { firstBatch: [] } });
    await expect(TreasuryMongoSnapshotReader.open()).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
    expect(session.hasEnded).toBe(true);
  });

  it('đóng reader không đóng snapshot session do worker sở hữu', async () => {
    await seed();
    const session = await mongoose.startSession({ snapshot: true, causalConsistency: false });
    try {
      const reader = await TreasuryMongoSnapshotReader.open({ sharedSession: session });
      expect(reader.anchor).toBeNull();
      await reader.find(collection, {}, { limit: 10 });
      await reader.close();
      expect(session.hasEnded).toBe(false);
      expect(await mongoose.connection.db!.collection(collection).find({}, { session }).toArray()).toHaveLength(2);
      await expect(reader.find(collection, {}, { limit: 10 })).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
    } finally { await session.endSession(); }
  });

  it('không nhận session thông thường hoặc ghép mốc lưu với session khác', async () => {
    const ordinary = await mongoose.startSession({ causalConsistency: false });
    const snapshot = await mongoose.startSession({ snapshot: true, causalConsistency: false });
    try {
      await expect(TreasuryMongoSnapshotReader.open({ sharedSession: ordinary })).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
      await expect(TreasuryMongoSnapshotReader.open({ sharedSession: snapshot, anchor: { databaseName: mongoose.connection.db!.databaseName, seconds: 100, increment: 1 } }))
        .rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
    } finally { await ordinary.endSession(); await snapshot.endSession(); }
  });

  it.each([0, -1, 1.5, 1001])('không nhận truy vấn thiếu giới hạn hợp lệ %s', async limit => {
    const reader = await TreasuryMongoSnapshotReader.open();
    try {
      await expect(reader.find(collection, {}, { limit })).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
      await expect(reader.aggregate(collection, [], limit)).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
    } finally { await reader.close(); }
  });

  it('đọc đủ khi BSON chia dữ liệu thành nhiều batch, không nhầm batch đầu là hết trang', async () => {
    const payload = 'x'.repeat(1024 * 1024);
    await mongoose.connection.db!.collection(collection).insertMany(Array.from({ length: 20 }, (_, index) => ({ id: String(index).padStart(2, '0'), payload })), { writeConcern: { w: 'majority' } });
    const reader = await TreasuryMongoSnapshotReader.open();
    try {
      const rows = await reader.find<{ id: string; payload: string }>(collection, {}, { sort: { id: 1 }, limit: 20 });
      expect(rows.map(row => row.id)).toEqual(Array.from({ length: 20 }, (_, index) => String(index).padStart(2, '0')));
      expect(rows.every(row => row.payload.length === payload.length)).toBe(true);
    } finally { await reader.close(); }
  });
});
