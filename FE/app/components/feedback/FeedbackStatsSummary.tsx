export interface FeedbackStatsSourceData {
  avgRating: number | null;
  totalCount: number;
}

export interface FeedbackStatsSummaryData {
  beneficiarySubmitted: FeedbackStatsSourceData;
  organizationReported: FeedbackStatsSourceData;
}

interface FeedbackStatsSummaryProps {
  stats: FeedbackStatsSummaryData | null;
}

/** Kiểm tra một nhóm thống kê trước khi hiển thị để không phát hành số liệu sai lệch. */
function isValidStatsSource(stats: FeedbackStatsSourceData): boolean {
  return (
    stats.avgRating !== null
    && Number.isFinite(stats.avgRating)
    && stats.avgRating >= 1
    && stats.avgRating <= 5
    && Number.isInteger(stats.totalCount)
    && stats.totalCount > 0
  );
}

/** Hiển thị hai dòng thống kê tách nguồn, tránh đánh đồng beneficiary tự gửi với báo cáo tổ chức. */
export default function FeedbackStatsSummary({ stats }: FeedbackStatsSummaryProps): React.ReactElement | null {
  if (!stats) return null;
  const hasBeneficiarySubmitted = isValidStatsSource(stats.beneficiarySubmitted);
  const hasOrganizationReported = isValidStatsSource(stats.organizationReported);
  if (!hasBeneficiarySubmitted && !hasOrganizationReported) return null;

  return (
    <div className="mb-6 space-y-1 text-sm font-medium text-slate-600" aria-label="Thống kê phản hồi theo nguồn">
      {hasBeneficiarySubmitted ? (
        <p>Người thụ hưởng tự gửi: {stats.beneficiarySubmitted.avgRating}★ · {stats.beneficiarySubmitted.totalCount} phản hồi</p>
      ) : null}
      {hasOrganizationReported ? (
        <p>Tổ chức báo cáo (đã xác thực): {stats.organizationReported.avgRating}★ · {stats.organizationReported.totalCount} phản hồi</p>
      ) : null}
    </div>
  );
}
