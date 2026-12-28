import { describe, expect, it } from 'vitest';
import { QF_PROJECT_CAP_BPS } from '../../constants/qfCapPolicy';
import { allocateQfMatchingPool } from '../../services/qfMatching.service';

describe('allocateQfMatchingPool', () => {
  it('trần 10% dùng số nguyên chính xác khi phép nhân basis point vượt miền an toàn', () => {
    const pool = 9_007_199_254_740_969;
    const result = allocateQfMatchingPool(pool, [{ projectId: 'large-pool', qfTotalScore: 1 }]);
    expect(result.matchingByProjectId.get('large-pool')).toBe(900_719_925_474_096);
    expect(BigInt(result.distributedAmount) + BigInt(result.undistributedAmount)).toBe(BigInt(pool));
  });

  it.each([8, 10, 11, 50])('pool cực đại với %s dự án giữ đúng trần và bảo toàn tiền nguyên', count => {
    const pool = Number.MAX_SAFE_INTEGER;
    const result = allocateQfMatchingPool(pool, Array.from({ length: count }, (_, index) => ({ projectId: `p-${index}`, qfTotalScore: index + 1 })));
    const amounts = [...result.matchingByProjectId.values()];
    const exactCap = BigInt(pool) * BigInt(QF_PROJECT_CAP_BPS) / 10_000n;
    expect(amounts.every(amount => Number.isSafeInteger(amount) && amount >= 0 && BigInt(amount) <= exactCap)).toBe(true);
    const exactTotal = amounts.reduce((sum, amount) => sum + BigInt(amount), 0n);
    expect(exactTotal).toBeLessThanOrEqual(BigInt(pool));
    expect(BigInt(result.distributedAmount)).toBe(exactTotal);
    expect(exactTotal + BigInt(result.undistributedAmount)).toBe(BigInt(pool));
  });

  it('điểm lớn hữu hạn không tạo Infinity ở phân bổ hoặc phần bị cắt', () => {
    const result = allocateQfMatchingPool(1000, [{ projectId: 'p', qfTotalScore: 1e308 }]);
    expect(result.matchingByProjectId.get('p')).toBe(100);
    expect(result.capExcludedByProjectId.get('p')).toBe(900);
  });

  it.each([['p', 'p'], ['p', 'q']])('từ chối tổng điểm tràn số cho các mã %s và %s', (first, second) => {
    expect(() => allocateQfMatchingPool(1000, [{ projectId: first, qfTotalScore: 1e308 }, { projectId: second, qfTotalScore: 1e308 }])).toThrow('Tổng điểm QF vượt miền số hữu hạn.');
  });

  it('dừng phân bổ nếu sai số tỷ lệ khiến tổng tiền nguyên vượt pool dù chỉ một DCT', () => {
    const scores = Array.from({ length: 11 }, (_, index) => ({ projectId: `p-${index}`, qfTotalScore: 0.1 }));
    expect(() => allocateQfMatchingPool(9_007_199_254_740_983, scores)).toThrow('Phân bổ Matching Pool vượt ngân sách sau làm tròn.');
  });

  it('phan bo theo ty le QF khi khong co du an nao cham tran', () => {
    const result = allocateQfMatchingPool(1_000, [
      { projectId: 'project-a', qfTotalScore: 1 },
      { projectId: 'project-b', qfTotalScore: 9 }
    ]);

    expect(QF_PROJECT_CAP_BPS).toBe(1_000);
    expect(result.matchingByProjectId.get('project-a')).toBe(100);
    expect(result.matchingByProjectId.get('project-b')).toBe(100);
    expect(result.distributedAmount).toBe(200);
    expect(result.undistributedAmount).toBe(800);
  });

  it('giu phan du trong pool khi Round co it hon muoi du an va tat ca deu cham tran', () => {
    const result = allocateQfMatchingPool(1_000, Array.from({ length: 8 }, (_, index) => ({
      projectId: `project-${index}`,
      qfTotalScore: 1
    })));

    expect([...result.matchingByProjectId.values()]).toEqual(Array.from({ length: 8 }, () => 100));
    expect(result.distributedAmount).toBe(800);
    expect(result.undistributedAmount).toBe(200);
  });

  it('phan bo lai phan du sau khi du an diem cao cham tran', () => {
    const result = allocateQfMatchingPool(1_000, [
      { projectId: 'project-high', qfTotalScore: 80 },
      { projectId: 'project-mid', qfTotalScore: 10 },
      { projectId: 'project-low', qfTotalScore: 10 },
      { projectId: 'project-4', qfTotalScore: 10 },
      { projectId: 'project-5', qfTotalScore: 10 },
      { projectId: 'project-6', qfTotalScore: 10 },
      { projectId: 'project-7', qfTotalScore: 10 },
      { projectId: 'project-8', qfTotalScore: 10 },
      { projectId: 'project-9', qfTotalScore: 10 },
      { projectId: 'project-10', qfTotalScore: 10 },
      { projectId: 'project-11', qfTotalScore: 10 }
    ]);

    expect(result.matchingByProjectId.get('project-high')).toBe(100);
    expect(result.capExcludedByProjectId.get('project-high')).toBeGreaterThan(0);
    expect(result.distributedAmount).toBeLessThanOrEqual(1_000);
    expect([...result.matchingByProjectId.values()].every(amount => amount <= 100)).toBe(true);
  });

  it('khong phan bo khi tat ca diem QF bang khong', () => {
    const result = allocateQfMatchingPool(500, [
      { projectId: 'project-a', qfTotalScore: 0 },
      { projectId: 'project-b', qfTotalScore: 0 }
    ]);

    expect(result.distributedAmount).toBe(0);
    expect(result.undistributedAmount).toBe(500);
  });
});
