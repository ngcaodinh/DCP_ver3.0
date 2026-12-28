import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CERF_LIFE_SAVING_CATEGORIES } from '../../constants/cerfPolicy';
import { ApplicationError } from '../../utils/applicationError';

const mocks = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('../../services/emergencyDisbursement.service', () => ({ createEmergencyDisbursementRequest: mocks.create, registerEmergencyVendor: vi.fn(), registerEmergencyVndmsAttestation: vi.fn() }));
vi.mock('../../services/emergencyPostAudit.service', () => ({ submitEmergencyPostAuditEvidence: vi.fn() }));
import { handleCreateEmergencyDisbursement } from '../../controllers/emergencyDisbursementController';

const payload = { projectId: '123', vendorId: '11111111-1111-4111-8111-111111111111', amount: 1000,
  timeCriticalAt: '2026-09-26T00:00:00Z', timeCriticalBasis: 'Cần sơ cứu theo xác nhận tại hiện trường.',
  category: 'MEDICAL_EMERGENCY', vndmsAttestationId: '22222222-2222-4222-8222-222222222222' };
const app = express(); app.use(express.json());
app.post('/emergency', (req, _res, next) => { Object.assign(req, { authenticatedUser: { userId: 'owner', role: 'organizations' } }); next(); }, handleCreateEmergencyDisbursement);

describe('CERF creation HTTP validation', () => {
  beforeEach(() => { vi.resetAllMocks(); mocks.create.mockResolvedValue({ emergencyRequestId: 'request', status: 'PENDING_APPROVAL', gdacsEvidence: { eventId: '123' } }); });

  it.each(CERF_LIFE_SAVING_CATEGORIES)('nhận đúng một danh mục cứu sinh %s và lấy creator từ phiên', async category => {
    const response = await request(app).post('/emergency').send({ ...payload, category, createdBy: 'attacker', bankAccountNumber: 'injected-account' });
    expect(response.status).toBe(201);
    expect(mocks.create).toHaveBeenCalledWith({ ...payload, category, createdBy: 'owner', timeCriticalAt: new Date(payload.timeCriticalAt) });
    expect(response.body.data.status).toBe('PENDING_APPROVAL');
  });

  it.each([undefined, null, 'OTHER', 'medical_emergency', ['CLEAN_WATER', 'EMERGENCY_FOOD']])('chặn danh mục thiếu hoặc không thuộc enum: %j', async category => {
    const response = await request(app).post('/emergency').send({ ...payload, category });
    expect(response.status).toBe(400);
    expect(response.body.errorCode).toBe('VALIDATION_ERROR');
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it.each([{ timeCriticalAt: 'invalid' }, { timeCriticalBasis: '   ' }, { vndmsAttestationId: undefined }, { vendorId: 'not-a-uuid' }])('chặn hồ sơ thiếu căn cứ hoặc tham chiếu độc lập: %j', async override => {
    const response = await request(app).post('/emergency').send({ ...payload, ...override });
    expect(response.status).toBe(400);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it.each([['GDACS_UNAVAILABLE', 503], ['CONFLICT', 409]] as const)('giữ mã %s để phân biệt nguồn lỗi với hồ sơ không đủ điều kiện', async (code, status) => {
    mocks.create.mockRejectedValue(new ApplicationError('Chưa đủ bằng chứng vùng thiên tai.', status, code));
    const response = await request(app).post('/emergency').send(payload);
    expect(response.status).toBe(status);
    expect(response.body.errorCode).toBe(code);
    expect(response.body.success).toBe(false);
  });

  it.each([{ gdacsFallbackReason: 'Căn cứ ngoại lệ đủ dài nhưng thiếu thời điểm.' }, { disasterFromAt: '2026-09-25T00:00:00Z' }, { gdacsFallbackReason: 'ngắn', disasterFromAt: '2026-09-25T00:00:00Z' }])('ngoại lệ phải có đủ hai trường hợp lệ: %j', async fallback => {
    await request(app).post('/emergency').send({ ...payload, ...fallback }).expect(400);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('không nhận outage/phiếu do client khai; response phân biệt hồ sơ đang chờ ngoại lệ', async () => {
    const reason = 'VNDMS xác nhận vùng ảnh hưởng, đề nghị ngoại lệ khi lỗi nguồn.';
    mocks.create.mockResolvedValue({ emergencyRequestId: 'request', status: 'PENDING_APPROVAL', gdacsEvidence: null, gdacsException: { reason } });
    const response = await request(app).post('/emergency').send({ ...payload, gdacsFallbackReason: reason, disasterFromAt: '2026-09-25T00:00:00Z', gdacsException: { approved: true }, outageObservedAt: '2026-09-25' }).expect(201);
    expect(mocks.create).toHaveBeenCalledWith({ ...payload, createdBy: 'owner', timeCriticalAt: new Date(payload.timeCriticalAt), gdacsFallbackReason: reason, disasterFromAt: new Date('2026-09-25T00:00:00Z') });
    expect(response.body.data).toMatchObject({ requiresGdacsException: true, gdacsEvidence: null });
    expect(response.body.message).toContain('ngoại lệ GDACS');
  });
});
