/** Trần đợt đầu tính trên tổng tiền quyên góp thô, chưa trừ khoản giữ lại. */
export const FIRST_BATCH_MAX_RAISED_BPS = 2500;
export const DISBURSEMENT_BASIS_POINTS = 10_000;
export const FIRST_BATCH_READINESS_ITEMS = ['PLAN', 'BUDGET'] as const;
export const LATER_BATCH_READINESS_ITEMS = ['VAT_INVOICE', 'SUPPLY_CONTRACT', 'FIELD_PHOTOS'] as const;
