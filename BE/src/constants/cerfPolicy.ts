/** Cửa sổ tối đa để một yêu cầu CERF còn được xem là cấp bách. */
export const CERF_TIME_CRITICAL_MAX_HOURS = 72;

/** Thời hạn hậu kiểm áp dụng thống nhất cho mọi danh mục cứu sinh. */
export const CERF_POST_AUDIT_DEADLINE_DAYS = 14;

/** Thời gian tối thiểu từ lúc whitelist đến lúc nhà cung cấp được nhận tiền khẩn cấp. */
export const CERF_VENDOR_WHITELIST_WAIT_DAYS = 7;

/** Danh mục hành động cứu sinh đóng; không có nhánh OTHER để tránh vô hiệu hoá điều kiện CERF. */
export const CERF_LIFE_SAVING_CATEGORIES = [
  'MEDICAL_EMERGENCY',
  'CLEAN_WATER',
  'EMERGENCY_FOOD',
  'EVACUATION_TRANSPORT',
  'LIFE_JACKET_AND_RESCUE_GEAR'
] as const;

/** Kiểu danh mục hành động cứu sinh hợp lệ cho một yêu cầu CERF. */
export type CerfLifeSavingCategory = typeof CERF_LIFE_SAVING_CATEGORIES[number];

/** Tập loại thiên tai GDACS có thể thoả mãn yêu cầu giải ngân trong 72 giờ. */
export const CERF_GDACS_EVENT_TYPES = ['FL', 'TC', 'EQ'] as const;
