import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthenticatedRequest } from '../../middleware/authenticationMiddleware';

const submit = vi.hoisted(() => vi.fn());
vi.mock('../../services/emergencyPostAudit.service', () => ({ submitEmergencyPostAuditEvidence: submit }));
vi.mock('../../services/emergencyDisbursement.service', () => ({ createEmergencyDisbursementRequest: vi.fn(), registerEmergencyVendor: vi.fn(), registerEmergencyVndmsAttestation: vi.fn() }));
import { handleSubmitEmergencyPostAudit } from '../../controllers/emergencyDisbursementController';

const body = { note: 'Đã cấp nước theo đúng kế hoạch cứu trợ đã khai.', clientSubmittedAt: '2026-09-25T01:00:00Z', photos: [{
  fileName: 'capture-123.jpg', mimeType: 'image/jpeg', contentBase64: 'aA==', gps: null, accuracyMeters: null, positioningSource: 'NONE',
  capturedAtClient: '2026-09-25T01:00:00Z', geolocationTimestamp: '2026-09-25T01:00:00Z', lowAccuracyOverride: false, overrideUnlockedAfterMs: null, lowAccuracyReason: null
}] };
const app = express();
app.use(express.json());
// Middleware quyền thật được kiểm ở route; fixture chỉ cấp actor để kiểm contract controller/service.
app.post('/:emergencyRequestId/post-audit', (req, _res, next) => { (req as AuthenticatedRequest).authenticatedUser = { userId: 'owner-1', role: 'organizations' }; next(); }, handleSubmitEmergencyPostAudit);

describe('CERF post-audit HTTP validation', () => {
  beforeEach(() => { vi.resetAllMocks(); submit.mockResolvedValue({ emergencyRequestId: 'cerf-1', status: 'POST_AUDIT_SUBMITTED', postAuditDeadline: '2026-10-09T01:00:00Z' }); });

  it('lấy owner từ phiên và chỉ trả trạng thái hậu kiểm, không tự báo đã mở khóa', async () => {
    const response = await request(app).post('/cerf-1/post-audit').send(body).expect(200);
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ organizationUserId: 'owner-1', emergencyRequestId: 'cerf-1', photos: expect.any(Array), evidenceCids: [] }));
    expect(response.body.data).toEqual({ emergencyRequestId: 'cerf-1', status: 'POST_AUDIT_SUBMITTED', postAuditDeadline: '2026-10-09T01:00:00Z' });
  });

  it.each([
    { ...body, photos: [] }, { ...body, photos: Array(6).fill(body.photos[0]) },
    { ...body, note: 'ngắn' }, { ...body, clientSubmittedAt: 'invalid' },
    { ...body, organizationUserId: 'another-owner' }, { evidenceCids: ['bafy-document'] }
  ])('từ chối payload thiếu, quá giới hạn hoặc tự khai actor', async payload => {
    await request(app).post('/cerf-1/post-audit').send(payload).expect(400);
    expect(submit).not.toHaveBeenCalled();
  });
});
