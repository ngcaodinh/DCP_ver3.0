const { config } = require('dotenv');
const mongoose = require('mongoose');

config();

/** Cài lease unique cho batch active và dừng migration nếu dữ liệu cũ đã vi phạm invariant một signer-một batch. */
async function runMigration() {
  if (!process.env.MONGODB_URI) throw new Error('Thiếu MONGODB_URI');
  await mongoose.connect(process.env.MONGODB_URI, { dbName: process.env.MONGODB_DB_NAME || undefined });
  const collection = mongoose.connection.collection('signingbatches');
  const duplicateLeases = await collection.aggregate([
    { $match: { status: { $in: ['WAITING_CONFIRM', 'APPLYING'] } } },
    { $group: { _id: '$signerKey', count: { $sum: 1 } } },
    { $match: { count: { $gt: 1 } } },
    { $limit: 1 }
  ]).toArray();
  if (duplicateLeases.length) throw new Error('Phát hiện nhiều batch active cho cùng signer; cần xử lý dữ liệu trước khi cài unique lease.');
  await collection.updateMany(
    { status: { $in: ['WAITING_CONFIRM', 'APPLYING'] }, activeSignerKey: { $exists: false } },
    [{ $set: { activeSignerKey: '$signerKey' } }]
  );
  const indexes = await collection.indexes();
  if (!indexes.some(index => index.name === 'uniq_active_signing_batch_by_signer')) {
    await collection.createIndex({ activeSignerKey: 1 }, { unique: true, sparse: true, name: 'uniq_active_signing_batch_by_signer' });
  }
}

runMigration().catch(error => { console.error(error instanceof Error ? error.message : 'UNKNOWN_ERROR'); process.exitCode = 1; }).finally(() => mongoose.disconnect());
