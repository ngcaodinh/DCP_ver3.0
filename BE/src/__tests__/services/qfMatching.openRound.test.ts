import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findQfRoundById: vi.fn(),
  findOverlappingPublishedQfRound: vi.fn(),
  transitionQfRoundStatus: vi.fn(),
  lockQfRoundOpeningTransaction: vi.fn()
}));

vi.mock('../../models/qfRoundModel', () => ({
  createQfRound: vi.fn(),
  findOverlappingPublishedQfRound: mocks.findOverlappingPublishedQfRound,
  findQfRoundById: mocks.findQfRoundById,
  transitionQfRoundStatus: mocks.transitionQfRoundStatus
}));
vi.mock('../../models/qfRoundOpeningLockModel', () => ({
  lockQfRoundOpeningTransaction: mocks.lockQfRoundOpeningTransaction
}));

import { closeQfRound, openQfRound } from '../../services/qfMatching.service';

describe('openQfRound', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.findQfRoundById.mockResolvedValue({
      roundId: 'round-1', status: 'DRAFT', startAt: new Date('2026-09-01T00:00:00.000Z'), endAt: new Date('2026-09-30T00:00:00.000Z')
    });
    mocks.findOverlappingPublishedQfRound.mockResolvedValue(null);
    mocks.transitionQfRoundStatus.mockResolvedValue({ roundId: 'round-1', status: 'OPEN' });
  });

  it('khóa transaction trước khi kiểm tra overlap và mở Round', async () => {
    const result = await openQfRound('round-1');

    expect(mocks.findOverlappingPublishedQfRound).toHaveBeenCalledWith(
      new Date('2026-09-01T00:00:00.000Z'),
      new Date('2026-09-30T00:00:00.000Z'),
      'round-1', undefined
    );
    expect(mocks.transitionQfRoundStatus).toHaveBeenCalledWith('round-1', 'DRAFT', 'OPEN', undefined);
    expect(mocks.lockQfRoundOpeningTransaction).toHaveBeenCalledOnce();
    expect(result.status).toBe('OPEN');
  });

  it.each(['OPEN', 'CLOSED', 'SETTLED'])('không nhận trùng cửa sổ với Round %s', async status => {
    mocks.findOverlappingPublishedQfRound.mockResolvedValue({ roundId: 'previous', status });
    await expect(openQfRound('round-1')).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(mocks.transitionQfRoundStatus).not.toHaveBeenCalled();
  });

  it('không đóng sớm khi cửa sổ đóng góp chưa kết thúc', async () => {
    mocks.findQfRoundById.mockResolvedValue({ status: 'OPEN', endAt: new Date(Date.now() + 60_000) });
    await expect(closeQfRound('round-1')).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(mocks.transitionQfRoundStatus).not.toHaveBeenCalled();
  });
});
