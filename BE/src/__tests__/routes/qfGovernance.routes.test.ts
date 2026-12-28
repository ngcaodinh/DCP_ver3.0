import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ user: vi.fn(), advances: vi.fn(), create: vi.fn() }));
vi.mock('../../models/authModel', () => ({ findUserById: mocks.user }));
vi.mock('../../models/qfAdvanceModel', () => ({ listQfAdvances: mocks.advances }));
vi.mock('../../services/qfAdvance.service', () => ({ createQfAdvanceRequest: mocks.create }));
vi.mock('../../middleware/authenticationMiddleware', () => ({
  createAuthenticationMiddleware: () => (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (!req.headers.authorization) { res.status(401).json({ success: false }); return; }
    Object.assign(req, { authenticatedUser: { userId: 'operator', role: 'admin', authVersion: 1 } }); next();
  },
  createOptionalAuthenticationMiddleware: () => (_req: express.Request, _res: express.Response, next: express.NextFunction) => next()
}));
vi.mock('../../middleware/rateLimitMiddleware', () => ({ createRateLimitMiddleware: () => (_req: express.Request, _res: express.Response, next: express.NextFunction) => next() }));

import { createRankingRoutes } from '../../routes/rankingRoutes';

/** Dựng route thật cùng middleware quyền hiện hành; chỉ thay DB và bộ xác minh token. */
function app(): express.Express {
  const server = express(); server.use(express.json()); server.use('/api/rankings', createRankingRoutes()); return server;
}

describe('QF advance governance access', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.user.mockResolvedValue({ id: 'operator', role: 'admin', accountStatus: 'ACTIVE', authVersion: 1, isSybil: false });
    mocks.advances.mockResolvedValue({ items: [], hasMore: false });
  });

  it('không công khai sổ ứng cho phiên chưa đăng nhập', async () => {
    expect((await request(app()).get('/api/rankings/qf-advances?roundId=round')).status).toBe(401);
    expect(mocks.advances).not.toHaveBeenCalled();
  });

  it.each([
    { role: 'organizations', accountStatus: 'ACTIVE', authVersion: 1, isSybil: false, expected: 403 },
    { role: 'admin', accountStatus: 'ACTIVE', authVersion: 2, isSybil: false, expected: 401 },
    { role: 'regulatory', accountStatus: 'ACTIVE', authVersion: 1, isSybil: true, expected: 403 }
  ])('chặn quyền cũ hoặc tài khoản bị gắn cờ: %j', async ({ expected, ...user }) => {
    mocks.user.mockResolvedValue(user);
    const response = await request(app()).get('/api/rankings/qf-advances?roundId=round').set('Authorization', 'test');
    expect(response.status).toBe(expected);
    expect(mocks.advances).not.toHaveBeenCalled();
  });

  it('xác thực phân trang trước khi đọc sổ', async () => {
    const response = await request(app()).get('/api/rankings/qf-advances?roundId=round&page=0').set('Authorization', 'test');
    expect(response.status).toBe(400);
    expect(mocks.advances).not.toHaveBeenCalled();
  });

  it('cho phép cơ quan giám sát hiện hành đọc đúng Round và trang', async () => {
    mocks.user.mockResolvedValue({ role: 'regulatory', accountStatus: 'ACTIVE', authVersion: 1 });
    const response = await request(app()).get('/api/rankings/qf-advances?roundId=round&page=2').set('Authorization', 'test');
    expect(response.status).toBe(200);
    expect(mocks.advances).toHaveBeenCalledWith('round', 2);
  });
});
