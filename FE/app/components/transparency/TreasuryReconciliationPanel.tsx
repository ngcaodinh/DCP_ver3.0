'use client';

import { useQuery } from '@tanstack/react-query';
import { buildSameOriginApiUrl, fetchApi } from '@/app/utils/apiClient';

type SnapshotStatus = 'MATCHED' | 'MISMATCH' | 'DAO_UNDERFUNDED' | 'INCOMPLETE' | 'STALE';
interface TreasurySnapshot {
  available: boolean; status: SnapshotStatus; updatedAt?: string;
  bankBalanceVnd?: string | null; daoCapitalVnd?: string | null; dctSupplyVnd?: string | null; vaultLimitVnd?: string | null;
  unmintedDepositsVnd?: string | null; unfinalizedPayoutsVnd?: string | null; differenceVnd?: string | null;
  issues?: string[]; blockNumber?: number | null;
  observedAt?: { bank: string | null; chain: string | null; ledger: string | null; payouts: string | null };
}
const controlClass = 'min-h-11 rounded-xl border border-emerald-200 px-3 py-2 text-sm font-medium text-[#0e7c6b] hover:bg-emerald-50 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200 disabled:cursor-not-allowed disabled:opacity-50';
const labels: Record<SnapshotStatus, string> = { MATCHED: 'Đã đối soát', MISMATCH: 'Có chênh lệch', DAO_UNDERFUNDED: 'Thiếu bảo chứng DAO', INCOMPLETE: 'Chưa đủ căn cứ đối soát', STALE: 'Cần cập nhật dữ liệu' };

