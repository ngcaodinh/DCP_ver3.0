import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockUpload, mockFindRegistry } = vi.hoisted(() => ({ mockUpload: vi.fn(), mockFindRegistry: vi.fn() }));

vi.mock('../../services/projectService', () => ({ uploadProjectEvidenceFileToPinataWithRetry: mockUpload, unpinProjectEvidenceCidFromPinataWithRetry: vi.fn() }));
vi.mock('../../repositories/evidencePhotoRegistryRepository', () => ({ findEvidencePhotoRegistryBySha256FromRepository: mockFindRegistry }));
vi.mock('../../models/projectGeofenceModel', () => ({ findGeofenceByProjectId: vi.fn().mockResolvedValue(null) }));
vi.mock('../../services/reachabilityConstraint.service', () => ({ buildReachabilityEllipse: vi.fn().mockResolvedValue(null) }));
vi.mock('../../services/evidenceAssuranceTelemetry.service', () => ({ recordEvidenceAssuranceTelemetry: vi.fn().mockResolvedValue(undefined) }));

import { FieldSessionMongoModel } from '../../models/fieldSessionModel';
import { processCapturedEvidencePhotos } from '../../services/evidencePhotoCapture.service';

let mongoServer: MongoMemoryServer;
const submittedAt = new Date();
const validJpegBase64 = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xdb]), Buffer.alloc(1020)]).toString('base64');

/** Ghi session bằng Mongo thật để test capture đi qua ownership, mốc thời gian, expiry và atomic reservation. */
async function createSession(overrides: Partial<{ auditorUserId: string; projectId: string; startedAt: Date; sessionKeyExpiresAt: Date }> = {}): Promise<void> {
  const startedAt = overrides.startedAt || new Date(submittedAt.getTime() - 71 * 60 * 60 * 1000);
  await FieldSessionMongoModel.create({
    fieldSessionId: 'session-1', auditorUserId: overrides.auditorUserId || 'auditor-1', projectId: overrides.projectId || 'project-1', startedAt, endedAt: null,
    trackPoints: [], trackRevision: 0, status: 'ACTIVE', sessionKeyId: 'key-1', sessionKeyExpiresAt: overrides.sessionKeyExpiresAt || new Date(submittedAt.getTime() + 60 * 60 * 1000),
    maxPhotoCount: 5, submittedPhotoCount: 0, photoReservations: [], clockOffsetAtSessionStartMs: 0, createdAt: startedAt, updatedAt: submittedAt
  });
}

/** Tạo input ảnh đầy đủ của boundary HTTP, chỉ thay đổi field cần chứng minh ở từng scenario. */
function input(capturedAtClient: string): Parameters<typeof processCapturedEvidencePhotos>[0] {
  return {
    photos: [{ fileName: 'capture.jpg', mimeType: 'image/jpeg', contentBase64: validJpegBase64, gps: { latitude: 21, longitude: 105 }, accuracyMeters: 10, fieldSessionId: 'session-1', capturedAtClient, geolocationTimestamp: capturedAtClient, lowAccuracyOverride: false, overrideUnlockedAfterMs: null, lowAccuracyReason: null }],
    module: 'AUDITOR_FIELD_REPORT', ownerUserId: 'auditor-1', projectId: 'project-1', clientSubmittedAt: submittedAt.toISOString(), serverReceivedAt: submittedAt
  };
}

describe('field-session evidence capture integration', () => {
  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    mockFindRegistry.mockResolvedValue(null);
    mockUpload.mockResolvedValue({ cid: 'bafy-photo', fileName: 'capture.jpg', mimeType: 'image/jpeg' });
    await mongoose.connection.collection('field_sessions').deleteMany({});
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer.stop();
  });

  it('accepts a coherent 70-hour session photo and commits one Mongo reservation', async () => {
    await createSession();
    await expect(processCapturedEvidencePhotos(input(new Date(submittedAt.getTime() - 70 * 60 * 60 * 1000).toISOString()))).resolves.toHaveLength(1);
    await expect(FieldSessionMongoModel.findOne({ fieldSessionId: 'session-1' }).lean().exec()).resolves.toMatchObject({ submittedPhotoCount: 1, photoReservations: [{ photoCount: 1, status: 'HELD' }] });
  });

  it('rejects a photo before session start and a session that has expired its signing window', async () => {
    await createSession();
    await expect(processCapturedEvidencePhotos(input(new Date(submittedAt.getTime() - 72 * 60 * 60 * 1000).toISOString()))).rejects.toMatchObject({ errorCode: 'CONSTRAINT_CONFLICT' });
    await mongoose.connection.collection('field_sessions').updateOne({ fieldSessionId: 'session-1' }, { $set: { sessionKeyExpiresAt: new Date(Date.now() - 1) } });
    await expect(processCapturedEvidencePhotos(input(new Date(submittedAt.getTime() - 70 * 60 * 60 * 1000).toISOString()))).rejects.toMatchObject({ errorCode: 'FIELD_SESSION_PHOTO_LIMIT' });
  });
});
