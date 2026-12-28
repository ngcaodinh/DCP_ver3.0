import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../models/authModel', () => ({ findUserById: vi.fn(async () => ({ id: 'member', role: 'executive_member', accountStatus: 'ACTIVE', isSybil: false })) }));
vi.mock('../../middleware/rateLimitMiddleware', () => ({ createRateLimitMiddleware: () => (_req: express.Request, _res: express.Response, next: express.NextFunction) => next() }));
vi.mock('../../controllers/transparencyController', () => ({
  handleGetEmergencyVaultTransparency: vi.fn(), handleGetFoundationKycStatus: vi.fn(), handleGetPendingActivationProjectDetail: vi.fn(),
  handleGetPendingActivationProjects: vi.fn(), handleGetPublicFieldReport: vi.fn(), handleGetUnifiedTimeline: vi.fn()
}));
import { createTransparencyRoutes } from '../../routes/transparencyRoutes';
import { DisbursementMongoModel } from '../../models/disbursementModel';
import { DisbursementCommitteeVoteMongoModel } from '../../models/disbursementCommitteeVoteModel';
import { DisbursementPriorityQueueStateModel } from '../../models/disbursementPriorityQueueModel';
import { DisbursementQueueExceptionModel, DisbursementQueueExceptionQuotaModel, DisbursementQueueBypassModel } from '../../models/disbursementQueueExceptionModel';
import { openDisbursementPriorityVote } from '../../services/disbursementQueueGate.service';

let replica: MongoMemoryReplSet;
const models = [DisbursementMongoModel, DisbursementCommitteeVoteMongoModel, DisbursementPriorityQueueStateModel, DisbursementQueueExceptionModel, DisbursementQueueExceptionQuotaModel, DisbursementQueueBypassModel];
const app = express(); app.use('/api/transparency', createTransparencyRoutes());
const endpoint = '/api/transparency/disbursement-queue';

describe('Public priority queue and immutable exception trail', () => {
  beforeAll(async () => {
    replica = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(replica.getUri());
    await Promise.all(models.map(model => model.init()));
  }, 60_000);
  afterAll(async () => { await mongoose.disconnect(); await replica?.stop(); });
  beforeEach(async () => { await Promise.all(models.map(model => model.deleteMany({}))); });

  it('công khai ngoại lệ thật và toàn bộ hồ sơ bị vượt qua nhiều trang, không lộ ngân hàng hoặc ảnh', async () => {
    const createdAt = new Date();
    await DisbursementMongoModel.collection.insertMany(Array.from({ length: 28 }, (_, index) => ({
      requestId: `DS-${String(index).padStart(2, '0')}`, projectId: String(index + 1), amount: 100, batchIndex: 1, status: 'PENDING', createdAt,
      priorityQfTrust: 100 - index, priorityQfNormalized: 1 - index / 100, priorityMilestoneReadiness: 1,
      priorityAging: 0, priorityRank: 0.8 - index / 100, priorityComputedAt: createdAt, priorityVotingOpenedAt: null,
      beneficiaryBankAccount: { bankAccountNumber: 'private-account' }, evidencePhotos: [{ cid: 'private-photo' }],
      approvals: [{ signature: 'private-signature' }]
    })));
    await DisbursementCommitteeVoteMongoModel.collection.insertOne({ committeeVoteId: 'case', requestId: 'DS-27', status: 'PENDING',
      deadlineAt: new Date(Date.now() + 300_000), committeeSnapshot: [{ userId: 'member', role: 'executive_member' }], votes: [] });
    const reason = 'Ưu tiên theo căn cứ thực địa đã được Ủy ban kiểm tra.';
    await openDisbursementPriorityVote('DS-27', 'member', reason);

    const first = await request(app).get(endpoint);
    expect(first.status).toBe(200);
    expect(first.headers['cache-control']).toBe('no-store');
    expect(first.body.data.queue).toHaveLength(25);
    expect(first.body.data.queue.map((row: { requestId: string }) => row.requestId)).toEqual(Array.from({ length: 25 }, (_, index) => `DS-${String(index).padStart(2, '0')}`));
    expect(first.body.data).toMatchObject({ hasMore: true, hasMoreExceptions: false, exceptions: [{ requestId: 'DS-27', actorUserId: 'member', actorRole: 'executive_member', reason, bypassedCount: 27 }] });
    expect(first.text).not.toMatch(/private-account|private-photo|private-signature|beneficiaryBankAccount|evidencePhotos|approvals/);
    const second = await request(app).get(endpoint + '?page=2');
    expect(second.body.data.queue.map((row: { requestId: string }) => row.requestId)).toEqual(['DS-25', 'DS-26', 'DS-27']);
    expect(second.body.data.hasMore).toBe(false);
    const exceptionId = first.body.data.exceptions[0].exceptionId;
    const bypasses = await request(app).get(`${endpoint}/exceptions/${exceptionId}/bypasses`);
    expect(bypasses.status).toBe(200);
    expect(bypasses.body.data.items).toHaveLength(25);
    expect(bypasses.body.data.hasMore).toBe(true);
    const lastBypasses = await request(app).get(`${endpoint}/exceptions/${exceptionId}/bypasses?page=2`);
    expect(lastBypasses.body.data.items.map((row: { requestId: string }) => row.requestId)).toEqual(['DS-25', 'DS-26']);
    expect(lastBypasses.body.data.hasMore).toBe(false);
    expect([...bypasses.body.data.items, ...lastBypasses.body.data.items].map((row: { requestId: string }) => row.requestId)).not.toContain('DS-27');
  });

  it('trả hàng đợi rỗng công khai khi chưa có yêu cầu', async () => {
    const response = await request(app).get(endpoint);
    expect(response.status).toBe(200);
    expect(response.body.data).toEqual({ queue: [], exceptions: [], hasMore: false, hasMoreExceptions: false });
  });

  it.each(['?page=0', '?page=1.5', '?exceptionPage=10001', '/exceptions/not-a-uuid/bypasses'])('chặn tham số phân trang hoặc định danh sai: %s', async suffix => {
    const response = await request(app).get(endpoint + suffix);
    expect(response.status).toBe(400);
    expect(response.body.errorCode).toBe('VALIDATION_ERROR');
  });
});
