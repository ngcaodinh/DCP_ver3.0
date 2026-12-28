const mongoose = require('mongoose');
require('dotenv').config();

/** Tạo khóa chain/deployment trước khi bỏ khóa requestId cũ, không sửa bản ghi lịch sử. */
async function migrate() {
  const uri = process.env.MONGODB_URI?.trim();
  if (!uri) throw new Error('Thiếu MONGODB_URI.');
  await mongoose.connect(uri, { dbName: process.env.MONGODB_DB_NAME?.trim() || undefined });
  const collection = mongoose.connection.collection('disbursements');
  await collection.createIndex({ chainId: 1, executorAddress: 1, onChainRequestId: 1 }, { unique: true, name: 'chainId_1_executorAddress_1_onChainRequestId_1', partialFilterExpression: { onChainRequestId: { $type: 'number' } } });
  const indexes = await collection.indexes();
  const oldIndex = indexes.find(index => index.name === 'onChainRequestId_1');
  if (oldIndex) {
    if (Object.keys(oldIndex.key).length !== 1 || oldIndex.key.onChainRequestId !== 1) throw new Error('Index cũ không đúng shape dự kiến.');
    await collection.dropIndex(oldIndex.name);
  }
  await collection.createIndex({ status: 1, priorityRank: -1, createdAt: 1, requestId: 1 });
  await collection.createIndex({ status: 1, requestId: 1 });
  console.log('Đã xác minh index chain/deployment và hàng đợi ưu tiên. Không thay đổi dữ liệu lịch sử.');
}

if (require.main === module) migrate().catch(() => { console.error('Migration Executor thất bại; giữ nguyên dữ liệu và đối soát index trước khi khởi động.'); process.exitCode = 1; }).finally(() => mongoose.disconnect());
module.exports = { migrate };
