import { describe, expect, it } from 'vitest';
import { CERF_POST_AUDIT_DEADLINE_DAYS } from '../../constants/cerfPolicy';
import { calculateCerfPostAuditDeadline, ensureCerfTimeCriticalWindow } from '../../utils/cerfPolicy';

describe('CERF policy', () => {
  const now = new Date('2026-09-19T00:00:00.000Z');

  it('chap nhan moc time critical trong 72 gio', () => {
    expect(() => ensureCerfTimeCriticalWindow(new Date('2026-09-19T00:30:00.000Z'), now)).not.toThrow();
    expect(() => ensureCerfTimeCriticalWindow(new Date('2026-09-22T00:00:00.000Z'), now)).not.toThrow();
    expect(() => ensureCerfTimeCriticalWindow(new Date(now.getTime() + 1), now)).not.toThrow();
  });

  it('tu choi moc da qua hoac vuot 72 gio va huong sang Luong 1', () => {
    expect(() => ensureCerfTimeCriticalWindow(new Date('2026-09-19T00:00:00.000Z'), now)).toThrow(/đã qua/i);
    expect(() => ensureCerfTimeCriticalWindow(new Date('2026-09-22T00:00:01.000Z'), now)).toThrow(/Luồng 1/i);
    expect(() => ensureCerfTimeCriticalWindow(new Date('2026-09-22T00:00:00.001Z'), now)).toThrow(/Luồng 1/i);
    expect(() => ensureCerfTimeCriticalWindow(new Date('invalid'), now)).toThrow(/không hợp lệ/i);
  });

  it('dat han hau kiem dong nhat 14 ngay tu thoi diem chi', () => {
    const disbursedAt = new Date('2026-09-19T00:00:00.000Z');
    const deadline = calculateCerfPostAuditDeadline(disbursedAt);

    expect(CERF_POST_AUDIT_DEADLINE_DAYS).toBe(14);
    expect(deadline.toISOString()).toBe('2026-10-03T00:00:00.000Z');
  });
});
