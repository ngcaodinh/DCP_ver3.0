import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
const mocks = vi.hoisted(() => ({ user: vi.fn(), project: vi.fn(), geofence: vi.fn(), vendor: vi.fn(), gdacs: vi.fn(), budget: vi.fn() }));
vi.mock('../../models/authModel', () => ({ findUserById: mocks.user }));
vi.mock('../../models/projectModel', () => ({ findProjectByProjectId: mocks.project }));
vi.mock('../../models/projectGeofenceModel', () => ({ findGeofenceByProjectId: mocks.geofence }));
vi.mock('../../models/emergencyVendorModel', () => ({ findEmergencyVendorById: mocks.vendor }));
vi.mock('../../services/gdacsDisaster.service', () => ({ findActiveGdacsEvidenceForProject: mocks.gdacs }));
vi.mock('../../services/emergencyChain.service', () => ({ ensureEmergencyBudget: mocks.budget }));
import { registerEmergencyVndmsAttestation, createEmergencyDisbursementRequest } from '../../services/emergencyDisbursement.service';
import type { EmergencyVndmsAttestationRecord } from '../../models/emergencyVndmsAttestationModel';
import { EmergencyDisbursementMongoModel } from '../../models/emergencyDisbursementModel';

const attestationModel = mongoose.model<EmergencyVndmsAttestationRecord>('EmergencyVndmsAttestation');
const payload = { projectId: '123', attachedBy: 'reg-1', publicationUrl: 'https://vndms.gov.vn/publications/flood-1', evidenceCid: 'bafy-document' };
let replica: MongoMemoryReplSet;

describe('VNDMS attestation and one-use CERF binding', () => {
  beforeAll(async () => {
    replica = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(replica.getUri());
    await Promise.all([attestationModel.init(), EmergencyDisbursementMongoModel.init()]);
  }, 60000);
  afterAll(async () => { await mongoose.disconnect(); await replica?.stop(); });
  beforeEach(async () => {
    vi.resetAllMocks();
    await Promise.all([attestationModel.deleteMany({}), EmergencyDisbursementMongoModel.deleteMany({})]);
    mocks.user.mockResolvedValue({ id: 'reg-1', role: 'regulatory', accountStatus: 'ACTIVE', isSybil: false });
    mocks.project.mockResolvedValue({ projectId: '123', organizationId: 'org-1', status: 'ACTIVE' });
    mocks.geofence.mockResolvedValue({ centroid: { lat: 20.5, lng: 105.5 } });
    mocks.vendor.mockResolvedValue({ vendorId: 'vendor-1', isActive: true, verifiedAt: new Date(Date.now() - 8 * 86400000) });
    mocks.gdacs.mockResolvedValue({ eventType: 'FL', eventId: '1', episodeId: '1', fromAt: new Date(Date.now() - 86400000), toAt: new Date(Date.now() + 86400000) });
  });

  it('gửi đồng thời và gửi lại giữ một mã, người đính kèm và thời điểm đầu tiên', async () => {
    const results = await Promise.all([registerEmergencyVndmsAttestation(payload), registerEmergencyVndmsAttestation(payload)]);
    expect(results[0].attestationId).toBe(results[1].attestationId);
    const retried = await registerEmergencyVndmsAttestation({ ...payload, publicationUrl: 'https://VNDMS.GOV.VN:443/publications/flood-1', evidenceCid: ' bafy-document ' });
    expect(retried).toMatchObject({ attestationId: results[0].attestationId, attachedAt: results[0].attachedAt, attachedBy: 'reg-1', publicationUrl: payload.publicationUrl });
    expect(await attestationModel.countDocuments()).toBe(1);
  });

  it('người khác không nhận lại hoặc ghi đè chứng thực ban đầu', async () => {
    const original = await registerEmergencyVndmsAttestation(payload);
    mocks.user.mockResolvedValue({ id: 'reg-2', role: 'regulatory', accountStatus: 'ACTIVE' });
    await expect(registerEmergencyVndmsAttestation({ ...payload, attachedBy: 'reg-2' })).rejects.toMatchObject({ statusCode: 409, errorCode: 'DUPLICATE_SUBMISSION' });
    expect(await attestationModel.findOne().lean()).toMatchObject({ attestationId: original.attestationId, attachedBy: 'reg-1', attachedAt: original.attachedAt });
  });

  it.each([null, { role: 'admin', accountStatus: 'ACTIVE' }, { role: 'regulatory', accountStatus: 'SUSPENDED' }, { role: 'regulatory', accountStatus: 'ACTIVE', isSybil: true }])('chặn actor không còn quyền tại service: %o', async user => {
    mocks.user.mockResolvedValue(user);
    await expect(registerEmergencyVndmsAttestation(payload)).rejects.toMatchObject({ statusCode: 403 });
    expect(await attestationModel.countDocuments()).toBe(0);
  });

  it('người đang sở hữu dự án không được chứng thực cho chính dự án đó', async () => {
    mocks.project.mockResolvedValue({ projectId: '123', organizationId: 'reg-1' });
    await expect(registerEmergencyVndmsAttestation(payload)).rejects.toMatchObject({ statusCode: 403 });
    expect(await attestationModel.countDocuments()).toBe(0);
  });

  it('không ghi chứng thực cho dự án không tồn tại', async () => {
    mocks.project.mockResolvedValue(null);
    await expect(registerEmergencyVndmsAttestation(payload)).rejects.toMatchObject({ statusCode: 404 });
    expect(await attestationModel.countDocuments()).toBe(0);
  });

  it.each(['invalid', 'http://vndms.gov.vn/a', 'https://vndms.gov.vn.evil.example/a', 'https://evil.vndms.gov.vn/a',
    'https://user:password@vndms.gov.vn/a', 'https://vndms.gov.vn:8443/a', 'javascript:alert(1)'])('không nhận URL ngoài nguồn công khai: %s', async publicationUrl => {
    await expect(registerEmergencyVndmsAttestation({ ...payload, publicationUrl })).rejects.toMatchObject({ statusCode: 400 });
    expect(mocks.project).not.toHaveBeenCalled(); expect(mocks.user).not.toHaveBeenCalled();
    expect(await attestationModel.countDocuments()).toBe(0);
  });

  it('một chứng thực chỉ tạo được một CERF khi hai request cạnh tranh, bên thua nhận 409', async () => {
    const attestation = await registerEmergencyVndmsAttestation(payload);
    const input = { projectId: '123', createdBy: 'org-1', vendorId: 'vendor-1', amount: 1000, category: 'CLEAN_WATER' as const,
      timeCriticalAt: new Date(Date.now() + 3600000), timeCriticalBasis: 'Cần cấp nước theo báo cáo hiện trường.', vndmsAttestationId: attestation.attestationId };
    const results = await Promise.allSettled([createEmergencyDisbursementRequest(input), createEmergencyDisbursementRequest(input)]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find(result => result.status === 'rejected')).toMatchObject({ reason: { statusCode: 409, errorCode: 'DUPLICATE_SUBMISSION' } });
    expect(await EmergencyDisbursementMongoModel.countDocuments()).toBe(1);
    expect(await EmergencyDisbursementMongoModel.findOne().lean()).toMatchObject({ vndmsAttachedBy: 'reg-1', vndmsEvidenceCid: payload.evidenceCid, vndmsPublicationUrl: payload.publicationUrl });
  });
});
