import {
  PRIORITY_AGING_FULL_BUSINESS_DAYS,
  PRIORITY_AGING_START_BUSINESS_DAYS,
  PRIORITY_WEIGHT_AGING,
  PRIORITY_WEIGHT_MILESTONE_READINESS,
  PRIORITY_WEIGHT_QF_TRUST
} from '../constants/priorityQueuePolicy';
import { PRIORITY_QUEUE_HOLIDAY_DATES } from '../config/priorityQueueHolidayCalendar';

/** Trả về khoá ngày UTC cố định để đối chiếu cuối tuần và lịch nghỉ không bị lệch timezone server. */
function toUtcDateKey(value: Date): string {
  return value.toISOString().slice(0, 10);
}

/** Kiểm tra một ngày UTC có phải ngày làm việc theo cuối tuần và lịch nghỉ cấu hình hay không. */
function isBusinessDay(value: Date, holidayDates: ReadonlySet<string>): boolean {
  const dayOfWeek = value.getUTCDay();
  return dayOfWeek !== 0 && dayOfWeek !== 6 && !holidayDates.has(toUtcDateKey(value));
}

/** Đếm ngày làm việc hoàn chỉnh sau thời điểm hồ sơ vào PENDING đến thời điểm tính điểm. */
export function countPendingBusinessDays(
  pendingAt: Date,
  calculatedAt: Date,
  holidayDates: ReadonlySet<string> = PRIORITY_QUEUE_HOLIDAY_DATES
): number {
  if (calculatedAt <= pendingAt) return 0;
  const cursor = new Date(Date.UTC(pendingAt.getUTCFullYear(), pendingAt.getUTCMonth(), pendingAt.getUTCDate()));
  const endDate = new Date(Date.UTC(calculatedAt.getUTCFullYear(), calculatedAt.getUTCMonth(), calculatedAt.getUTCDate()));
  cursor.setUTCDate(cursor.getUTCDate() + 1);
  let businessDays = 0;
  while (cursor <= endDate) {
    if (isBusinessDay(cursor, holidayDates)) businessDays++;
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return businessDays;
}

/** Tính AgingFactor bị chặn trong [0, 1] để hồ sơ chờ lâu không thể bỏ qua chứng từ hoặc QF. */
export function calculatePriorityAgingFactor(businessDaysPending: number): number {
  if (!Number.isFinite(businessDaysPending) || businessDaysPending <= PRIORITY_AGING_START_BUSINESS_DAYS) return 0;
  if (businessDaysPending >= PRIORITY_AGING_FULL_BUSINESS_DAYS) return 1;
  return (businessDaysPending - PRIORITY_AGING_START_BUSINESS_DAYS)
    / (PRIORITY_AGING_FULL_BUSINESS_DAYS - PRIORITY_AGING_START_BUSINESS_DAYS);
}

/** Kiểm tra bất biến tổng trọng số của PriorityRank để thay đổi chính sách không làm lệch thang điểm. */
export function hasValidPriorityWeights(): boolean {
  return Math.abs(
    PRIORITY_WEIGHT_QF_TRUST + PRIORITY_WEIGHT_MILESTONE_READINESS + PRIORITY_WEIGHT_AGING - 1
  ) < Number.EPSILON;
}

export interface PriorityScoreInput {
  qfTrust: number;
  milestoneReadiness: number;
  pendingAt: Date;
}
export interface PriorityScoreComponents {
  priorityQfTrust: number;
  priorityQfNormalized: number;
  priorityMilestoneReadiness: number;
  priorityAging: number;
  priorityRank: number;
  priorityComputedAt: Date;
}

/** Chuẩn hóa theo max toàn hàng đợi; max bằng 0 luôn cho điểm QF bằng 0 kể cả chỉ một hồ sơ. */
export function calculatePriorityScore(input: PriorityScoreInput, maximumQfTrust: number, calculatedAt: Date): PriorityScoreComponents {
  const qfTrust = Number.isFinite(input.qfTrust) && input.qfTrust > 0 ? input.qfTrust : 0;
  const qfNormalized = Number.isFinite(maximumQfTrust) && maximumQfTrust > 0 ? Math.min(1, qfTrust / maximumQfTrust) : 0;
  const readiness = Number.isFinite(input.milestoneReadiness) ? Math.min(1, Math.max(0, input.milestoneReadiness)) : 0;
  const aging = calculatePriorityAgingFactor(countPendingBusinessDays(input.pendingAt, calculatedAt));
  return {
    priorityQfTrust: qfTrust, priorityQfNormalized: qfNormalized, priorityMilestoneReadiness: readiness,
    priorityAging: aging, priorityRank: PRIORITY_WEIGHT_QF_TRUST * qfNormalized + PRIORITY_WEIGHT_MILESTONE_READINESS * readiness + PRIORITY_WEIGHT_AGING * aging,
    priorityComputedAt: calculatedAt
  };
}

/** Tỷ lệ chứng từ có thật theo danh mục cố định; thiếu chứng từ không làm cả điểm về 0. */
export function calculateMilestoneReadiness(requiredItems: readonly string[], submittedItems: readonly string[]): number {
  const required = new Set(requiredItems);
  if (!required.size) return 0;
  const submitted = new Set(submittedItems);
  return [...required].filter(item => submitted.has(item)).length / required.size;
}