/** Giữ số tiền nguyên chính xác, thiếu dữ liệu hiển thị gạch ngang thay vì số 0. */
function money(value: string | null | undefined): string {
  if (!value || !/^-?\d+$/.test(value)) return '—';
  return `${new Intl.NumberFormat('vi-VN').format(BigInt(value))} ₫`;
}
/** Hiển thị mốc lấy nguồn theo giờ Việt Nam, tránh thời gian không hợp lệ thành thông tin giả. */
function time(value: string | null | undefined): string {
  if (!value || !Number.isFinite(Date.parse(value))) return '—';
  return new Intl.DateTimeFormat('vi-VN', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Ho_Chi_Minh' }).format(new Date(value));
}
/** Gom lỗi kỹ thuật thành lý do nghiệp vụ ngắn; chỉ mở chi tiết khi người đọc cần đối chiếu. */
function explanations(issues: string[]): string[] {
  const result = new Set<string>();
  for (const issue of issues) {
    if (issue === 'BANK_STATEMENT_COVERAGE_UNVERIFIED' || issue === 'ACTUAL_FEES_UNVERIFIED') result.add('Chưa đủ sao kê và chứng từ phí thực thu.');
    else if (issue.endsWith('_READ_DEADLINE')) result.add('Lần kiểm tra chưa hoàn tất trong thời gian cho phép.');
    else if (issue.includes('LIMIT_REACHED')) result.add('Dữ liệu chưa được kiểm tra hết.');
    else if (issue === 'OBSERVATIONS_OUT_OF_SYNC') result.add('Các nguồn chưa cùng thời điểm đối chiếu.');
    else if (issue.includes('PAYOUT')) result.add('Một số khoản chi chưa xác minh xong.');
    else if (issue.includes('MINT') || issue.includes('CHAIN')) result.add('Dữ liệu phát hành hoặc chốt trên chuỗi chưa xác minh xong.');
    else if (issue === 'DAO_LEDGER_MISMATCH') result.add('Sổ DAO cần được đối chiếu với chứng từ gốc.');
    else result.add('Một số nguồn tiền còn thiếu hoặc chưa xác minh được chứng từ.');
  }
  return [...result];
}

/** Công khai các số đã đọc được và trạng thái thiếu/cũ; không dùng số khớp bề ngoài thay kết luận đối soát. */
export function TreasuryReconciliationPanel() {
  const query = useQuery({ queryKey: ['public-treasury-reconciliation'],
    queryFn: async ({ signal }) => (await fetchApi<TreasurySnapshot>(buildSameOriginApiUrl('/api/transparency/treasury-reconciliation'), { signal })).data,
    staleTime: 30000, refetchInterval: 60000 });
  const snapshot = query.data;
  const status = query.isError ? 'STALE' : snapshot?.status || 'INCOMPLETE';
  return <section className="mx-auto my-8 max-w-7xl px-4" aria-labelledby="treasury-reconciliation-title">
    <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div><h2 id="treasury-reconciliation-title" className="text-xl font-bold text-slate-900">Đối soát nguồn tiền</h2>
          <p className="mt-1 text-sm text-slate-600">Đối chiếu tiền ngân hàng, vốn DAO và DCT đang lưu hành.</p></div>
        <button type="button" className={controlClass} disabled={query.isFetching} onClick={() => { void query.refetch(); }}>{query.isFetching ? 'Đang tải…' : query.isError ? 'Thử lại' : 'Làm mới'}</button>
      </div>
      {query.isPending ? <p className="mt-4 text-sm text-slate-500" role="status">Đang tải kết quả đối soát…</p>
        : !snapshot?.available ? <p className="mt-4 text-sm text-slate-600" role="status">{query.isError ? 'Chưa tải được dữ liệu đối soát. Vui lòng thử lại.' : 'Chưa có dữ liệu đối soát.'}</p>
          : <>
            <div className={`mt-4 rounded-xl px-3 py-2 text-sm ${status === 'MATCHED' ? 'bg-emerald-50 text-[#0e7c6b]' : status === 'MISMATCH' || status === 'DAO_UNDERFUNDED' ? 'bg-rose-50 text-rose-800' : 'bg-amber-50 text-amber-900'}`} role="status">
              <span className="font-semibold">{labels[status]}</span>
              {query.isError && <span className="block mt-1">Làm mới chưa thành công; đang hiển thị số liệu đã tải trước đó.</span>}
            </div>
            <dl className="mt-4 grid gap-3 sm:grid-cols-3">
              {[['Số dư ngân hàng', snapshot.bankBalanceVnd], ['Vốn DAO ghi sổ', snapshot.daoCapitalVnd], ['Giá trị DCT lưu hành', snapshot.dctSupplyVnd]].map(([label, amount]) =>
                <div key={label} className="min-w-0 rounded-xl bg-slate-50 p-3"><dt className="text-sm text-slate-600">{label}</dt><dd className="mt-1 break-words text-lg font-semibold tabular-nums text-slate-900">{money(amount)}</dd></div>)}
            </dl>
            {(status === 'MATCHED' || status === 'MISMATCH' || status === 'DAO_UNDERFUNDED') && snapshot.differenceVnd != null && <p className="mt-3 text-sm text-slate-700">Chênh lệch: <strong>{money(snapshot.differenceVnd)}</strong></p>}
            <details className="mt-3 border-t border-slate-100 pt-1">
              <summary className="min-h-11 cursor-pointer content-center rounded-lg py-3 text-sm font-medium text-[#0e7c6b] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200">Chi tiết đối chiếu</summary>
              {explanations(snapshot.issues || []).length > 0 && <ul className="mb-3 list-disc space-y-1 pl-5 text-sm text-slate-600">{explanations(snapshot.issues || []).map(reason => <li key={reason}>{reason}</li>)}</ul>}
              <dl className="grid gap-2 text-sm sm:grid-cols-2">
                {[['Tiền vào chưa mint', money(snapshot.unmintedDepositsVnd)], ['Tiền đã chi chờ chốt trên chuỗi', money(snapshot.unfinalizedPayoutsVnd)],
                  ['Hạn mức ứng trên chuỗi', money(snapshot.vaultLimitVnd)], ['Cập nhật', time(snapshot.updatedAt)],
                  ['Mốc số dư ngân hàng', time(snapshot.observedAt?.bank)], ['Mốc dữ liệu trên chuỗi', time(snapshot.observedAt?.chain)]].map(([label, value]) =>
                  <div key={label}><dt className="text-slate-500">{label}</dt><dd className="break-words text-slate-800">{value}</dd></div>)}
              </dl><p className="mt-3 text-xs text-slate-500">Hạn mức ứng không được cộng vào vốn DAO. Bản sửa sổ cần đủ 5/5 Ủy ban và Regulatory độc lập.</p>
            </details>
          </>}
    </div>
  </section>;
}
