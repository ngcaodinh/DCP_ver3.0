import { describe, expect, it } from 'vitest';
import { PRIORITY_QUEUE_HOLIDAY_DATES } from '../../config/priorityQueueHolidayCalendar';
import { calculateMilestoneReadiness, calculatePriorityScore, calculatePriorityAgingFactor, countPendingBusinessDays, hasValidPriorityWeights } from '../../utils/priorityQueue';

describe('priority queue policy', () => {
  it('normalizes by maximum instead of minimum, including singleton and zero-score queues', () => {
    const now = new Date('2026-09-23T00:00:00Z');
    expect(calculatePriorityScore({ qfTrust: 40, milestoneReadiness: 0.8, pendingAt: now }, 100, now)).toMatchObject({ priorityQfNormalized: 0.4, priorityMilestoneReadiness: 0.8 });
    expect(calculatePriorityScore({ qfTrust: 40, milestoneReadiness: 0, pendingAt: now }, 40, now).priorityQfNormalized).toBe(1);
    const zero = calculatePriorityScore({ qfTrust: 0, milestoneReadiness: 0, pendingAt: now }, 0, now);
    expect(zero.priorityQfNormalized).toBe(0);
    expect(Number.isFinite(zero.priorityRank)).toBe(true);
    expect(calculatePriorityScore({ qfTrust: Infinity, milestoneReadiness: NaN, pendingAt: now }, NaN, now).priorityRank).toBe(0);
  });

  it('scores the actual ratio of unique required documents', () => {
    expect(calculateMilestoneReadiness(['a', 'b', 'c', 'd', 'e'], ['a', 'b', 'c', 'd'])).toBe(0.8);
    expect(calculateMilestoneReadiness(['a', 'b'], ['a', 'a', 'unrelated'])).toBe(0.5);
    expect(calculateMilestoneReadiness([], [])).toBe(0);
  });
  it('giu tong ba trong so bang mot', () => {
    expect(hasValidPriorityWeights()).toBe(true);
  });

  it('tinh AgingFactor tai cac moc da chot', () => {
    expect(calculatePriorityAgingFactor(5)).toBe(0);
    expect(calculatePriorityAgingFactor(10)).toBe(0.5);
    expect(calculatePriorityAgingFactor(15)).toBe(1);
    expect(calculatePriorityAgingFactor(100)).toBe(1);
  });

  it('bo qua cuoi tuan va ngay nghi Tet tu cau hinh', () => {
    const pendingAt = new Date('2026-02-13T08:00:00.000Z');
    const calculatedAt = new Date('2026-02-24T08:00:00.000Z');

    expect(PRIORITY_QUEUE_HOLIDAY_DATES.has('2026-02-16')).toBe(true);
    expect(countPendingBusinessDays(pendingAt, calculatedAt)).toBe(2);
  });
});
