import { buildServerApiUrl } from '../../utils/serverApiClient';
import type {
  FeedbackStatsSourceData,
  FeedbackStatsSummaryData
} from '../../components/feedback/FeedbackStatsSummary';

/** Kiểm tra object động có phải record để đọc response API mà không dùng any. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Đọc và kiểm tra một nhóm thống kê được API tách theo nguồn feedback. */
function parseFeedbackStatsSource(value: unknown): FeedbackStatsSourceData | null {
  if (!isRecord(value)) return null;
  const { avgRating, totalCount } = value;
  if (
    (avgRating !== null && (
      typeof avgRating !== 'number'
      || !Number.isFinite(avgRating)
      || avgRating < 1
      || avgRating > 5
    ))
    || typeof totalCount !== 'number'
    || !Number.isInteger(totalCount)
    || totalCount < 0
  ) {
    return null;
  }
  return { avgRating, totalCount };
}

/** Lấy thống kê với timeout riêng để lỗi hoặc độ trễ của F3 không ảnh hưởng form feedback. */
export async function fetchFeedbackStats(
  projectId: string,
  clientIdentityHeaders: Record<string, string> = {}
): Promise<FeedbackStatsSummaryData | null> {
  const abortController = new AbortController();
  const timeoutHandle = setTimeout(() => abortController.abort(), 2_000);
  try {
    const response = await fetch(buildServerApiUrl(`/api/feedback/stats/${encodeURIComponent(projectId)}`), {
      cache: 'no-store',
      headers: clientIdentityHeaders,
      signal: abortController.signal
    });
    if (!response.ok) return null;
    const body = await response.json() as unknown;
    if (!isRecord(body) || body.success !== true || !isRecord(body.data)) return null;
    const beneficiarySubmitted = parseFeedbackStatsSource(body.data.beneficiarySubmitted);
    const organizationReported = parseFeedbackStatsSource(body.data.organizationReported);
    if (!beneficiarySubmitted || !organizationReported) return null;
    return { beneficiarySubmitted, organizationReported };
  } catch {
    return null;
  } finally {
    clearTimeout(timeoutHandle);
  }
}
