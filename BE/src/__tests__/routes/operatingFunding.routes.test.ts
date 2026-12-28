import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ user: vi.fn(), create: vi.fn(), list: vi.fn(), recover: vi.fn() }));
vi.mock('../../models/authModel', () => ({ findUserById: mocks.user }));
vi.mock('../../services/zeroDevService', () => ({}));
vi.mock('../../services/operatingFunding.service', () => ({ createOperatingFunding: mocks.create, listOperatingFunding: mocks.list, recoverOperatingPaymentLink: mocks.recover, confirmOperatingBankDeposit: vi.fn() }));
vi.mock('../../middleware/authenticationMiddleware', () => ({ createAuthenticationMiddleware: () => (req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (!req.headers.authorization) { res.status(401).json({ success: false }); return; }
  Object.assign(req, { authenticatedUser: { userId: 'actor', role: 'organizations', authVersion: 1 } }); next();
} }));
vi.mock('../../middleware/rateLimitMiddleware', () => ({ createRateLimitMiddleware: () => (_req: express.Request, _res: express.Response, next: express.NextFunction) => next() }));
import { createDisbursementRoutes } from '../../routes/disbursementRoutes';
const fundingId = '11111111-1111-4111-8111-111111111111';
const base = '/api/disbursement/operating-funding';

/** Chạy router/controller và quyền hiện hành thật; chỉ thay phiên token và nguồn dữ liệu. */
function app() { const server = express(); server.use(express.json()); server.use('/api/disbursement', createDisbursementRoutes()); return server; }

describe('C1-F.2: API nạp kinh phí', () => {
  beforeEach(() => { vi.resetAllMocks(); mocks.user.mockResolvedValue({ id: 'actor', role: 'organizations', accountStatus: 'ACTIVE', authVersion: 1 }); mocks.list.mockResolvedValue({ items: [], hasMore: false }); });
  it('cả ba endpoint yêu cầu đăng nhập', async () => {
    await request(app()).get(base).expect(401);
    await request(app()).post(base).send({ fundingId, amountVnd: 10000 }).expect(401);
    await request(app()).post(`${base}/${fundingId}/payment-link`).send({}).expect(401);
    for (const operation of [mocks.list, mocks.create, mocks.recover]) expect(operation).not.toHaveBeenCalled();
  });
  it.each(['organizations', 'admin'])('chấp nhận quyền hiện hành %s, chủ tiền lấy từ phiên', async (role) => {
    mocks.user.mockResolvedValue({ id: 'actor', role, accountStatus: 'ACTIVE', authVersion: 1 });
    await request(app()).get(`${base}?page=2`).set('Authorization', 'test').expect(200);
    await request(app()).post(base).set('Authorization', 'test').send({ fundingId, amountVnd: 10000 }).expect(201);
    await request(app()).post(`${base}/${fundingId}/payment-link`).set('Authorization', 'test').send({}).expect(200);
    expect(mocks.list).toHaveBeenCalledWith('actor', 2);
    expect(mocks.create).toHaveBeenCalledWith('actor', fundingId, 10000);
    expect(mocks.recover).toHaveBeenCalledWith('actor', fundingId);
  });
  it.each([
    { role: 'donor', accountStatus: 'ACTIVE', authVersion: 1, status: 403 },
    { role: 'regulatory', accountStatus: 'ACTIVE', authVersion: 1, status: 403 },
    { role: 'organizations', accountStatus: 'SUSPENDED', authVersion: 1, status: 401 },
    { role: 'organizations', accountStatus: 'ACTIVE', authVersion: 2, status: 401 },
    { role: 'organizations', accountStatus: 'ACTIVE', authVersion: 1, isSybil: true, status: 403 }
  ])('kiểm tra lại tài khoản trước mọi thao tác: $role / $status', async ({ status, ...user }) => {
    mocks.user.mockResolvedValue(user);
    await request(app()).get(base).set('Authorization', 'test').expect(status);
    await request(app()).post(base).set('Authorization', 'test').send({ fundingId, amountVnd: 10000 }).expect(status);
    await request(app()).post(`${base}/${fundingId}/payment-link`).set('Authorization', 'test').send({}).expect(status);
    for (const operation of [mocks.list, mocks.create, mocks.recover]) expect(operation).not.toHaveBeenCalled();
  });
  it.each(['ownerId', 'ownerKind', 'bankConfirmedAt', 'orderCode'])('không nhận %s do browser tự khai', async (field) => {
    await request(app()).post(base).set('Authorization', 'test').send({ fundingId, amountVnd: 10000, [field]: 'forged' }).expect(400);
    expect(mocks.create).not.toHaveBeenCalled();
  });
  it.each([9999, -1, 10000.5, 9007199254740992, '10000'])('từ chối số tiền không hợp lệ %s', async (amountVnd) => {
    await request(app()).post(base).set('Authorization', 'test').send({ fundingId, amountVnd }).expect(400);
    expect(mocks.create).not.toHaveBeenCalled();
  });
  it('UUID, trang và dữ liệu khôi phục sai bị chặn trước nghiệp vụ', async () => {
    await request(app()).get(`${base}?page=-1`).set('Authorization', 'test').expect(400);
    await request(app()).post(base).set('Authorization', 'test').send({ fundingId: 'bad', amountVnd: 10000 }).expect(400);
    await request(app()).post(`${base}/bad/payment-link`).set('Authorization', 'test').send({}).expect(400);
    await request(app()).post(`${base}/${fundingId}/payment-link`).set('Authorization', 'test').send({ orderCode: '123' }).expect(400);
    for (const operation of [mocks.list, mocks.create, mocks.recover]) expect(operation).not.toHaveBeenCalled();
  });
});
