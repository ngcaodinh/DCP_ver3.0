import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findProjectByProjectId: vi.fn(),
  findQfRoundById: vi.fn(),
  lockOpenQfRoundForAdvance: vi.fn(),
  findLatestSubmissionByOrganizationId: vi.fn(),
  findLatestQfSnapshotByProjectId: vi.fn(),
  sumPendingQfAdvancesByProjectId: vi.fn(),
  reserveQfAdvanceCapacity: vi.fn(),
  releaseQfAdvanceCapacity: vi.fn(),
  createQfAdvance: vi.fn(),
  findPendingQfAdvancesByRoundId: vi.fn(),
  settleQfAdvance: vi.fn()
}));

vi.mock('../../models/projectModel', () => ({ findProjectByProjectId: mocks.findProjectByProjectId }));
vi.mock('../../models/qfRoundModel', () => ({ findQfRoundById: mocks.findQfRoundById, lockOpenQfRoundForAdvance: mocks.lockOpenQfRoundForAdvance }));
vi.mock('../../models/organizationKycModel', () => ({ findLatestSubmissionByOrganizationId: mocks.findLatestSubmissionByOrganizationId }));
vi.mock('../../models/qfSnapshotModel', () => ({ findLatestQfSnapshotByProjectId: mocks.findLatestQfSnapshotByProjectId }));
vi.mock('../../models/qfAdvanceCapacityModel', () => ({
  reserveQfAdvanceCapacity: mocks.reserveQfAdvanceCapacity,
  releaseQfAdvanceCapacity: mocks.releaseQfAdvanceCapacity
}));
vi.mock('../../models/qfAdvanceModel', () => ({
  createQfAdvance: mocks.createQfAdvance,
  findPendingQfAdvancesByRoundId: mocks.findPendingQfAdvancesByRoundId,
  settleQfAdvance: mocks.settleQfAdvance,
  sumPendingQfAdvancesByProjectId: mocks.sumPendingQfAdvancesByProjectId
}));

import { createQfAdvanceRequest } from '../../services/qfAdvance.service';

/** Tạo payload đầy đủ với bảo lãnh còn hạn để test chỉ tập trung vào các gate tạm ứng. */
function createAdvancePayload() {
  return {
    projectId: 'project-1',
    roundId: 'round-1',
    beneficiaryLegalEntityId: 'organization-1',
    amount: 50_000_000,
    collateral: {
      guarantorLegalEntityId: 'guarantor-1',
      agreementNumber: 'BL-2026-01',
      guaranteedAmount: 50_000_000,
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      verifiedBy: 'regulatory-1',
      verifiedAt: new Date(),
      documentCid: 'bafy-guarantee'
    }
  };
}

