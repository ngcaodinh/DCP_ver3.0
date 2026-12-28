import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { verifyRequiredCommitteeGovernanceIndexes } from '../../config/requiredIndexes';
const migration = require('../../../scripts/migrateCommitteeGovernanceIndexes.js') as {
  INDEXES: Array<{ collection: string; key: Record<string, number>; options: Record<string, unknown> }>;
  ensureIndex: (spec: { collection: string; key: Record<string, number>; options: Record<string, unknown> }) => Promise<unknown>;
};
let mongo: MongoMemoryServer;

describe('Index lease G4 trên Mongo thật', () => {
  beforeAll(async () => {
    mongo = await MongoMemoryServer.create(); await mongoose.connect(mongo.getUri()); vi.stubEnv('NODE_ENV', 'production');
  });
  afterAll(async () => { vi.unstubAllEnvs(); await mongoose.disconnect(); await mongo.stop(); });
  beforeEach(async () => {
    // Chỉ reset database tạm do suite này khởi tạo, không dùng cấu hình triển khai.
    await mongoose.connection.dropDatabase();
    for (const spec of migration.INDEXES) await migration.ensureIndex(spec);
  });

  it('migration chuẩn cho phép startup và chặn trùng khóa G4', async () => {
    await expect(verifyRequiredCommitteeGovernanceIndexes()).resolves.toBeUndefined();
    const locks = mongoose.connection.collection('technical_signer_execution_locks');
    await locks.insertOne({ lockName: 'treasury-reconciliation:test', fencingToken: 1 });
    await expect(locks.insertOne({ lockName: 'treasury-reconciliation:test', fencingToken: 1 })).rejects.toMatchObject({ code: 11000 });
  });

  it('partial index chỉ bảo vệ signer cũ cho phép trùng khóa G4 nhưng startup phải chặn', async () => {
    const locks = mongoose.connection.collection('technical_signer_execution_locks');
    await locks.dropIndex('lockName_1');
    await locks.createIndex({ lockName: 1 }, { unique: true, partialFilterExpression: { lockName: 'disbursement-service-signers' } });
    await locks.insertMany([{ lockName: 'treasury-reconciliation:test', fencingToken: 1 }, { lockName: 'treasury-reconciliation:test', fencingToken: 1 }]);
    expect(await locks.countDocuments({ lockName: 'treasury-reconciliation:test' })).toBe(2);
    await expect(verifyRequiredCommitteeGovernanceIndexes()).rejects.toThrow('technical_signer_execution_locks.lockName_1');
    await expect(migration.ensureIndex(migration.INDEXES[0])).rejects.toBeInstanceOf(Error);
    expect(await locks.countDocuments({ lockName: 'treasury-reconciliation:test' })).toBe(2);
  });

  it('TTL phụ không được phép xóa lịch sử fencing token dù unique key đúng', async () => {
    const locks = mongoose.connection.collection('technical_signer_execution_locks');
    await locks.createIndex({ leaseExpiresAt: 1 }, { expireAfterSeconds: 0 });
    await expect(verifyRequiredCommitteeGovernanceIndexes()).rejects.toThrow('technical_signer_execution_locks.lockName_1');
  });
});
