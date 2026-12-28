import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';
import type { AuthenticatedRequest } from '../../middleware/authenticationMiddleware';

const mocks = vi.hoisted(() => ({
  getLogger: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() })),
  enqueueDonationRecordJob: vi.fn()
}));

vi.mock('../../config/logger', () => ({ getLogger: mocks.getLogger }));
vi.mock('../../queues/donationRecordQueue', () => ({ enqueueDonationRecordJob: mocks.enqueueDonationRecordJob }));
vi.mock('../../services/donationService', () => ({
  executeOneClickDonation: vi.fn(),
  getDonationHistoryByProjectId: vi.fn(),
  getPublicDonationCampaignDetail: vi.fn(),
  getPublicDonationCampaigns: vi.fn(),
  getPublicDonorList: vi.fn(),
  syncDonationEventsFromBlockchain: vi.fn()
}));
vi.mock('../../services/liveFeedService', () => ({ getPublicLiveFeedTransactionList: vi.fn() }));

import { handleRecordDonationFromTransactionHash } from '../../controllers/donationController';

/** Tạo request record donation đã xác thực để kiểm tra hợp đồng HTTP queue-first. */
function createRequest(overrides: Partial<AuthenticatedRequest> = {}): AuthenticatedRequest {
  return {
    body: { projectId: '42', transactionHash: `0x${'a'.repeat(64)}`, isAnonymous: false },
    headers: { 'x-request-id': 'record-request-1' },
    authenticatedUser: { userId: 'user-1', role: 'donor' },
    ...overrides
  } as AuthenticatedRequest;
}

/** Tạo response Express chainable để kiểm tra status và payload trả về client. */
function createResponse(): Response {
  return { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() } as unknown as Response;
}

describe('handleRecordDonationFromTransactionHash queue-first', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.enqueueDonationRecordJob.mockResolvedValue({ enqueued: true, jobId: 'job-42' });
  });

  it('trả 202 sau khi Redis queue nhận job', async () => {
    const response = createResponse();

    await handleRecordDonationFromTransactionHash(createRequest(), response);

    expect(mocks.enqueueDonationRecordJob).toHaveBeenCalledWith({
      authenticatedUserId: 'user-1', projectId: '42', transactionHash: `0x${'a'.repeat(64)}`, isAnonymous: false
    });
    expect(response.status).toHaveBeenCalledWith(202);
    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({
      success: true,
      data: { jobId: 'job-42', status: 'QUEUED' },
      correlationId: 'record-request-1'
    }));
  });

  it('trả 503 khi queue không thể lưu bền job', async () => {
    mocks.enqueueDonationRecordJob.mockResolvedValue({ enqueued: false });
    const response = createResponse();

    await handleRecordDonationFromTransactionHash(createRequest(), response);

    expect(response.status).toHaveBeenCalledWith(503);
    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({
      success: false, errorCode: 'QUEUE_UNAVAILABLE', correlationId: 'record-request-1'
    }));
  });

  it('không enqueue khi request chưa xác thực', async () => {
    const response = createResponse();

    await handleRecordDonationFromTransactionHash(createRequest({ authenticatedUser: undefined }), response);

    expect(mocks.enqueueDonationRecordJob).not.toHaveBeenCalled();
    expect(response.status).toHaveBeenCalledWith(401);
  });

  it('từ chối payload không hợp lệ trước khi enqueue', async () => {
    const response = createResponse();

    await handleRecordDonationFromTransactionHash(createRequest({ body: { projectId: 'abc', transactionHash: 'invalid' } }), response);

    expect(mocks.enqueueDonationRecordJob).not.toHaveBeenCalled();
    expect(response.status).toHaveBeenCalledWith(400);
  });
});
