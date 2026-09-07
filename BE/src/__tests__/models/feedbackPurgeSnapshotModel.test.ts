import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  deleteExpiredFeedbackPurgeSnapshots,
  findFeedbackPurgeSnapshotForAuthorizedRead,
  FeedbackPurgeSnapshotMongoModel
} from '../../models/feedbackPurgeSnapshotModel';

describe('feedbackPurgeSnapshotModel', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('chỉ chọn và xoá snapshot đã hết hạn khi không có retention hold', async () => {
    const now = new Date('2026-09-03T00:00:00.000Z');
    const find = vi.spyOn(FeedbackPurgeSnapshotMongoModel, 'find').mockReturnValue({
      sort: () => ({ limit: () => ({ select: () => ({ lean: () => ({ exec: vi.fn().mockResolvedValue([{ snapshotId: 'snapshot-expired' }]) }) }) }) })
    } as never);
    const deleteMany = vi.spyOn(FeedbackPurgeSnapshotMongoModel, 'deleteMany').mockReturnValue({
      exec: vi.fn().mockResolvedValue({ deletedCount: 1 })
    } as never);

    await expect(deleteExpiredFeedbackPurgeSnapshots(now, 50)).resolves.toBe(1);
    expect(find).toHaveBeenCalledWith({ expiresAt: { $ne: null, $lte: now }, retentionHoldReason: null });
    expect(deleteMany).toHaveBeenCalledWith({
      snapshotId: { $in: ['snapshot-expired'] },
      expiresAt: { $ne: null, $lte: now },
      retentionHoldReason: null
    });
  });

  it('không cho phép đọc ciphertext khi snapshot đã đến mốc hết hạn dù worker chưa chạy', async () => {
    const findOne = vi.spyOn(FeedbackPurgeSnapshotMongoModel, 'findOne').mockReturnValue({
      select: () => ({ lean: () => ({ exec: vi.fn().mockResolvedValue(null) }) })
    } as never);

    await expect(findFeedbackPurgeSnapshotForAuthorizedRead('snapshot-expired')).resolves.toBeNull();
    expect(findOne).toHaveBeenCalledWith(expect.objectContaining({
      snapshotId: 'snapshot-expired',
      $or: [{ expiresAt: null }, { expiresAt: { $gt: expect.any(Date) } }]
    }));
  });
});
