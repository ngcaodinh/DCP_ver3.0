'use client';

import { type ReactElement } from 'react';
import { useQuery } from '@tanstack/react-query';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { buildSameOriginApiUrl, fetchApi } from '@/app/utils/apiClient';

export interface QfRoundSummary { roundId: string; name: string; status: 'DRAFT' | 'OPEN' | 'CLOSED' | 'SETTLED'; startAt: string; endAt: string; matchingPoolAmount: number }
interface MatchingSnapshot { projectId: string; totalDonation: number; qfTotalScore: number; qfMatching: number; capExcludedAmount: number }
const roundStatusLabels: Record<QfRoundSummary['status'], string> = { DRAFT: 'Bản nháp', OPEN: 'Đang mở', CLOSED: 'Đã đóng', SETTLED: 'Đã phân bổ' };
const pageButtonClass = 'min-h-11 rounded-xl border border-emerald-200 px-3 py-2 font-medium text-[#0e7c6b] hover:bg-emerald-50 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200 disabled:opacity-40';

/** Giới hạn trang trong cùng miền hợp lệ với API công khai. */
function readPage(value: string | null): number {
  const page = Number(value);
  return Number.isSafeInteger(page) && page >= 1 && page <= 10_000 ? page : 1;
}

/** Công khai QF, phần phân bổ và phần bị trần cắt theo snapshot đã chốt. */
export function QfMatchingPanel(): ReactElement {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const roundPage = readPage(params.get('qfRoundPage'));
  const roundId = params.get('qfRoundId') || '';
  const page = readPage(params.get('qfPage'));
  /** Giữ bộ lọc khác trong URL; khi đổi trang vòng phải bỏ bảng phân bổ của vòng trước. */
  function navigate(update: Record<string, string>): void {
    const next = new URLSearchParams(params.toString());
    Object.entries(update).forEach(([key, value]) => value ? next.set(key, value) : next.delete(key));
    router.push(`${pathname}?${next.toString()}`, { scroll: false });
  }
  const rounds = useQuery({ queryKey: ['public-qf-rounds', roundPage], queryFn: async () => (await fetchApi<{ items: QfRoundSummary[]; hasMore: boolean }>(buildSameOriginApiUrl(`/api/rankings/qf-rounds?page=${roundPage}`))).data });
  const snapshots = useQuery({ queryKey: ['public-qf-snapshots', roundId, page], enabled: Boolean(roundId), queryFn: async () => (await fetchApi<{ snapshots: MatchingSnapshot[]; hasMore: boolean }>(buildSameOriginApiUrl(`/api/rankings/qf-rounds/${encodeURIComponent(roundId)}/snapshots?page=${page}`))).data });
  return <section className="mx-auto my-8 min-w-0 max-w-7xl rounded-2xl border border-emerald-900/10 bg-white p-4 shadow-sm sm:p-5" aria-labelledby="public-qf-heading">
    <h2 id="public-qf-heading" className="text-xl font-bold">Phân bổ quỹ đối ứng QF</h2>
    <p className="mt-2 text-sm text-slate-600">Mỗi dự án nhận tối đa 10% quỹ đối ứng của vòng. Khoản quyên góp trực tiếp vẫn thuộc về dự án.</p>
    {rounds.isPending && <div className="mt-4 h-16 animate-pulse rounded bg-slate-100" aria-label="Đang tải vòng QF" />}
    {rounds.isError && <p role="alert">Không tải được vòng QF. <button className={pageButtonClass} onClick={() => void rounds.refetch()}>Thử lại</button></p>}
    {rounds.data && !rounds.data.items.length && <p className="mt-3 text-sm text-slate-600">Chưa có vòng đối ứng trên trang này.</p>}
    {(!!rounds.data?.items.length || roundId) && <label className="mt-4 block text-sm font-medium">Vòng đối ứng<select disabled={rounds.isFetching} className="mt-2 block min-h-11 w-full rounded-xl border border-slate-300 bg-white p-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600 disabled:opacity-50" value={roundId} onChange={event => navigate({ qfRoundId: event.target.value, qfPage: '' })}><option value="">Chọn vòng</option>{roundId && !rounds.data?.items.some(round => round.roundId === roundId) && <option value={roundId}>Vòng đã chọn: {roundId}</option>}{rounds.data?.items.map(round => <option key={round.roundId} value={round.roundId}>{round.name} · {roundStatusLabels[round.status]} · {round.matchingPoolAmount.toLocaleString('vi-VN')} VNĐ</option>)}</select></label>}
    {(roundPage > 1 || rounds.data?.hasMore) && <nav aria-label="Phân trang vòng đối ứng" className="mt-3 flex flex-wrap items-center gap-3 text-sm"><button className={pageButtonClass} disabled={roundPage === 1 || rounds.isFetching} onClick={() => navigate({ qfRoundPage: String(roundPage - 1), qfRoundId: '', qfPage: '' })}>Vòng trước</button><span>Trang {roundPage}</span><button className={pageButtonClass} disabled={!rounds.data?.hasMore || rounds.isFetching || roundPage >= 10_000} onClick={() => navigate({ qfRoundPage: String(roundPage + 1), qfRoundId: '', qfPage: '' })}>Vòng sau</button></nav>}
    {roundId && snapshots.isPending && <div className="mt-4 h-32 animate-pulse rounded bg-slate-100" aria-label="Đang tải phân bổ" />}
    {snapshots.isError && <p role="alert">Không tải được phân bổ. <button className={pageButtonClass} onClick={() => void snapshots.refetch()}>Thử lại</button></p>}
    {snapshots.data && <><div className="mt-4 overflow-x-auto"><table className="w-full text-left text-sm"><caption className="sr-only">Snapshot phân bổ quỹ đối ứng</caption><thead><tr>{['Dự án', 'Quyên góp trực tiếp', 'Điểm QF', 'Đối ứng được chia', 'Bị cắt do trần'].map(text => <th scope="col" key={text} className="p-2">{text}</th>)}</tr></thead><tbody>{snapshots.data.snapshots.map(row => <tr key={row.projectId} className="border-t"><td className="p-2">{row.projectId}</td>{[row.totalDonation, row.qfTotalScore, row.qfMatching, row.capExcludedAmount].map((value, index) => <td key={index} className="p-2 font-mono">{value.toLocaleString('vi-VN')}</td>)}</tr>)}</tbody></table></div>
      {!snapshots.data.snapshots.length && <p className="mt-3">Vòng này chưa có snapshot phân bổ trên trang đã chọn.</p>}
      {(page > 1 || snapshots.data.hasMore) && <nav aria-label="Phân trang phân bổ" className="mt-3 flex flex-wrap items-center gap-3 text-sm"><button className={pageButtonClass} disabled={page === 1 || snapshots.isFetching} onClick={() => navigate({ qfPage: String(page - 1) })}>Phân bổ trước</button><span>Trang {page}</span><button className={pageButtonClass} disabled={!snapshots.data.hasMore || snapshots.isFetching || page >= 10_000} onClick={() => navigate({ qfPage: String(page + 1) })}>Phân bổ sau</button></nav>}
    </>}
  </section>;
}
