import { CERF_POST_AUDIT_DEADLINE_DAYS, CERF_TIME_CRITICAL_MAX_HOURS } from '../constants/cerfPolicy';
import { ApplicationError } from './applicationError';

/** Kiểm tra mốc Time-Critical nằm trong khoảng mở CERF và nêu rõ đường Luồng 1 khi mốc quá xa. */
export function ensureCerfTimeCriticalWindow(timeCriticalAt: Date, now: Date = new Date()): void {
  if (!Number.isFinite(timeCriticalAt.getTime()) || !Number.isFinite(now.getTime())) {
    throw new ApplicationError('Mốc Time-Critical không hợp lệ.', 400, 'VALIDATION_ERROR');
  }
  const maximumTimeCriticalAt = now.getTime() + CERF_TIME_CRITICAL_MAX_HOURS * 60 * 60 * 1000;
  if (timeCriticalAt.getTime() <= now.getTime()) {
    throw new ApplicationError('Mốc Time-Critical đã qua nên không đủ điều kiện CERF.', 400, 'VALIDATION_ERROR');
  }
  if (timeCriticalAt.getTime() > maximumTimeCriticalAt) {
    throw new ApplicationError('Mốc Time-Critical vượt 72 giờ; vui lòng sử dụng Luồng 1 giải ngân thường.', 400, 'VALIDATION_ERROR');
  }
}

/** Tính hạn hậu kiểm từ thời điểm chi tiền thực tế, không dùng thời điểm tạo hồ sơ. */
export function calculateCerfPostAuditDeadline(disbursedAt: Date): Date {
  return new Date(disbursedAt.getTime() + CERF_POST_AUDIT_DEADLINE_DAYS * 24 * 60 * 60 * 1000);
}
