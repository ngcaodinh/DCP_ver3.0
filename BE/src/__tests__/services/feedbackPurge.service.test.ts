import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findPurge: vi.fn(),
  findSnapshotPayloads: vi.fn(),
  hardDelete: vi.fn(),
  createSnapshot: vi.fn(),
  deleteExpiredSnapshots: vi.fn(),
  encryptSnapshot: vi.fn(),
  invalidate: vi.fn()
}));

vi.mock('../../models/beneficiaryFeedbackModel', () => ({
  findSoftDeletedFeedbackForPurge: mocks.findPurge,
  findSoftDeletedFeedbackSnapshotPayloadsForPurge: mocks.findSnapshotPayloads,
  hardDeleteBeneficiaryFeedbackByIds: mocks.hardDelete
}));
vi.mock('../../models/feedbackPurgeSnapshotModel', () => ({
  createFeedbackPurgeSnapshot: mocks.createSnapshot,
  deleteExpiredFeedbackPurgeSnapshots: mocks.deleteExpiredSnapshots
}));
vi.mock('../../services/feedbackPurgeSnapshotCrypto.service', () => ({ encryptFeedbackPurgeSnapshot: mocks.encryptSnapshot }));
vi.mock('../../services/publicFeedback.service', () => ({ invalidatePublicFeedbackStatsCache: mocks.invalidate }));

import { purgeExpiredFeedbackSnapshots, purgeSoftDeletedFeedback } from '../../services/feedbackPurge.service';

const DAY = 24 * 60 * 60 * 1000;
const now = new Date('2026-08-15T00:00:00.000Z');

function record(feedbackId: string, deletedAt: Date, projectId = 'project-1') {
  return { feedbackId, projectId, deletedAt };
}

describe('feedbackPurge.service', () => {
  beforeEach(() => {
    mocks.findPurge.mockReset();
    mocks.findSnapshotPayloads.mockReset();
    mocks.hardDelete.mockReset();
    mocks.createSnapshot.mockReset();
    mocks.deleteExpiredSnapshots.mockReset();
    mocks.encryptSnapshot.mockReset();
    mocks.invalidate.mockReset();
    mocks.findSnapshotPayloads.mockImplementation(async (feedbackIds: string[]) => feedbackIds.map(feedbackId => ({ feedbackId })));
    mocks.encryptSnapshot.mockImplementation(payload => 'encrypted:' + payload.feedbackId);
    mocks.createSnapshot.mockResolvedValue({ snapshotId: 'snapshot-1' });
  });

  it('chỉ purge record quá 30 ngày, không đụng record 29 ngày và invalidate project theo lô', async () => {
    const records = [
      record('old', new Date(now.getTime() - 31 * DAY), 'project-old'),
      record('recent', new Date(now.getTime() - 29 * DAY), 'project-recent')
    ];
    mocks.findPurge.mockImplementation(async (cutoff: Date) => records.filter(item => item.deletedAt <= cutoff));
    mocks.hardDelete.mockImplementation(async (ids: string[]) => {
      const deletedIds = new Set(ids);
      const before = records.length;
      for (let index = records.length - 1; index >= 0; index -= 1) {
        if (deletedIds.has(records[index].feedbackId)) records.splice(index, 1);
      }
      return before - records.length;
    });

    const result = await purgeSoftDeletedFeedback({ now, batchSize: 10 });

    expect(result.cutoff.toISOString()).toBe('2026-07-16T00:00:00.000Z');
    expect(result.scanned).toBe(1);
    expect(result.purged).toBe(1);
    expect(records.map(item => item.feedbackId)).toEqual(['recent']);
    expect(mocks.invalidate).toHaveBeenCalledWith('project-old');
  });

  it('tôn trọng batchSize/maxBatches và báo hasMore khi còn backlog', async () => {
    mocks.findPurge
      .mockResolvedValueOnce([record('fb-1', new Date(now.getTime() - 31 * DAY)), record('fb-2', new Date(now.getTime() - 32 * DAY))])
      .mockResolvedValueOnce([record('fb-3', new Date(now.getTime() - 33 * DAY))]);
    mocks.hardDelete.mockResolvedValue(2);

    const result = await purgeSoftDeletedFeedback({ now, batchSize: 2, maxBatches: 1 });

    expect(mocks.findPurge).toHaveBeenCalledTimes(1);
    expect(mocks.hardDelete).toHaveBeenCalledWith(['fb-1', 'fb-2'], result.cutoff);
    expect(result.hasMore).toBe(true);
  });

  it('truyền cutoff vào hard delete để model re-check trạng thái hiện tại', async () => {
    const selected = [record('restored-during-purge', new Date(now.getTime() - 31 * DAY))];
    mocks.findPurge.mockResolvedValueOnce(selected);
    mocks.hardDelete.mockResolvedValueOnce(0);

    const result = await purgeSoftDeletedFeedback({ now, batchSize: 10 });

    expect(result.scanned).toBe(1);
    expect(result.purged).toBe(0);
    expect(mocks.hardDelete).toHaveBeenCalledWith(['restored-during-purge'], result.cutoff);
  });

  it('lưu snapshot mã hoá trước khi hard delete và đặt hạn một năm kể từ purge', async () => {
    mocks.findPurge.mockResolvedValueOnce([record('snapshot-first', new Date(now.getTime() - 31 * DAY), 'project-1')]);
    mocks.findSnapshotPayloads.mockResolvedValueOnce([{ feedbackId: 'snapshot-first', comment: 'nội dung gốc' }]);
    mocks.hardDelete.mockResolvedValueOnce(1);

    await purgeSoftDeletedFeedback({ now, batchSize: 10 });

    expect(mocks.encryptSnapshot).toHaveBeenCalledWith(expect.objectContaining({ feedbackId: 'snapshot-first' }));
    expect(mocks.createSnapshot).toHaveBeenCalledWith(expect.objectContaining({
      feedbackId: 'snapshot-first',
      encryptedPayload: 'encrypted:snapshot-first',
      expiresAt: new Date('2027-08-15T00:00:00.000Z')
    }));
    expect(mocks.hardDelete).toHaveBeenCalledWith(['snapshot-first'], expect.any(Date));
  });

  it('uỷ quyền worker xoá snapshot hết hạn cho model, nơi filter retentionHoldReason được áp dụng', async () => {
    mocks.deleteExpiredSnapshots.mockResolvedValue(3);

    await expect(purgeExpiredFeedbackSnapshots(now, 9_999)).resolves.toBe(3);
    expect(mocks.deleteExpiredSnapshots).toHaveBeenCalledWith(now, 5_000);
  });
});
