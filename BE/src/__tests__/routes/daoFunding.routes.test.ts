import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ user: vi.fn(), create: vi.fn(), list: vi.fn(), prepare: vi.fn(), confirm: vi.fn(), recover: vi.fn() }));
vi.mock('../../models/authModel', () => ({ findUserById: mocks.user }));
// Nạp route thật không khởi tạo kết nối ZeroDev của các endpoint giải ngân ngoài phạm vi ca này.
vi.mock('../../services/zeroDevService', () => ({}));
vi.mock('../../services/daoFunding.service', () => ({ createDaoFunding: mocks.create, listDaoFunding: mocks.list, prepareDaoFunding: mocks.prepare, confirmDaoFunding: mocks.confirm, recoverDaoPaymentLink: mocks.recover }));
vi.mock('../../middleware/authenticationMiddleware', () => ({ createAuthenticationMiddleware: () => (req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (!req.headers.authorization) { res.status(401).json({ success: false }); return; }
  Object.assign(req, { authenticatedUser: { userId: 'admin', role: 'admin', authVersion: 1 } }); next();
} }));
vi.mock('../../middleware/rateLimitMiddleware', () => ({ createRateLimitMiddleware: () => (_req: express.Request, _res: express.Response, next: express.NextFunction) => next() }));
import { createDisbursementRoutes } from '../../routes/disbursementRoutes';
const fundingId = '11111111-1111-4111-8111-111111111111';

/** Chạy route/controller và middleware quyền thật, chỉ thay xác thực token và nguồn dữ liệu. */
function app() { const server = express(); server.use(express.json()); server.use('/api/disbursement', createDisbursementRoutes()); return server; }

describe('C1: API nạp DAO và quyền hiện hành', () => {
  beforeEach(() => { vi.resetAllMocks(); mocks.user.mockResolvedValue({ id: 'admin', role: 'admin', accountStatus: 'ACTIVE', authVersion: 1 }); mocks.list.mockResolvedValue({ items: [] }); });
  it('các endpoint nạp không cho truy cập khi chưa đăng nhập', async () => {
    await request(app()).get('/api/disbursement/emergency-funding').expect(401);
    await request(app()).post('/api/disbursement/emergency-funding').send({ fundingId, amountVnd: 10000 }).expect(401);
    await request(app()).post(`/api/disbursement/emergency-funding/${fundingId}/transaction`).send({}).expect(401);
    await request(app()).post(`/api/disbursement/emergency-funding/${fundingId}/confirm`).send({}).expect(401);
    await request(app()).post(`/api/disbursement/emergency-funding/${fundingId}/payment-link`).send({}).expect(401);
    expect(mocks.list).not.toHaveBeenCalled(); expect(mocks.create).not.toHaveBeenCalled();
  });
  it.each([
    { role: 'organizations', accountStatus: 'ACTIVE', authVersion: 1, status: 403 },
    { role: 'admin', accountStatus: 'SUSPENDED', authVersion: 1, status: 401 },
    { role: 'admin', accountStatus: 'ACTIVE', authVersion: 2, status: 401 },
    { role: 'admin', accountStatus: 'ACTIVE', authVersion: 1, isSybil: true, status: 403 }
  ])('quyền cũ hoặc tài khoản bị khóa bị từ chối: $status', async ({ status, ...user }) => {
    mocks.user.mockResolvedValue(user);
    await request(app()).get('/api/disbursement/emergency-funding').set('Authorization', 'test').expect(status);
    await request(app()).post('/api/disbursement/emergency-funding').set('Authorization', 'test').send({ fundingId, amountVnd: 10000 }).expect(status);
    expect(mocks.list).not.toHaveBeenCalled(); expect(mocks.create).not.toHaveBeenCalled();
  });
  it('không nhận trạng thái ngân hàng hoặc nội dung sửa quyền từ browser', async () => {
    await request(app()).post('/api/disbursement/emergency-funding').set('Authorization', 'test').send({ fundingId, amountVnd: 10000, bankConfirmedAt: new Date().toISOString() }).expect(400);
    expect(mocks.create).not.toHaveBeenCalled();
    await request(app()).post('/api/disbursement/emergency-funding').set('Authorization', 'test').send({ fundingId, amountVnd: 10000 }).expect(201);
    expect(mocks.create).toHaveBeenCalledWith('admin', fundingId, 10000);
  });
  it('UUID, số trang và hash không hợp lệ bị chặn trước nghiệp vụ', async () => {
    await request(app()).get('/api/disbursement/emergency-funding?page=-1').set('Authorization', 'test').expect(400);
    await request(app()).post('/api/disbursement/emergency-funding/not-uuid/transaction').set('Authorization', 'test').send({}).expect(400);
    await request(app()).post(`/api/disbursement/emergency-funding/${fundingId}/confirm`).set('Authorization', 'test').send({ transactionHash: 'bad' }).expect(400);
    expect(mocks.list).not.toHaveBeenCalled(); expect(mocks.prepare).not.toHaveBeenCalled(); expect(mocks.confirm).not.toHaveBeenCalled();
  });

  it('khôi phục link dùng mã server lưu, không nhận orderCode từ browser', async () => {
    await request(app()).post(`/api/disbursement/emergency-funding/${fundingId}/payment-link`).set('Authorization', 'test').send({ orderCode: '123' }).expect(400);
    expect(mocks.recover).not.toHaveBeenCalled();
    await request(app()).post(`/api/disbursement/emergency-funding/${fundingId}/payment-link`).set('Authorization', 'test').send({}).expect(200);
    expect(mocks.recover).toHaveBeenCalledWith('admin', fundingId);
  });
});
