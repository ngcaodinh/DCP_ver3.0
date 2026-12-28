import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { FieldSessionMongoModel } from '../../models/fieldSessionModel';
import { reconcilePendingSessionPhotoReleases, reserveSessionPhotos } from '../../services/fieldSession.service';
import { markFieldSessionPhotoReservationForRelease } from '../../models/fieldSessionModel';

let mongoServer: MongoMemoryServer;

/** Tạo session thật tối thiểu để kiểm tra atomic counter và trạng thái reservation trên Mongo. */
async function createSession(): Promise<void> {
  const now = new Date();
  await FieldSessionMongoModel.create({
    fieldSessionId: 'session-1', auditorUserId: 'auditor-1', projectId: 'project-1', startedAt: now, endedAt: null,
    trackPoints: [], trackRevision: 0, status: 'ACTIVE', sessionKeyId: 'key-1', sessionKeyExpiresAt: new Date(now.getTime() + 60 * 60 * 1000),
    maxPhotoCount: 5, submittedPhotoCount: 0, photoReservations: [], clockOffsetAtSessionStartMs: 0, createdAt: now, updatedAt: now
  });
}

describe('field-session photo reservation recovery', () => {
  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
  });

  beforeEach(async () => {
    await mongoose.connection.collection('field_sessions').deleteMany({});
    await mongoose.connection.collection('project_challenges').deleteMany({});
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer.stop();
  });

  it('releases a persisted pending reservation once and never reclaims a held reservation', async () => {
    await createSession();
    await reserveSessionPhotos('session-1', 'auditor-1', 2, 'retry-me');
    await reserveSessionPhotos('session-1', 'auditor-1', 1, 'committed-photo');
    await FieldSessionMongoModel.updateOne({ fieldSessionId: 'session-1' }, { $set: { 'photoReservations.1.reservedAt': new Date(0) } });
    await markFieldSessionPhotoReservationForRelease('session-1', 'auditor-1', 2, 'retry-me');
    await mongoose.connection.collection('project_challenges').insertOne({
      challengeId: 'challenge-1',
      evidencePhotos: [{ fieldSessionReservationId: 'committed-photo' }]
    });

    await expect(reconcilePendingSessionPhotoReleases()).resolves.toBe(1);
    await expect(reconcilePendingSessionPhotoReleases()).resolves.toBe(0);

    const session = await FieldSessionMongoModel.findOne({ fieldSessionId: 'session-1' }).lean().exec();
    expect(session).toMatchObject({ submittedPhotoCount: 1, photoReservations: [
      { reservationId: 'retry-me', photoCount: 2, status: 'RELEASED' },
      { reservationId: 'committed-photo', photoCount: 1, status: 'COMMITTED' }
    ] });
  });

  it('releases an uncommitted HELD reservation when the original release-intent write failed', async () => {
    await createSession();
    await reserveSessionPhotos('session-1', 'auditor-1', 2, 'mark-write-failed');
    await FieldSessionMongoModel.updateOne({ fieldSessionId: 'session-1' }, { $set: { 'photoReservations.0.reservedAt': new Date(0) } });

    await expect(reconcilePendingSessionPhotoReleases()).resolves.toBe(1);

    const session = await FieldSessionMongoModel.findOne({ fieldSessionId: 'session-1' }).lean().exec();
    expect(session).toMatchObject({ submittedPhotoCount: 0, photoReservations: [
      { reservationId: 'mark-write-failed', photoCount: 2, status: 'RELEASED' }
    ] });
  });
});
