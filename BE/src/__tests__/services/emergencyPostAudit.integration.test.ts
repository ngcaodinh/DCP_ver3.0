import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import type { StoredEvidencePhoto } from '../../services/evidencePhotoCapture.service';

const mocks = vi.hoisted(() => ({ user: vi.fn(), capture: vi.fn(), release: vi.fn(), cleanup: vi.fn() }));
vi.mock('../../models/authModel', () => ({ findUserById: mocks.user }));
vi.mock('../../services/evidencePhotoCapture.service', () => ({ processCapturedEvidencePhotos: mocks.capture, releaseCapturedEvidencePhotoReservations: mocks.release, cleanupCapturedEvidencePhotos: mocks.cleanup }));
import { submitEmergencyPostAuditEvidence } from '../../services/emergencyPostAudit.service';
import { EmergencyDisbursementMongoModel, findEmergencyDisbursementById, hasOverdueEmergencyPostAudit } from '../../models/emergencyDisbursementModel';
import { EvidencePhotoRegistryMongoModel } from '../../models/evidencePhotoRegistryModel';
import { EvidencePostHocLocalizationMongoModel } from '../../models/evidencePostHocLocalizationModel';
import { FieldSessionMongoModel, reserveFieldSessionPhotoSlots } from '../../models/fieldSessionModel';
import { reconcilePendingSessionPhotoReleases } from '../../services/fieldSession.service';

let replica: MongoMemoryReplSet;
const now = new Date('2026-09-25T01:00:00Z');
const inputPhoto = { fileName: 'capture-123.jpg', mimeType: 'image/jpeg' as const, contentBase64: 'aA==', gps: null, accuracyMeters: null,
  positioningSource: 'NONE' as const, capturedAtClient: now.toISOString(), geolocationTimestamp: now.toISOString(), lowAccuracyOverride: false, overrideUnlockedAfterMs: null, lowAccuracyReason: null };
const storedPhoto: StoredEvidencePhoto = { ...inputPhoto, cid: 'bafy-photo', contentSha256: 'sha-photo', capturedAt: now, capturedAtClient: now,
  clockSkewSeconds: 0, assuranceLevel: 'L0', assuranceConflict: null, uncertaintyRadiusMeters: null, geolocationTimestampDeltaMs: null,
  isClockSkewDegraded: false, isGeolocationTimestampDegraded: false, fieldSessionReservationId: null };
delete (storedPhoto as StoredEvidencePhoto & { contentBase64?: string }).contentBase64;
const input = { emergencyRequestId: 'cerf-1', organizationUserId: 'org-1', note: 'Đã giao nước đúng mốc cứu trợ đã khai trong hồ sơ.', clientSubmittedAt: now.toISOString(), photos: [inputPhoto], evidenceCids: ['document-1', 'document-1'] };

/** Dựng reservation thật; kết quả capture mang chính quota này để kiểm CAS giữa request và worker. */
async function reservePhoto(): Promise<void> {
  await FieldSessionMongoModel.collection.insertOne({ fieldSessionId: 'field-1', auditorUserId: 'org-1', projectId: '123', sessionKeyId: 'key-1', sessionKeyExpiresAt: new Date(Date.now() + 3600000), status: 'ACTIVE', maxPhotoCount: 5, submittedPhotoCount: 0, photoReservations: [] });
  expect(await reserveFieldSessionPhotoSlots('field-1', 'org-1', 1, 'reserved-photo')).not.toBeNull();
  mocks.capture.mockResolvedValue([{ ...storedPhoto, fieldSessionId: 'field-1', fieldSessionReservationId: 'reserved-photo' }]);
}

