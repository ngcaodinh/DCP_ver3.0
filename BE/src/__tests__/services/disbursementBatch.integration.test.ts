import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { createDisbursementFieldVerification, bindDisbursementFieldVerification, DisbursementFieldVerificationMongoModel, findDisbursementFieldVerification } from '../../models/disbursementFieldVerificationModel';
import { DisbursementCreationIntentMongoModel, type DisbursementCreationIntentPayload } from '../../models/disbursementCreationIntentModel';
import { createVerifiedDisbursementIntent } from '../../services/disbursementBatch.service';
import { FieldSessionMongoModel, reserveFieldSessionPhotoSlots } from '../../models/fieldSessionModel';
import { commitEvidencePhotoReservations } from '../../services/evidencePhotoReservation.service';
import { runMongoTransaction } from '../../utils/mongoTransaction';

let replica: MongoMemoryReplSet;
const now = new Date('2026-09-23T00:00:00.000Z');
const verificationPayload = { projectId: '123', batchIndex: 2, auditorUserId: 'auditor', note: 'Đã đối chiếu hiện trường với hồ sơ giải ngân.', submittedAt: now,
  photos: [{ cid: 'bafy-camera', contentSha256: 'a'.repeat(64), fileName: 'camera.jpg', mimeType: 'image/jpeg' as const, gps: { latitude: 21, longitude: 105 }, accuracyMeters: 5, isLowAccuracyOverride: false, overrideUnlockedAfterMs: null, lowAccuracyReason: null, capturedAt: now, capturedAtClient: now, geolocationTimestamp: now.toISOString(), clockSkewSeconds: 0 }] };

/** Tạo dữ liệu intent tối thiểu nhưng có đủ metadata bất biến để phục hồi. */
function intentPayload(verificationId: string): DisbursementCreationIntentPayload {
  return { projectId: '123', onChainProjectId: 123, organizationId: 'org', beneficiaryWalletAddress: '0x1111111111111111111111111111111111111111', beneficiaryBankAccount: { bankName: '970422', bankAccountNumber: 'test-account', accountHolderName: 'Test' }, amount: 100_000, usagePurpose: 'Giải ngân theo đợt được kiểm tra.', evidenceCid: 'bafy-organization', evidencePhotos: [], requestMode: 'NORMAL', emergencyReason: null, batchIndex: 2, fieldVerificationId: verificationId };
}

/** Tạo ảnh tổ chức đã giữ quota thật để intent chốt trước lúc gọi RPC. */
async function reservedIntentPayload(verificationId: string): Promise<DisbursementCreationIntentPayload> {
  await FieldSessionMongoModel.collection.insertOne({ fieldSessionId: 'intent-field', auditorUserId: 'org', projectId: '123', sessionKeyId: 'key-intent', sessionKeyExpiresAt: new Date(Date.now() + 3600000), status: 'ACTIVE', maxPhotoCount: 5, submittedPhotoCount: 0, photoReservations: [] });
  expect(await reserveFieldSessionPhotoSlots('intent-field', 'org', 1, 'intent-photo')).not.toBeNull();
  const { isLowAccuracyOverride, ...photo } = verificationPayload.photos[0];
  return { ...intentPayload(verificationId), evidencePhotos: [{ ...photo, lowAccuracyOverride: isLowAccuracyOverride, fieldSessionId: 'intent-field', fieldSessionReservationId: 'intent-photo' }] };
}

describe('atomic batch verification ownership', () => {
  beforeAll(async () => {
    replica = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(replica.getUri());
    await Promise.all([DisbursementFieldVerificationMongoModel.init(), DisbursementCreationIntentMongoModel.init()]);
  }, 60_000);
  afterAll(async () => { await mongoose.disconnect(); await replica?.stop(); });
  beforeEach(async () => { await Promise.all([DisbursementFieldVerificationMongoModel.deleteMany({}), DisbursementCreationIntentMongoModel.deleteMany({}), FieldSessionMongoModel.deleteMany({})]); });

  it('enforces one report per project and batch while allowing later batches', async () => {
    await createDisbursementFieldVerification(verificationPayload);
    await expect(createDisbursementFieldVerification(verificationPayload)).rejects.toMatchObject({ code: 11000 });
    await expect(createDisbursementFieldVerification({ ...verificationPayload, batchIndex: 3 })).resolves.toMatchObject({ batchIndex: 3 });
  });

  it('lets only one racing intent consume the report and rolls the losing intent back', async () => {
    const verification = await createDisbursementFieldVerification(verificationPayload);
    const outcomes = await Promise.allSettled([createVerifiedDisbursementIntent(intentPayload(verification.verificationId)), createVerifiedDisbursementIntent(intentPayload(verification.verificationId))]);
    expect(outcomes.filter(outcome => outcome.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.filter(outcome => outcome.status === 'rejected')).toHaveLength(1);
    expect(await DisbursementCreationIntentMongoModel.countDocuments()).toBe(1);
    const owner = await DisbursementCreationIntentMongoModel.findOne().lean().exec();
    expect((await findDisbursementFieldVerification('123', 2))?.consumedByDisbursementRequestId).toBe(`INTENT:${owner?.intentId}`);
  });

  it('binds only the owning intent and allows idempotent materialization replay', async () => {
    const verification = await createDisbursementFieldVerification(verificationPayload);
    const intent = await createVerifiedDisbursementIntent(intentPayload(verification.verificationId));
    expect(await bindDisbursementFieldVerification(verification.verificationId, 'wrong-intent', 'DS-1')).toBe(false);
    expect(await bindDisbursementFieldVerification(verification.verificationId, intent.intentId, 'DS-1')).toBe(true);
    expect(await bindDisbursementFieldVerification(verification.verificationId, intent.intentId, 'DS-1')).toBe(true);
    await expect(createVerifiedDisbursementIntent(intentPayload(verification.verificationId))).rejects.toMatchObject({ errorCode: 'FIELD_VERIFICATION_REQUIRED' });
    expect(await DisbursementCreationIntentMongoModel.countDocuments()).toBe(1);
  });

  it('intent chốt quota trước RPC và cho phép xác nhận lại khi materialize cùng ảnh', async () => {
    const verification = await createDisbursementFieldVerification(verificationPayload);
    const payload = await reservedIntentPayload(verification.verificationId);
    await createVerifiedDisbursementIntent(payload);
    expect(await FieldSessionMongoModel.findOne().lean()).toMatchObject({ submittedPhotoCount: 1, photoReservations: [{ status: 'COMMITTED' }] });
    await expect(runMongoTransaction(session => commitEvidencePhotoReservations(payload.evidencePhotos, 'org', session), true)).resolves.toBeUndefined();
    expect(await FieldSessionMongoModel.findOne().lean()).toMatchObject({ submittedPhotoCount: 1 });
  });

  it('tranh biên bản thất bại rollback trạng thái quota cùng intent', async () => {
    const verification = await createDisbursementFieldVerification(verificationPayload);
    await createVerifiedDisbursementIntent(intentPayload(verification.verificationId));
    const payload = await reservedIntentPayload(verification.verificationId);
    await expect(createVerifiedDisbursementIntent(payload)).rejects.toMatchObject({ errorCode: 'FIELD_VERIFICATION_REQUIRED' });
    expect(await DisbursementCreationIntentMongoModel.countDocuments()).toBe(1);
    expect(await FieldSessionMongoModel.findOne().lean()).toMatchObject({ submittedPhotoCount: 1, photoReservations: [{ status: 'HELD' }] });
  });
});