describe('createQfAdvanceRequest', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-09-27T00:00:00Z'));
    mocks.findProjectByProjectId.mockResolvedValue({ projectId: 'project-1', organizationId: 'organization-1', status: 'ACTIVE' });
    mocks.findQfRoundById.mockResolvedValue({ roundId: 'round-1', status: 'OPEN', startAt: new Date(Date.now() - 60_000), endAt: new Date(Date.now() + 60_000) });
    mocks.lockOpenQfRoundForAdvance.mockResolvedValue(true);
    mocks.findLatestSubmissionByOrganizationId.mockResolvedValue({ status: 'APPROVED' });
    mocks.findLatestQfSnapshotByProjectId.mockResolvedValue({ qfMatching: 200_000_000 });
    mocks.sumPendingQfAdvancesByProjectId.mockResolvedValue(0);
    mocks.reserveQfAdvanceCapacity.mockResolvedValue(true);
    mocks.createQfAdvance.mockImplementation(async (record: unknown) => record);
  });
  afterEach(() => vi.useRealTimers());

  it.each(['collateral', 'round'])('không giữ hạn mức nếu %s hết hạn trong lúc đọc lịch sử matching', async boundary => {
    const payload = createAdvancePayload();
    payload.collateral.expiresAt = new Date(Date.now() + 30_000);
    const expiredAt = new Date(Date.now() + (boundary === 'collateral' ? 30_000 : 60_000));
    if (boundary === 'round') payload.collateral.expiresAt = new Date(Date.now() + 120_000);
    mocks.findLatestQfSnapshotByProjectId.mockImplementationOnce(async () => {
      vi.setSystemTime(expiredAt);
      return { qfMatching: 200_000_000 };
    });
    await expect(createQfAdvanceRequest(payload)).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(mocks.reserveQfAdvanceCapacity).not.toHaveBeenCalled();
    expect(mocks.createQfAdvance).not.toHaveBeenCalled();
  });

  it.each(['collateral', 'round'])('không insert nếu %s hết hạn sau khi reservation trả về', async boundary => {
    const payload = createAdvancePayload();
    payload.collateral.expiresAt = new Date(Date.now() + (boundary === 'collateral' ? 30_000 : 120_000));
    const expiredAt = new Date(Date.now() + (boundary === 'collateral' ? 30_000 : 60_000));
    mocks.reserveQfAdvanceCapacity.mockImplementationOnce(async () => { vi.setSystemTime(expiredAt); return true; });
    await expect(createQfAdvanceRequest(payload)).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(mocks.createQfAdvance).not.toHaveBeenCalled();
    expect(mocks.releaseQfAdvanceCapacity).not.toHaveBeenCalled();
  });

  it('dùng thời gian mới cho khóa Round và ghi nhận thay vì mốc trước các await', async () => {
    const payload = createAdvancePayload();
    const lockedAt = new Date(Date.now() + 10_000);
    const recordedAt = new Date(Date.now() + 20_000);
    mocks.findLatestQfSnapshotByProjectId.mockImplementationOnce(async () => { vi.setSystemTime(lockedAt); return { qfMatching: 200_000_000 }; });
    mocks.reserveQfAdvanceCapacity.mockImplementationOnce(async () => { vi.setSystemTime(recordedAt); return true; });
    const result = await createQfAdvanceRequest(payload);
    expect(mocks.lockOpenQfRoundForAdvance).toHaveBeenCalledWith('round-1', lockedAt, undefined);
    expect(result.disbursedAt).toEqual(recordedAt);
  });

  it('tạo advance đúng biên 50% sau khi reservation atomic thành công', async () => {
    const advance = await createQfAdvanceRequest(createAdvancePayload());

    expect(mocks.reserveQfAdvanceCapacity).toHaveBeenCalledWith('project-1', 50_000_000, 100_000_000, 0, undefined);
    expect(mocks.createQfAdvance).toHaveBeenCalledWith(expect.objectContaining({
      projectId: 'project-1', settlementStatus: 'PENDING_SETTLEMENT', settledAmount: 0
    }), undefined);
    expect(advance.amount).toBe(50_000_000);
  });

  it('từ chối và không insert khi capacity atomic báo request đồng thời đã chiếm hết trần', async () => {
    mocks.reserveQfAdvanceCapacity.mockResolvedValue(false);

    await expect(createQfAdvanceRequest(createAdvancePayload()))
      .rejects.toMatchObject({ errorCode: 'CONFLICT', statusCode: 409 });

    expect(mocks.createQfAdvance).not.toHaveBeenCalled();
  });

  it('không nhận advance sau khi Round đã đóng để settlement không bỏ sót record mới', async () => {
    mocks.findQfRoundById.mockResolvedValue({ roundId: 'round-1', status: 'CLOSED' });

    await expect(createQfAdvanceRequest(createAdvancePayload()))
      .rejects.toMatchObject({ errorCode: 'CONFLICT', statusCode: 409 });

    expect(mocks.reserveQfAdvanceCapacity).not.toHaveBeenCalled();
  });

  it('để transaction rollback khi insert lỗi, không giải phóng ngoài transaction', async () => {
    const error = new Error('Mongo unavailable');
    mocks.createQfAdvance.mockRejectedValue(error);

    await expect(createQfAdvanceRequest(createAdvancePayload())).rejects.toThrow(error);

    expect(mocks.releaseQfAdvanceCapacity).not.toHaveBeenCalled();
  });

  it.each([
    { organizationId: 'another-owner', status: 'ACTIVE' },
    { organizationId: 'organization-1', status: 'FROZEN' }
  ])('chặn sai chủ dự án hoặc dự án không hoạt động: %j', async project => {
    mocks.findProjectByProjectId.mockResolvedValue(project);
    await expect(createQfAdvanceRequest(createAdvancePayload())).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(mocks.reserveQfAdvanceCapacity).not.toHaveBeenCalled();
  });

  it('chặn pháp nhân bảo lãnh chưa được KYC', async () => {
    mocks.findLatestSubmissionByOrganizationId.mockImplementation(async (id: string) => ({ status: id === 'guarantor-1' ? 'PENDING' : 'APPROVED' }));
    await expect(createQfAdvanceRequest(createAdvancePayload())).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(mocks.createQfAdvance).not.toHaveBeenCalled();
  });

  it('chặn Round đóng giữa preflight và transaction giữ hạn mức', async () => {
    mocks.lockOpenQfRoundForAdvance.mockResolvedValue(false);
    await expect(createQfAdvanceRequest(createAdvancePayload())).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(mocks.reserveQfAdvanceCapacity).not.toHaveBeenCalled();
  });

  it('không nhận ngày bảo lãnh không hợp lệ từ caller nội bộ', async () => {
    const payload = createAdvancePayload();
    payload.collateral.expiresAt = new Date('invalid');
    await expect(createQfAdvanceRequest(payload)).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(mocks.createQfAdvance).not.toHaveBeenCalled();
  });
});