describe('CERF post-audit atomic persistence', () => {
  beforeAll(async () => {
    replica = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(replica.getUri());
    await Promise.all([EmergencyDisbursementMongoModel.init(), EvidencePhotoRegistryMongoModel.init(), EvidencePostHocLocalizationMongoModel.init(), FieldSessionMongoModel.init()]);
  }, 60000);
  afterAll(async () => { await mongoose.disconnect(); await replica?.stop(); });
  beforeEach(async () => {
    vi.restoreAllMocks(); vi.resetAllMocks();
    await Promise.all([EmergencyDisbursementMongoModel.deleteMany({}), EvidencePhotoRegistryMongoModel.deleteMany({}), EvidencePostHocLocalizationMongoModel.deleteMany({}), FieldSessionMongoModel.deleteMany({})]);
    // Dữ liệu lịch sử đã PAID; không cần gọi ngân hàng hoặc blockchain để dựng fixture.
    await EmergencyDisbursementMongoModel.collection.insertOne({ emergencyRequestId: 'cerf-1', projectId: '123', createdBy: 'org-1', status: 'PAID', paidAt: now, postAuditDeadline: now, postAuditEvidenceCids: [] });
    mocks.user.mockResolvedValue({ id: 'org-1', role: 'organizations', accountStatus: 'ACTIVE', isSybil: false });
    mocks.capture.mockResolvedValue([storedPhoto]);
  });

  it.each(['L0', 'L1', 'L2', 'L3', 'L4'] as const)('nhận mức %s, gộp CID, ghi registry/job và không thay thời điểm chi', async level => {
    mocks.capture.mockResolvedValue([{ ...storedPhoto, assuranceLevel: level }]);
    const result = await submitEmergencyPostAuditEvidence(input);
    expect(result).toMatchObject({ status: 'POST_AUDIT_SUBMITTED', paidAt: now, postAuditDeadline: now, postAuditNote: input.note, postAuditEvidenceCids: ['bafy-photo', 'document-1'] });
    expect(result.postAuditPhotos?.[0]).toMatchObject({ assuranceLevel: level, gps: null, isLowAccuracyOverride: false });
    expect(await EvidencePhotoRegistryMongoModel.findOne().lean()).toMatchObject({ module: 'CERF_POST_AUDIT', refId: 'cerf-1', ownerUserId: 'org-1' });
    expect(await EvidencePostHocLocalizationMongoModel.countDocuments()).toBe(['L0', 'L1'].includes(level) ? 1 : 0);
    expect(mocks.capture).toHaveBeenCalledWith(expect.objectContaining({ module: 'CERF_POST_AUDIT', projectId: '123', ownerUserId: 'org-1' }));
    expect(mocks.release).not.toHaveBeenCalled();
  });

  it('chặn CID-only/ảnh rỗng trước truy vấn và upload', async () => {
    await expect(submitEmergencyPostAuditEvidence({ ...input, photos: [] })).rejects.toMatchObject({ statusCode: 400 });
    expect(mocks.user).not.toHaveBeenCalled(); expect(mocks.capture).not.toHaveBeenCalled();
  });

  it('chặn IDOR, tài khoản khóa và trạng thái chưa PAID trước xử lý ảnh', async () => {
    await expect(submitEmergencyPostAuditEvidence({ ...input, organizationUserId: 'other' })).rejects.toMatchObject({ statusCode: 403 });
    mocks.user.mockResolvedValueOnce({ role: 'organizations', accountStatus: 'SUSPENDED' });
    await expect(submitEmergencyPostAuditEvidence(input)).rejects.toMatchObject({ statusCode: 403 });
    await EmergencyDisbursementMongoModel.updateOne({ emergencyRequestId: 'cerf-1' }, { $set: { status: 'PENDING_APPROVAL' } });
    await expect(submitEmergencyPostAuditEvidence(input)).rejects.toMatchObject({ statusCode: 409 });
    expect(mocks.capture).not.toHaveBeenCalled();
  });

  it('hai lần nộp đồng thời chỉ lưu một hồ sơ; retry không thay giải trình đã nộp', async () => {
    const results = await Promise.allSettled([submitEmergencyPostAuditEvidence(input), submitEmergencyPostAuditEvidence({ ...input, note: 'Kết quả khác không được ghi đè hồ sơ đã nộp.' })]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(await EvidencePhotoRegistryMongoModel.countDocuments()).toBe(1);
    const savedNote = (await findEmergencyDisbursementById('cerf-1'))?.postAuditNote;
    await expect(submitEmergencyPostAuditEvidence(input)).rejects.toMatchObject({ statusCode: 409 });
    expect((await findEmergencyDisbursementById('cerf-1'))?.postAuditNote).toBe(savedNote);
  });

  it('ảnh đã dùng làm rollback hồ sơ và hoàn reservation ảnh của lần nộp thất bại', async () => {
    await EvidencePhotoRegistryMongoModel.create({ contentSha256: storedPhoto.contentSha256, cid: storedPhoto.cid, module: 'PROJECT_CHALLENGE', ownerUserId: 'other', refId: 'other', createdAt: now });
    await expect(submitEmergencyPostAuditEvidence(input)).rejects.toMatchObject({ errorCode: 'DUPLICATE_SUBMISSION' });
    expect((await findEmergencyDisbursementById('cerf-1'))?.status).toBe('PAID');
    expect(await EvidencePostHocLocalizationMongoModel.countDocuments()).toBe(0);
    expect(mocks.release).toHaveBeenCalledWith([storedPhoto], 'org-1');
    expect(mocks.cleanup).toHaveBeenCalledWith([storedPhoto]);
  });

  it('lỗi ghi job rollback cả registry và hậu kiểm để lần sau có thể thử lại', async () => {
    vi.spyOn(EvidencePostHocLocalizationMongoModel, 'updateOne').mockImplementationOnce(() => { throw new Error('Job write failed'); });
    await expect(submitEmergencyPostAuditEvidence(input)).rejects.toThrow('Job write failed');
    expect((await findEmergencyDisbursementById('cerf-1'))?.status).toBe('PAID');
    expect(await EvidencePhotoRegistryMongoModel.countDocuments()).toBe(0);
    expect(mocks.cleanup).toHaveBeenCalledWith([storedPhoto]);
    await expect(submitEmergencyPostAuditEvidence(input)).resolves.toMatchObject({ status: 'POST_AUDIT_SUBMITTED' });
  });

  it('quá hạn chặn đúng tổ chức; nộp đủ chứng từ mới hết điều kiện chặn tạo hồ sơ', async () => {
    await expect(hasOverdueEmergencyPostAudit('org-1', now)).resolves.toBe(false);
    await expect(hasOverdueEmergencyPostAudit('org-1', new Date(now.getTime() + 1))).resolves.toBe(true);
    await expect(hasOverdueEmergencyPostAudit('org-other', new Date(now.getTime() + 1))).resolves.toBe(false);
    await submitEmergencyPostAuditEvidence(input);
    await expect(hasOverdueEmergencyPostAudit('org-1', new Date(now.getTime() + 1))).resolves.toBe(false);
  });

  it('upload mới giữ quota; commit hồ sơ chuyển COMMITTED và worker không hoàn lại', async () => {
    await reservePhoto();
    await expect(reconcilePendingSessionPhotoReleases()).resolves.toBe(0);
    await submitEmergencyPostAuditEvidence(input);
    await FieldSessionMongoModel.updateOne({ fieldSessionId: 'field-1' }, { $set: { 'photoReservations.0.reservedAt': new Date(0) } });
    await expect(reconcilePendingSessionPhotoReleases()).resolves.toBe(0);
    expect(await FieldSessionMongoModel.findOne().lean()).toMatchObject({ submittedPhotoCount: 1, photoReservations: [{ status: 'COMMITTED' }] });
  });

  it('worker thắng trước commit thì request rollback thay vì dùng quota đã hoàn', async () => {
    await reservePhoto();
    await FieldSessionMongoModel.updateOne({ fieldSessionId: 'field-1' }, { $set: { 'photoReservations.0.reservedAt': new Date(0) } });
    await expect(reconcilePendingSessionPhotoReleases()).resolves.toBe(1);
    await expect(submitEmergencyPostAuditEvidence(input)).rejects.toMatchObject({ errorCode: 'EVIDENCE_RESERVATION_RELEASED' });
    expect((await findEmergencyDisbursementById('cerf-1'))?.status).toBe('PAID');
    expect(await EvidencePhotoRegistryMongoModel.countDocuments()).toBe(0);
    expect(await FieldSessionMongoModel.findOne().lean()).toMatchObject({ submittedPhotoCount: 0, photoReservations: [{ status: 'RELEASED' }] });
  });

  it('lỗi sau chốt quota trong transaction khôi phục HELD cùng lúc rollback hồ sơ', async () => {
    await reservePhoto();
    vi.spyOn(EvidencePostHocLocalizationMongoModel, 'updateOne').mockImplementationOnce(() => { throw new Error('Job unavailable'); });
    await expect(submitEmergencyPostAuditEvidence(input)).rejects.toThrow('Job unavailable');
    expect((await findEmergencyDisbursementById('cerf-1'))?.status).toBe('PAID');
    expect(await FieldSessionMongoModel.findOne().lean()).toMatchObject({ submittedPhotoCount: 1, photoReservations: [{ status: 'HELD' }] });
    expect(mocks.release).toHaveBeenCalledWith([expect.objectContaining({ fieldSessionReservationId: 'reserved-photo' })], 'org-1');
  });
});
