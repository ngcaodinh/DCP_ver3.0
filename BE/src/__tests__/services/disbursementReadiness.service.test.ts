import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectRecord } from '../../models/projectModel';

const mocks = vi.hoisted(() => ({ verification: vi.fn() }));
vi.mock('../../models/disbursementFieldVerificationModel', () => ({ findDisbursementFieldVerification: mocks.verification }));
vi.mock('../../services/qf-ranking.service', () => ({ getProjectTrustAdjustedQfScores: vi.fn() }));
import { computeDisbursementReadiness } from '../../services/disbursementPriority.service';

/** Chỉ các trường hồ sơ đã lưu được dùng làm nguồn điểm, không nhận điểm từ client. */
function project(hasPlan = true): ProjectRecord {
  return { projectId: '123', milestonePlan: hasPlan ? [{}, {}, {}] : [], evidenceFiles: [{ cid: 'budget-cid' }] } as ProjectRecord;
}

describe('Milestone readiness from submitted evidence', () => {
  beforeEach(() => vi.resetAllMocks());

  it.each([
    [true, 'budget-cid', 1], [true, undefined, 0.5], [false, 'budget-cid', 0.5], [false, undefined, 0]
  ] as const)('đợt đầu chấm kế hoạch=%s và dự toán=%s thành tỷ lệ %s', async (hasPlan, budget, expected) => {
    expect(await computeDisbursementReadiness(project(hasPlan), 1, budget)).toEqual({ priorityMilestoneReadiness: expected, budgetEvidenceCid: budget ?? null });
    expect(mocks.verification).not.toHaveBeenCalled();
  });

  it('từ chối CID dự toán ngoài hồ sơ dự án và chuỗi quá dài', async () => {
    for (const cid of ['another-project-budget', 'a'.repeat(257)]) {
      await expect(computeDisbursementReadiness(project(), 1, cid)).rejects.toMatchObject({ errorCode: 'VALIDATION_ERROR' });
    }
  });

  it('đợt sau thiếu biên bản bị chặn thay vì nhận điểm không', async () => {
    mocks.verification.mockResolvedValue(null);
    await expect(computeDisbursementReadiness(project(), 2)).rejects.toMatchObject({ errorCode: 'FIELD_VERIFICATION_REQUIRED' });
    expect(mocks.verification).toHaveBeenCalledWith('123', 2);
  });

  it.each([
    [null, null, [], 0], ['vat', null, [], 1 / 3], ['vat', 'contract', [], 2 / 3],
    [null, null, [{ cid: 'photo-1' }, { cid: 'photo-2' }], 1 / 3],
    ['vat', 'contract', [{ cid: 'photo' }], 1]
  ])('đợt sau tính đúng tỷ lệ chứng từ, không cộng điểm theo số ảnh: %j', async (vatInvoiceCid, supplyContractCid, photos, expected) => {
    mocks.verification.mockResolvedValue({ vatInvoiceCid, supplyContractCid, photos });
    expect(await computeDisbursementReadiness(project(), 3)).toEqual({ priorityMilestoneReadiness: expected, budgetEvidenceCid: null });
    expect(mocks.verification).toHaveBeenCalledWith('123', 3);
  });
});
