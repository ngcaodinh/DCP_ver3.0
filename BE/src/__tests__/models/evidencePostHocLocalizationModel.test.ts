import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  claimNextEvidencePostHocLocalization,
  EvidencePostHocLocalizationMongoModel,
  updateEvidencePostHocLocalization
} from '../../models/evidencePostHocLocalizationModel';

let mongoServer: MongoMemoryServer;

/** Tạo job PENDING tối thiểu để kiểm tra lịch retry trên Mongo thay vì mock hàm claim. */
async function createPendingJob(now: Date): Promise<void> {
  await EvidencePostHocLocalizationMongoModel.create({
    photoContentSha256: 'photo-sha-1', module: 'PROJECT_CHALLENGE', refId: 'challenge-1', projectId: 'project-1',
    fieldSessionId: 'session-1', initialAssuranceLevel: 'L0', attemptCount: 0, lastAttemptAt: null, nextAttemptAt: now,
    resolvedAssuranceLevel: null, status: 'PENDING', lastError: null, createdAt: now, updatedAt: now
  });
}

describe('evidence post-hoc localization retry schedule', () => {
  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
  });

  beforeEach(async () => {
    await mongoose.connection.collection('evidence_posthoc_localizations').deleteMany({});
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer.stop();
  });

  it('does not reclaim a failed job until its retry delay has elapsed', async () => {
    const now = new Date();
    await createPendingJob(now);

    await expect(claimNextEvidencePostHocLocalization()).resolves.toMatchObject({ photoContentSha256: 'photo-sha-1', attemptCount: 1 });
    await updateEvidencePostHocLocalization('photo-sha-1', { status: 'PENDING', resolvedAssuranceLevel: null, lastError: 'Mongo temporarily unavailable' });

    await expect(claimNextEvidencePostHocLocalization()).resolves.toBeNull();
    const delayedJob = await EvidencePostHocLocalizationMongoModel.findOne({ photoContentSha256: 'photo-sha-1' }).lean().exec();
    expect(delayedJob?.nextAttemptAt?.getTime()).toBeGreaterThan(Date.now());
    await EvidencePostHocLocalizationMongoModel.updateOne({ photoContentSha256: 'photo-sha-1' }, { $set: { nextAttemptAt: new Date() } }).exec();
    await expect(claimNextEvidencePostHocLocalization()).resolves.toMatchObject({ photoContentSha256: 'photo-sha-1', attemptCount: 2 });
  });
});
