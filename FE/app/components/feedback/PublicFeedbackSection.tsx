import FeedbackStatsSummary, { type FeedbackStatsSummaryData } from './FeedbackStatsSummary';

export interface PublicFeedbackListItem {
  feedbackId: string;
  projectId: string;
  rating: number;
  comment: string;
  submittedAt: string;
  location?: string;
  source: 'batch' | 'public';
}

export interface PublicFeedbackPagination {
  page: number;
  totalPages: number;
  hasNextPage: boolean;
  hasPreviousPage: boolean;
}

interface PublicFeedbackSectionProps {
  feedbacks: PublicFeedbackListItem[];
  pagination: PublicFeedbackPagination | null;
  stats: FeedbackStatsSummaryData | null;
  isLoading: boolean;
  onPageChange: (page: number) => void;
}

/** Định dạng ngày gửi feedback theo locale Việt Nam và bỏ qua timestamp không hợp lệ. */
function formatSubmittedAt(value: string): string {
  const submittedAt = new Date(value);
  return Number.isNaN(submittedAt.getTime()) ? 'Không rõ thời điểm gửi' : submittedAt.toLocaleDateString('vi-VN');
}

/** Hiển thị nhãn nguồn rõ ràng để donor không hiểu sai provenance của feedback. */
function FeedbackSourceBadge({ source }: { source: PublicFeedbackListItem['source'] }): React.ReactElement {
  const isBeneficiarySubmitted = source === 'public';
  return (
    <span className={isBeneficiarySubmitted
      ? 'rounded-full bg-emerald-100 px-2 py-1 text-xs font-semibold text-emerald-800'
      : 'rounded-full bg-amber-100 px-2 py-1 text-xs font-semibold text-amber-800'}
    >
      {isBeneficiarySubmitted ? 'Người thụ hưởng tự gửi' : 'Tổ chức báo cáo'}
    </span>
  );
}

/** Hiển thị feedback đã được phép công khai cùng phân trang tối thiểu cho trang quyên góp. */
export default function PublicFeedbackSection({
  feedbacks,
  pagination,
  stats,
  isLoading,
  onPageChange
}: PublicFeedbackSectionProps): React.ReactElement | null {
  if (!isLoading && feedbacks.length === 0) return null;

  return (
    <section className="project-detail-section mb-6" aria-labelledby="public-feedback-heading">
      <h2 id="public-feedback-heading" className="project-detail-section-title">Phản hồi từ người thụ hưởng</h2>
      <div className="mt-3">
        <FeedbackStatsSummary stats={stats} />
      </div>
      {isLoading ? (
        <div className="space-y-3" aria-label="Đang tải phản hồi">
          <div className="h-24 animate-pulse rounded-xl bg-slate-100" />
          <div className="h-24 animate-pulse rounded-xl bg-slate-100" />
        </div>
      ) : (
        <div className="space-y-3">
          {feedbacks.map(feedback => (
            <article key={feedback.feedbackId} className="rounded-xl border border-slate-200 bg-white p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="font-semibold text-amber-500" aria-label={`${feedback.rating} trên 5 sao`}>
                    {'★'.repeat(feedback.rating)}
                  </span>
                  <FeedbackSourceBadge source={feedback.source} />
                </div>
                <time className="text-xs text-slate-500">{formatSubmittedAt(feedback.submittedAt)}</time>
              </div>
              <p className="mt-3 whitespace-pre-wrap text-sm leading-6 text-slate-700">{feedback.comment}</p>
              {feedback.location ? <p className="mt-2 text-xs text-slate-500">Khu vực: {feedback.location}</p> : null}
            </article>
          ))}
        </div>
      )}
      {pagination && pagination.totalPages > 1 ? (
        <nav className="mt-4 flex items-center justify-between gap-3" aria-label="Phân trang phản hồi">
          <button
            type="button"
            className="rounded-lg border border-slate-300 px-3 py-2 text-sm font-semibold text-slate-700 disabled:cursor-not-allowed disabled:opacity-50"
            onClick={() => onPageChange(pagination.page - 1)}
            disabled={!pagination.hasPreviousPage || isLoading}
          >
            Trang trước
          </button>
          <span className="text-sm text-slate-600">Trang {pagination.page}/{pagination.totalPages}</span>
          <button
            type="button"
            className="rounded-lg border border-slate-300 px-3 py-2 text-sm font-semibold text-slate-700 disabled:cursor-not-allowed disabled:opacity-50"
            onClick={() => onPageChange(pagination.page + 1)}
            disabled={!pagination.hasNextPage || isLoading}
          >
            Trang sau
          </button>
        </nav>
      ) : null}
    </section>
  );
}
