import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getLogger: vi.fn(() => ({ warn: vi.fn(), error: vi.fn() })),
  getDonationRecordQueue: vi.fn(),
  closeDonationRecordQueues: vi.fn(),
  moveDonationRecordJobToDlq: vi.fn(),
  recordDonationFromTransactionHash: vi.fn(),
  process: vi.fn(),
  on: vi.fn()
}));

vi.mock('../../config/logger', () => ({ getLogger: mocks.getLogger }));
vi.mock('../../queues/donationRecordQueue', () => ({
  getDonationRecordQueue: mocks.getDonationRecordQueue,
  closeDonationRecordQueues: mocks.closeDonationRecordQueues,
  moveDonationRecordJobToDlq: mocks.moveDonationRecordJobToDlq
}));
vi.mock('../../services/donationService', () => ({ recordDonationFromTransactionHash: mocks.recordDonationFromTransactionHash }));

import { processDonationRecordJob, startDonationRecordWorker, stopDonationRecordWorker } from '../../workers/donationRecordWorker';

describe('donationRecordWorker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getDonationRecordQueue.mockReturnValue({ process: mocks.process, on: mocks.on });
    mocks.closeDonationRecordQueues.mockResolvedValue(undefined);
    delete process.env.RUN_WORKERS;
  });

  afterEach(async () => {
    await stopDonationRecordWorker();
    delete process.env.RUN_WORKERS;
  });

  it('gọi service ghi nhận donation với payload đã lưu trong job', async () => {
    const data = { authenticatedUserId: 'user-1', projectId: '42', transactionHash: `0x${'b'.repeat(64)}`, isAnonymous: false };

    await processDonationRecordJob(data);

    expect(mocks.recordDonationFromTransactionHash).toHaveBeenCalledWith('user-1', '42', `0x${'b'.repeat(64)}`, false);
  });

  it('khởi động processor Bull với concurrency có giới hạn', () => {
    startDonationRecordWorker();

    expect(mocks.process).toHaveBeenCalledWith(8, expect.any(Function));
    expect(mocks.on).toHaveBeenCalledWith('failed', expect.any(Function));
  });

  it('đưa job vào DLQ khi đã hết số lần retry', async () => {
    let failedHandler: ((job: { data: { authenticatedUserId: string; projectId: string; transactionHash: string; isAnonymous: boolean }; attemptsMade: number; opts: { attempts: number }; id: string }, error: Error) => void) | undefined;
    mocks.on.mockImplementation((event, handler) => {
      if (event === 'failed') failedHandler = handler;
    });
    mocks.moveDonationRecordJobToDlq.mockResolvedValue(undefined);

    startDonationRecordWorker();
    failedHandler?.({ data: { authenticatedUserId: 'user-1', projectId: '42', transactionHash: `0x${'c'.repeat(64)}`, isAnonymous: false }, attemptsMade: 3, opts: { attempts: 3 }, id: 'job-1' }, new Error('RPC unavailable'));

    await vi.waitFor(() => expect(mocks.moveDonationRecordJobToDlq).toHaveBeenCalledWith(expect.objectContaining({ projectId: '42' }), 'job-1'));
  });
});
