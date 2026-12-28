'use client';

import { type ReactElement, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { buildSameOriginApiUrl, fetchApi } from '@/app/utils/apiClient';

interface QueueRow { requestId: string; projectId: string; amount: number; priorityRank?: number; priorityQfNormalized?: number; priorityMilestoneReadiness?: number; priorityAging?: number; priorityComputedAt?: string }
interface ExceptionRow { exceptionId: string; requestId: string; actorUserId: string; actorRole: string; reason: string; createdAt: string; bypassedCount: number }
interface QueueData { queue: QueueRow[]; exceptions: ExceptionRow[]; hasMore: boolean; hasMoreExceptions: boolean }
const BUTTON_CLASS = 'min-h-11 rounded-xl border border-emerald-200 px-3 py-2 text-sm font-medium text-[#0e7c6b] hover:bg-emerald-50 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200 disabled:cursor-not-allowed disabled:opacity-40';
const actorLabels: Record<string, string> = { executive_chair: 'Chủ tịch', executive_member: 'Ủy viên', admin: 'Quản trị viên', regulatory: 'Cơ quan giám sát' };

/** Chuẩn hóa trang công khai cùng giới hạn API; URL sai quay về trang đầu. */
function readPage(value: string | null): number {
  const page = Number(value);
  return Number.isSafeInteger(page) && page >= 1 && page <= 10_000 ? page : 1;
}

/** Điểm chưa tính phải được phân biệt với điểm bằng không trên cổng kiểm chứng. */
function formatScore(value: number | undefined): string {
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(3) : '—';
}

/** Hiển thị công khai điểm ưu tiên và mọi ngoại lệ; không yêu cầu token đăng nhập. */
export function DisbursementQueuePanel(): ReactElement {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const page = readPage(params.get('queuePage'));
  const exceptionPage = readPage(params.get('queueExceptionPage'));
  /** Chuyển trang mà giữ lựa chọn QF và bộ lọc minh bạch khác, không kéo trang về đầu. */
  function navigate(key: string, value: number): void {
    const next = new URLSearchParams(params.toString());
    if (value === 1) next.delete(key); else next.set(key, String(value));
    router.push(`${pathname}${next.size ? `?${next.toString()}` : ''}`, { scroll: false });
  }
  const query = useQuery({ queryKey: ['public-disbursement-queue', page, exceptionPage], queryFn: async ({ signal }) => (await fetchApi<QueueData>(buildSameOriginApiUrl(`/api/transparency/disbursement-queue?page=${page}&exceptionPage=${exceptionPage}`), { signal })).data, refetchInterval: 30_000 });
  const queuePagination = (page > 1 || query.data?.hasMore) && <nav aria-label="Phân trang hàng đợi" className="mt-3 flex flex-wrap items-center gap-3"><button className={BUTTON_CLASS} disabled={page === 1 || query.isFetching} onClick={() => navigate('queuePage', page - 1)}>Trang trước</button><span className="text-sm">Trang {page}</span><button className={BUTTON_CLASS} disabled={!query.data?.hasMore || query.isFetching || page >= 10_000} onClick={() => navigate('queuePage', page + 1)}>Trang sau</button></nav>;
  return <section className="mx-auto my-8 min-w-0 max-w-7xl rounded-2xl border border-emerald-900/10 bg-white p-4 shadow-sm sm:p-5" aria-labelledby="public-priority-heading">
    <h2 id="public-priority-heading" className="text-xl font-bold">Thứ tự ưu tiên giải ngân</h2>
    <p className="mt-2 text-sm text-slate-600">Điểm = 45% QF chuẩn hóa + 35% mức đầy đủ hồ sơ + 20% thời gian chờ. CERF có luồng riêng.</p>
    {query.isPending && <div className="mt-4 h-32 animate-pulse rounded-lg bg-slate-100" aria-label="Đang tải hàng đợi" />}
    {query.isError && <div role="alert" className="mt-3 rounded-xl bg-red-50 p-3 text-sm text-red-700"><p>Không thể tải hàng đợi.{query.data ? ' Đang hiển thị dữ liệu lần tải trước.' : ''}</p><button type="button" disabled={query.isFetching} onClick={() => void query.refetch()} className={`${BUTTON_CLASS} mt-2`}>Thử lại</button></div>}
    {query.data && <>
      {!!query.data.queue.length && <div role="region" aria-label="Điểm ưu tiên hàng đợi" tabIndex={0} className="mt-4 overflow-x-auto rounded-xl border border-slate-200 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200"><table className="w-full text-left text-sm"><caption className="sr-only">Hàng đợi giải ngân theo điểm giảm dần. Dấu gạch ngang là điểm chưa có dữ liệu.</caption>
        <thead><tr>{['Yêu cầu', 'Dự án', 'Số tiền (VNĐ)', 'Điểm', 'QF', 'Hồ sơ', 'Chờ'].map(label => <th key={label} className="p-2" scope="col">{label}</th>)}</tr></thead>
        <tbody>{query.data.queue.map(row => <tr key={row.requestId} className="border-t border-slate-100"><td className="max-w-64 break-all p-2 font-mono">{row.requestId}</td><td className="p-2">{row.projectId}</td><td className="p-2">{row.amount?.toLocaleString('vi-VN')}</td>{[row.priorityRank, row.priorityQfNormalized, row.priorityMilestoneReadiness, row.priorityAging].map((score, index) => <td key={index} className="p-2 font-mono">{formatScore(score)}</td>)}</tr>)}</tbody>
      </table></div>}
      {!query.data.queue.length && <p className="mt-3 text-sm text-slate-600">{page === 1 ? 'Không có hồ sơ đang chờ.' : 'Không có hồ sơ trên trang này.'}</p>}
      {queuePagination}
      <h3 className="mt-6 font-bold">Ngoại lệ vượt hàng</h3>
      <p className="mt-1 text-sm text-slate-600">Giới hạn toàn hệ thống: 2 lần mỗi tháng theo giờ Việt Nam.</p>
      {!query.data.exceptions.length && <p className="mt-3 text-sm">Chưa có ngoại lệ trên trang này.</p>}
      {query.data.exceptions.map(item => <article key={item.exceptionId} className="mt-3 rounded-xl border border-amber-200 p-3">
        <p className="break-words font-semibold">{item.requestId} — vượt {item.bypassedCount} hồ sơ</p>
        <p className="mt-1 whitespace-pre-wrap break-words text-sm">{item.reason}</p>
        <p className="mt-2 text-xs text-slate-600">{actorLabels[item.actorRole] || 'Người có quyền'} · {new Date(item.createdAt).toLocaleString('vi-VN')}</p>
        <details className="mt-1"><summary className="min-h-11 cursor-pointer rounded-lg py-2 text-sm text-slate-600 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200">Thông tin người mở</summary><p className="break-all font-mono text-xs text-slate-600">{item.actorUserId}</p></details>
        <BypassedRequests exceptionId={item.exceptionId} />
      </article>)}
    </>}
    {!query.data && queuePagination}
    {(exceptionPage > 1 || query.data?.hasMoreExceptions) && <nav aria-label="Phân trang ngoại lệ" className="mt-3 flex flex-wrap items-center gap-3"><button className={BUTTON_CLASS} disabled={exceptionPage === 1 || query.isFetching} onClick={() => navigate('queueExceptionPage', exceptionPage - 1)}>Ngoại lệ trước</button><span className="text-sm">Trang {exceptionPage}</span><button className={BUTTON_CLASS} disabled={!query.data?.hasMoreExceptions || query.isFetching || exceptionPage >= 10_000} onClick={() => navigate('queueExceptionPage', exceptionPage + 1)}>Ngoại lệ sau</button></nav>}
  </section>;
}

/** Tải danh sách bị vượt khi người đọc mở chi tiết, tránh query thừa cho mọi ngoại lệ. */
function BypassedRequests({ exceptionId }: { exceptionId: string }): ReactElement {
  const [open, setOpen] = useState(false);
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const pageKey = `queueBypassPage_${exceptionId}`;
  const page = readPage(params.get(pageKey));
  /** Lưu trang theo từng ngoại lệ để tải lại vẫn đối chiếu đúng nhóm hồ sơ bị vượt. */
  function changePage(nextPage: number): void {
    const next = new URLSearchParams(params.toString());
    if (nextPage === 1) next.delete(pageKey); else next.set(pageKey, String(nextPage));
    router.push(`${pathname}${next.size ? `?${next.toString()}` : ''}`, { scroll: false });
  }
  const query = useQuery({ queryKey: ['public-disbursement-bypasses', exceptionId, page], enabled: open, queryFn: async ({ signal }) => (await fetchApi<{ items: Array<{ requestId: string; priorityRank: number }>; hasMore: boolean }>(buildSameOriginApiUrl(`/api/transparency/disbursement-queue/exceptions/${encodeURIComponent(exceptionId)}/bypasses?page=${page}`), { signal })).data });
  return <details className="mt-2" onToggle={event => setOpen(event.currentTarget.open)}><summary className="min-h-11 cursor-pointer rounded-lg py-2 text-sm font-medium text-[#0e7c6b] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200">Xem hồ sơ bị vượt</summary>
    {query.isPending && open && <div role="status" aria-label="Đang tải hồ sơ bị vượt" className="mt-2 h-16 animate-pulse rounded-xl bg-slate-100" />}
    {query.isError && <div role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-700"><p>Không thể tải dấu vết.{query.data ? ' Đang hiển thị dữ liệu lần tải trước.' : ''}</p><button className={`${BUTTON_CLASS} mt-2`} disabled={query.isFetching} onClick={() => void query.refetch()}>Thử lại</button></div>}
    {query.data && <>{query.data.items.length ? <ul className="mt-2 space-y-2 break-words text-sm">{query.data.items.map(item => <li key={item.requestId}>{item.requestId} · điểm {formatScore(item.priorityRank)}</li>)}</ul> : <p className="mt-2 text-sm text-slate-600">Không có hồ sơ bị vượt trên trang này.</p>}</>}
    {(page > 1 || query.data?.hasMore) && <nav aria-label="Phân trang hồ sơ bị vượt" className="mt-3 flex flex-wrap items-center gap-3"><button className={BUTTON_CLASS} disabled={page === 1 || query.isFetching} onClick={() => changePage(page - 1)}>Trước</button><span className="text-sm">Trang {page}</span><button className={BUTTON_CLASS} disabled={!query.data?.hasMore || query.isFetching || page >= 10_000} onClick={() => changePage(page + 1)}>Sau</button></nav>}
  </details>;
}
