import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ start: vi.fn(), prepare: vi.fn(), submit: vi.fn(), recoveryStart: vi.fn(), recoveryPrepare: vi.fn(), recoverySubmit: vi.fn() }));
const gdacsMocks = vi.hoisted(() => ({ prepare: vi.fn(), submit: vi.fn() }));
vi.mock('../../services/emergencyCancellation.service', () => ({ startEmergencyCancellation: mocks.start, prepareEmergencyCancellationSignature: mocks.prepare, submitEmergencyCancellationSignature: mocks.submit }));
vi.mock('../../services/emergencyRecovery.service', () => ({ startEmergencyRecovery: mocks.recoveryStart, prepareEmergencyRecoverySignature: mocks.recoveryPrepare, submitEmergencyRecoverySignature: mocks.recoverySubmit }));
vi.mock('../../services/emergencyGdacsException.service', () => ({ prepareEmergencyGdacsSignature: gdacsMocks.prepare, submitEmergencyGdacsSignature: gdacsMocks.submit }));
import { handleStartEmergencyCancellation, handlePrepareEmergencyCancellationSignature, handleSubmitEmergencyCancellationSignature, handleStartEmergencyRecovery, handlePrepareEmergencyRecoverySignature, handleSubmitEmergencyRecoverySignature, handlePrepareEmergencyGdacsSignature, handleSubmitEmergencyGdacsSignature } from '../../controllers/emergencyWorkflowController';

const requestId = '11111111-1111-4111-8111-111111111111';
const signingRequestId = '22222222-2222-4222-8222-222222222222';
const reason = 'Nhu cầu cứu trợ đã được đáp ứng đầy đủ.';
const app = express();
app.use(express.json());
app.use((req, _res, next) => { if (req.headers.authorization) Object.assign(req, { authenticatedUser: { userId: 'admin' } }); next(); });
app.post('/:emergencyRequestId/cancellation', handleStartEmergencyCancellation);
app.post('/:emergencyRequestId/cancellation/signing-payload', handlePrepareEmergencyCancellationSignature);
app.post('/:emergencyRequestId/cancellation/signatures', handleSubmitEmergencyCancellationSignature);
app.post('/:emergencyRequestId/recovery', handleStartEmergencyRecovery);
app.post('/:emergencyRequestId/recovery/signing-payload', handlePrepareEmergencyRecoverySignature);
app.post('/:emergencyRequestId/recovery/signatures', handleSubmitEmergencyRecoverySignature);
app.post('/:emergencyRequestId/gdacs-exception/signing-payload', handlePrepareEmergencyGdacsSignature);
app.post('/:emergencyRequestId/gdacs-exception/signatures', handleSubmitEmergencyGdacsSignature);

describe('CERF cancellation HTTP input', () => {
  beforeEach(() => vi.resetAllMocks());
  it('cần actor và UUID trước khi gọi nghiệp vụ', async () => {
    await request(app).post(`/${requestId}/cancellation`).send({ reason }).expect(401);
    await request(app).post('/bad-id/cancellation').set('Authorization', 'test-session').send({ reason }).expect(400);
    expect(mocks.start).not.toHaveBeenCalled();
  });
  it.each([{ reason: 'ngắn' }, { reason, payoutStatus: 'NOT_STARTED' }, { reason: { $ne: null } }])('không nhận trạng thái chi hoặc object tùy ý trong body', async body => {
    await request(app).post(`/${requestId}/cancellation`).set('Authorization', 'test-session').send(body).expect(400);
    expect(mocks.start).not.toHaveBeenCalled();
  });
  it('chỉ truyền lý do đã trim và actor từ session', async () => {
    await request(app).post(`/${requestId}/cancellation`).set('Authorization', 'test-session').send({ reason: ` ${reason} ` }).expect(200);
    expect(mocks.start).toHaveBeenCalledWith('admin', requestId, reason);
  });
  it('challenge và chữ ký đi qua endpoint riêng, chặn domain do client gửi', async () => {
    mocks.prepare.mockResolvedValue({ signingRequestId });
    await request(app).post(`/${requestId}/cancellation/signing-payload`).set('Authorization', 'test-session').send({}).expect(200);
    expect(mocks.prepare).toHaveBeenCalledWith('admin', requestId);
    await request(app).post(`/${requestId}/cancellation/signatures`).set('Authorization', 'test-session').send({ signingRequestId, signature: '0x12', domain: {} }).expect(400);
    expect(mocks.submit).not.toHaveBeenCalled();
    await request(app).post(`/${requestId}/cancellation/signatures`).set('Authorization', 'test-session').send({ signingRequestId, signature: '0x12' }).expect(200);
    expect(mocks.submit).toHaveBeenCalledWith('admin', requestId, signingRequestId, '0x12');
  });

  it('mở recovery không cho sửa lý do, epoch hoặc trạng thái payout', async () => {
    await request(app).post(`/${requestId}/recovery`).send({}).expect(401);
    await request(app).post(`/${requestId}/recovery`).set('Authorization', 'test-session').send({ reason, recoveryCommitteeEpoch: '1' }).expect(400);
    expect(mocks.recoveryStart).not.toHaveBeenCalled();
    await request(app).post(`/${requestId}/recovery`).set('Authorization', 'test-session').send({}).expect(200);
    expect(mocks.recoveryStart).toHaveBeenCalledWith('admin', requestId);
  });

  it('chữ ký recovery có endpoint riêng và không nhận epoch từ client', async () => {
    mocks.recoveryPrepare.mockResolvedValue({ signingRequestId });
    await request(app).post(`/${requestId}/recovery/signing-payload`).set('Authorization', 'test-session').send({}).expect(200);
    expect(mocks.recoveryPrepare).toHaveBeenCalledWith('admin', requestId);
    await request(app).post(`/${requestId}/recovery/signatures`).set('Authorization', 'test-session').send({ signingRequestId, signature: '0x12', recoveryCommitteeEpoch: '1' }).expect(400);
    expect(mocks.recoverySubmit).not.toHaveBeenCalled();
    await request(app).post(`/${requestId}/recovery/signatures`).set('Authorization', 'test-session').send({ signingRequestId, signature: '0x12' }).expect(200);
    expect(mocks.recoverySubmit).toHaveBeenCalledWith('admin', requestId, signingRequestId, '0x12');
  });

  it('endpoint ngoại lệ lấy actor từ session và không nhận phiếu tự khai hoặc domain từ client', async () => {
    await request(app).post(`/${requestId}/gdacs-exception/signing-payload`).send({}).expect(401);
    gdacsMocks.prepare.mockResolvedValue({ signingRequestId });
    await request(app).post(`/${requestId}/gdacs-exception/signing-payload`).set('Authorization', 'test-session').send({}).expect(200);
    expect(gdacsMocks.prepare).toHaveBeenCalledWith('admin', requestId);
    await request(app).post(`/${requestId}/gdacs-exception/signatures`).set('Authorization', 'test-session').send({ signingRequestId, signature: '0x12', chairSigned: true }).expect(400);
    expect(gdacsMocks.submit).not.toHaveBeenCalled();
    await request(app).post(`/${requestId}/gdacs-exception/signatures`).set('Authorization', 'test-session').send({ signingRequestId, signature: '0x12' }).expect(200);
    expect(gdacsMocks.submit).toHaveBeenCalledWith('admin', requestId, signingRequestId, '0x12');
  });
});
