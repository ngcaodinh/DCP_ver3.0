import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ user: vi.fn(), create: vi.fn(), list: vi.fn(), detail: vi.fn(), prepare: vi.fn(), submit: vi.fn(), apply: vi.fn() }));
vi.mock('../../models/authModel', () => ({ findUserById: mocks.user }));
vi.mock('../../services/zeroDevService', () => ({}));
vi.mock('../../services/treasuryCorrection.service', () => ({ createTreasuryCorrection: mocks.create, listTreasuryCorrections: mocks.list,
  getTreasuryCorrection: mocks.detail, prepareTreasuryCorrectionSignature: mocks.prepare, submitTreasuryCorrectionSignature: mocks.submit, applyTreasuryCorrection: mocks.apply }));
vi.mock('../../middleware/authenticationMiddleware', () => ({ createAuthenticationMiddleware: () => (req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (!req.headers.authorization) { res.status(401).json({ success: false }); return; }
  Object.assign(req, { authenticatedUser: { userId: 'actor', role: 'admin', authVersion: 1 } }); next();
} }));
vi.mock('../../middleware/rateLimitMiddleware', () => ({ createRateLimitMiddleware: () => (_req: express.Request, _res: express.Response, next: express.NextFunction) => next() }));
import { createDisbursementRoutes } from '../../routes/disbursementRoutes';
import { ApplicationError } from '../../utils/applicationError';
const correctionId = '11111111-1111-4111-8111-111111111111';
const prefix = '/api/disbursement/treasury-corrections';

/** Chạy router, controller và middleware quyền thật với session fixture. */
function app() { const server = express(); server.use(express.json()); server.use('/api/disbursement', createDisbursementRoutes()); return server; }

describe('C1 route sửa đối soát sáu chữ ký', () => {
  beforeEach(() => { vi.resetAllMocks(); mocks.user.mockResolvedValue({ id: 'actor', role: 'admin', accountStatus: 'ACTIVE', authVersion: 1 }); });
  it('mọi endpoint bắt buộc đăng nhập', async () => {
    await request(app()).get(prefix).expect(401);
    await request(app()).get(`${prefix}/${correctionId}`).expect(401);
    for (const path of ['', `/${correctionId}/signing-payload`, `/${correctionId}/signatures`, `/${correctionId}/apply`]) await request(app()).post(prefix + path).send({}).expect(401);
  });
  it('quyền hiện hành tách lập/áp dụng của admin với ký của Ủy ban và Regulatory', async () => {
    await request(app()).post(`${prefix}/${correctionId}/signing-payload`).set('Authorization', 'test').send({}).expect(403);
    mocks.user.mockResolvedValue({ id: 'actor', role: 'regulatory', accountStatus: 'ACTIVE', authVersion: 1 });
    await request(app()).post(`${prefix}/${correctionId}/signing-payload`).set('Authorization', 'test').send({}).expect(200);
    expect(mocks.prepare).toHaveBeenCalledWith('actor', correctionId);
    await request(app()).post(`${prefix}/${correctionId}/apply`).set('Authorization', 'test').send({}).expect(403);
    await request(app()).post(prefix).set('Authorization', 'test').send({}).expect(403);
    mocks.user.mockResolvedValue({ id: 'actor', role: 'organizations', accountStatus: 'ACTIVE', authVersion: 1 });
    await request(app()).get(prefix).set('Authorization', 'test').expect(403);
  });
  it('từ chối số tiền, chứng cứ, nonce hoặc cờ bỏ qua chữ ký do browser tự khai', async () => {
    const input = { correctionId, fundingId: correctionId, reason: 'Kiểm tra và khôi phục bản ghi theo chứng từ gốc.' };
    await request(app()).post(prefix).set('Authorization', 'test').send({ ...input, amountVnd: '999' }).expect(400);
    await request(app()).post(prefix).set('Authorization', 'test').send(input).expect(201);
    expect(mocks.create).toHaveBeenCalledWith('actor', input);
    await request(app()).post(`${prefix}/${correctionId}/apply`).set('Authorization', 'test').send({ force: true }).expect(400);
    expect(mocks.apply).not.toHaveBeenCalled();
    mocks.user.mockResolvedValue({ id: 'actor', role: 'executive_member', accountStatus: 'ACTIVE', authVersion: 1 });
    await request(app()).post(`${prefix}/${correctionId}/signing-payload`).set('Authorization', 'test').send({ nonce: '1' }).expect(400);
    await request(app()).post(`${prefix}/${correctionId}/signatures`).set('Authorization', 'test').send({ signingRequestId: correctionId, signature: '0x0' }).expect(400);
    expect(mocks.prepare).not.toHaveBeenCalled(); expect(mocks.submit).not.toHaveBeenCalled();
  });
  it('UUID và pagination sai bị chặn trước service; phiếu hợp lệ đi đúng actor/hồ sơ', async () => {
    await request(app()).get(`${prefix}?page=0`).set('Authorization', 'test').expect(400);
    await request(app()).get(`${prefix}/bad`).set('Authorization', 'test').expect(400);
    expect(mocks.list).not.toHaveBeenCalled(); expect(mocks.detail).not.toHaveBeenCalled();
    mocks.user.mockResolvedValue({ id: 'actor', role: 'executive_chair', accountStatus: 'ACTIVE', authVersion: 1 });
    await request(app()).post(`${prefix}/${correctionId}/signatures`).set('Authorization', 'test').send({ signingRequestId: correctionId, signature: '0x12' }).expect(200);
    expect(mocks.submit).toHaveBeenCalledWith('actor', correctionId, correctionId, '0x12');
  });
  it('tài khoản bị khóa hoặc token cũ không đọc được hồ sơ', async () => {
    mocks.user.mockResolvedValue({ id: 'actor', role: 'admin', accountStatus: 'SUSPENDED', authVersion: 1 });
    await request(app()).get(prefix).set('Authorization', 'test').expect(401);
    mocks.user.mockResolvedValue({ id: 'actor', role: 'admin', accountStatus: 'ACTIVE', authVersion: 2 });
    await request(app()).get(`${prefix}/${correctionId}`).set('Authorization', 'test').expect(401);
    expect(mocks.list).not.toHaveBeenCalled(); expect(mocks.detail).not.toHaveBeenCalled();
  });

  it('chưa kiểm xong phiếu trả 503, không trả tiến độ hoặc kết quả áp dụng thành công giả', async () => {
    const failure = new ApplicationError('Chưa kiểm tra xong chữ ký, vui lòng thử lại.', 503, 'SIGNING_UNAVAILABLE');
    mocks.detail.mockRejectedValue(failure); mocks.apply.mockRejectedValue(failure);
    const detail = await request(app()).get(`${prefix}/${correctionId}`).set('Authorization', 'test').expect(503);
    const apply = await request(app()).post(`${prefix}/${correctionId}/apply`).set('Authorization', 'test').send({}).expect(503);
    expect(detail.body.success).toBe(false); expect(apply.body.success).toBe(false);
    expect(detail.body.data).toBeUndefined();
  });
});
