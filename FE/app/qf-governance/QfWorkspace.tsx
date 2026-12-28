'use client';

import { useEffect, useState, type ReactElement } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { authenticationSessionUpdatedEventName, readAuthSession } from '../utils/authSession';
import { isQfDataUnavailable, qfApi, qfError, type QfAdvance, type QfRound } from './qfApi';
import { QfAdvanceForm, QfRoundForm } from './QfForms';
const roundStatusLabels = { DRAFT: 'Bản nháp', OPEN: 'Đang mở', CLOSED: 'Đã đóng', SETTLED: 'Đã chốt' };
const settlementStatusLabels: Record<string, string> = { PENDING_SETTLEMENT: 'Chờ cấn trừ', SETTLED: 'Đã cấn trừ', GUARANTOR_CLAIM_REQUIRED: 'Cần thu bảo lãnh', CANCELLED: 'Đã hủy' };
const retryClass = 'min-h-11 rounded-xl px-3 py-2 text-sm font-medium text-[#0e7c6b] hover:bg-emerald-50 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200 disabled:opacity-50';

/** Quản trị vòng và sổ ứng với phân trang URL; trạng thái máy chủ thuộc React Query. */
export default function QfWorkspace(): ReactElement {
  const params = useSearchParams();
  const router = useRouter();
  const [session, setSession] = useState<{ userId: string; role: string } | null>(null);
  const page = Math.max(1, Math.min(10_000, Math.floor(Number(params.get('page')) || 1)));
  const advancePage = Math.max(1, Math.min(10_000, Math.floor(Number(params.get('advancePage')) || 1)));
  const roundId = params.get('roundId') || '';
  useEffect(() => {
    /** Đồng bộ danh tính hiện tại để dữ liệu quản trị không dùng cache người đăng nhập trước. */
    function refresh(): void {
      const current = readAuthSession();
      setSession(current.accessToken && current.userId ? { userId: current.userId, role: current.userRole || '' } : null);
    }
    refresh();
    window.addEventListener(authenticationSessionUpdatedEventName, refresh);
    return () => window.removeEventListener(authenticationSessionUpdatedEventName, refresh);
  }, []);
  const allowed = Boolean(session && ['admin', 'regulatory'].includes(session.role));
  const rounds = useQuery({ queryKey: ['qf-governance', session?.userId, 'rounds', page], enabled: allowed,
    queryFn: () => qfApi<{ items: QfRound[]; hasMore: boolean }>(`/qf-rounds?page=${page}`) });
  const selectedRound = rounds.data?.items.find(round => round.roundId === roundId);
  /** Thay đúng bộ lọc cần đổi và giữ các tham số khác trong URL. */
  function navigate(update: Record<string, string>): void {
    const next = new URLSearchParams(params.toString());
    Object.entries(update).forEach(([key, value]) => value ? next.set(key, value) : next.delete(key));
    router.push(`/qf-governance?${next.toString()}`);
  }
  if (!session) return <main className="mx-auto max-w-3xl p-8"><h1 className="text-2xl font-bold">Quản trị QF</h1><p className="my-4">Đăng nhập tài khoản vận hành hoặc giám sát để tiếp tục.</p><Link href="/governance/login" className="text-[#0e7c6b] underline">Đăng nhập quản trị</Link></main>;
  if (!allowed) return <main className="p-8"><h1 className="text-2xl font-bold">Quản trị QF</h1><p className="mt-4">Tài khoản này không có quyền quản trị quỹ đối ứng.</p><Link href="/transparency" className="underline">Xem phân bổ công khai</Link></main>;
  if (isQfDataUnavailable(rounds.error)) return <main className="mx-auto max-w-3xl p-8"><h1 className="text-2xl font-bold">Quản trị QF</h1><p role="alert" className="mt-4 text-red-700">{qfError(rounds.error)}</p><button type="button" className={retryClass} disabled={rounds.isFetching} onClick={() => void rounds.refetch()}>Thử lại</button></main>;
  return <main className="min-h-screen bg-slate-50 p-4 sm:p-8"><div className="mx-auto max-w-6xl space-y-6">
    <header><Link href="/transparency" className="text-[#0e7c6b] underline">Cổng minh bạch</Link><h1 className="mt-3 text-3xl font-bold">Quản trị quỹ đối ứng QF</h1><p className="mt-2 text-slate-600">Mở vòng, chốt phân bổ và theo dõi cấn trừ khoản tạm ứng.</p></header>
    <div className="grid gap-6 lg:grid-cols-[340px_minmax(0,1fr)]">
      <aside><QfRoundForm key={session.userId} userId={session.userId} disabled={rounds.isError} /></aside>
      <section className="space-y-4">
        <div className="min-w-0 rounded-2xl border border-emerald-900/10 bg-white shadow-sm p-5"><h2 className="font-semibold">Danh sách vòng</h2>
          {rounds.isPending && <div className="mt-3 h-24 animate-pulse bg-slate-100" aria-label="Đang tải vòng" />}
          {rounds.isError && <div role="alert" className="mt-3 rounded-xl bg-red-50 p-3 text-sm text-red-700">{qfError(rounds.error)}{rounds.data && <p>Đang hiển thị dữ liệu lần tải trước. Tải lại thành công để tiếp tục thao tác.</p>}<button type="button" className={retryClass} disabled={rounds.isFetching} onClick={() => void rounds.refetch()}>Thử lại</button></div>}
          {rounds.data?.items.length === 0 && <p className="mt-3">Chưa có vòng đối ứng.</p>}
          <label className="mt-3 block text-sm">Chọn vòng<select className="mt-1 block w-full rounded border p-3" value={selectedRound?.roundId || ''} onChange={event => navigate({ roundId: event.target.value, advancePage: '1' })}><option value="">Chọn vòng trên trang này</option>{rounds.data?.items.map(round => <option key={round.roundId} value={round.roundId}>{round.name} · {roundStatusLabels[round.status]}</option>)}</select></label>
          <nav className="mt-3 flex justify-between" aria-label="Phân trang vòng"><button disabled={page <= 1} onClick={() => navigate({ page: String(page - 1), roundId: '', advancePage: '1' })}>Trang trước</button><span>{page}</span><button disabled={!rounds.data?.hasMore} onClick={() => navigate({ page: String(page + 1), roundId: '', advancePage: '1' })}>Trang tiếp</button></nav>
        </div>
        {selectedRound && <QfRoundDetail key={`${session.userId}:${selectedRound.roundId}`} userId={session.userId} round={selectedRound} disabled={rounds.isError} advancePage={advancePage} onPage={value => navigate({ advancePage: String(value) })} />}
      </section>
    </div>
  </div></main>;
}

/** Chuyển trạng thái có xác nhận chốt bất biến và hiển thị dư nợ còn cần bên bảo lãnh xử lý. */
function QfRoundDetail({ userId, round, disabled, advancePage, onPage }: { userId: string; round: QfRound; disabled: boolean; advancePage: number; onPage: (page: number) => void }): ReactElement {
  const queryClient = useQueryClient();
  const [settlementAcknowledged, setSettlementAcknowledged] = useState(false);
  const advances = useQuery({ queryKey: ['qf-governance', userId, 'advances', round.roundId, advancePage],
    queryFn: () => qfApi<{ items: QfAdvance[]; hasMore: boolean }>(`/qf-advances?roundId=${encodeURIComponent(round.roundId)}&page=${advancePage}`) });
  const mutation = useMutation({
    mutationFn: (action: 'OPEN' | 'CLOSED' | 'SETTLED') => action === 'SETTLED'
      ? qfApi(`/qf-rounds/${encodeURIComponent(round.roundId)}/settle`, 'POST', {})
      : qfApi(`/qf-rounds/${encodeURIComponent(round.roundId)}/status`, 'PATCH', { status: action }),
    onSuccess: async () => {
      await Promise.all([queryClient.invalidateQueries({ queryKey: ['qf-governance', userId] }), queryClient.invalidateQueries({ queryKey: ['public-qf-rounds'] }), queryClient.invalidateQueries({ queryKey: ['public-qf-snapshots', round.roundId] })]);
    }
  });
  const ended = new Date(round.endAt) <= new Date();
  const advancesError = advances.isError && <div role="alert" className="mt-3 rounded-xl bg-red-50 p-3 text-sm text-red-700">{qfError(advances.error)}{advances.data && !isQfDataUnavailable(advances.error) && <p>Đang hiển thị dữ liệu lần tải trước. Tải lại thành công để tiếp tục thao tác.</p>}<button type="button" className={retryClass} disabled={advances.isFetching} onClick={() => void advances.refetch()}>Thử lại sổ ứng</button></div>;
  if (isQfDataUnavailable(advances.error)) return <section aria-label="Sổ tạm ứng không khả dụng">{advancesError}</section>;
  return <>
    <section className="space-y-3 min-w-0 rounded-2xl border border-emerald-900/10 bg-white shadow-sm p-5"><h2 className="text-lg font-semibold">{round.name}</h2><p className="text-sm">{new Date(round.startAt).toLocaleString('vi-VN')} – {new Date(round.endAt).toLocaleString('vi-VN')}</p><p>Quỹ: <strong>{round.matchingPoolAmount.toLocaleString('vi-VN')} VNĐ</strong> · {roundStatusLabels[round.status]}</p>
      <fieldset disabled={disabled || advances.isError || advances.isPending || mutation.isPending} aria-busy={mutation.isPending} className="space-y-3">
      {round.status === 'DRAFT' && <button disabled={mutation.isPending} onClick={() => mutation.mutate('OPEN')} className="min-h-11 rounded-xl bg-[#0e7c6b] hover:bg-[#0a5c50] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200 px-4 py-2 text-white disabled:opacity-50">Mở vòng</button>}
      {round.status === 'OPEN' && <><button disabled={mutation.isPending || !ended} onClick={() => mutation.mutate('CLOSED')} className="min-h-11 rounded-xl bg-[#0e7c6b] hover:bg-[#0a5c50] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200 px-4 py-2 text-white disabled:opacity-50">Đóng vòng</button>{!ended && <p className="text-sm text-slate-600">Có thể đóng sau khi kết thúc cửa sổ đóng góp.</p>}</>}
      {round.status === 'CLOSED' && <><label className="flex gap-2 text-sm"><input type="checkbox" checked={settlementAcknowledged} onChange={event => setSettlementAcknowledged(event.target.checked)} />Tôi đã kiểm tra dữ liệu đóng góp. Kết quả chốt sẽ bất biến và khoản ứng được cấn trừ.</label><button disabled={mutation.isPending || !settlementAcknowledged} onClick={() => mutation.mutate('SETTLED')} className="min-h-11 rounded-xl bg-[#0e7c6b] hover:bg-[#0a5c50] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200 px-4 py-2 text-white disabled:opacity-50">Chốt phân bổ và cấn trừ</button></>}
      </fieldset>
      {mutation.isError && <p role="alert" className="text-red-700">{qfError(mutation.error)}</p>}
      {round.status === 'SETTLED' && <Link href="/transparency" className="text-[#0e7c6b] underline">Xem snapshot công khai</Link>}
    </section>
    <section className="min-w-0 rounded-2xl border border-emerald-900/10 bg-white shadow-sm p-5"><h2 className="font-semibold">Sổ tạm ứng của vòng</h2>
      {advances.isPending && <div className="mt-3 h-20 animate-pulse bg-slate-100" aria-label="Đang tải sổ ứng" />}
      {advancesError}
      <ul className="divide-y">{advances.data?.items.map(advance => <li key={advance.advanceId} className="space-y-1 py-3 text-sm"><p>Dự án {advance.projectId}: <strong>{advance.amount.toLocaleString('vi-VN')} VNĐ</strong></p><p className="text-slate-500">{settlementStatusLabels[advance.settlementStatus] || 'Đang cập nhật'} · Đã cấn trừ {advance.settledAmount.toLocaleString('vi-VN')} VNĐ</p>{advance.settlementStatus === 'GUARANTOR_CLAIM_REQUIRED' && <p className="text-red-700">Cần thu bảo lãnh: {(advance.amount - advance.settledAmount).toLocaleString('vi-VN')} VNĐ</p>}<details className="text-xs text-slate-500"><summary className="cursor-pointer">Mã đối chiếu</summary><p className="mt-1 break-all font-mono">{advance.advanceId}</p></details></li>)}</ul>
      {advances.data?.items.length === 0 && <p className="mt-3 text-sm">Chưa có khoản ứng trên trang này.</p>}
      <nav className="mt-3 flex justify-between" aria-label="Phân trang khoản ứng"><button disabled={advancePage <= 1} onClick={() => onPage(advancePage - 1)}>Khoản ứng trước</button><span>{advancePage}</span><button disabled={!advances.data?.hasMore} onClick={() => onPage(advancePage + 1)}>Khoản ứng tiếp</button></nav>
    </section>
    {round.status === 'OPEN' && !ended && <QfAdvanceForm userId={userId} round={round} disabled={disabled || advances.isError || advances.isPending || mutation.isPending} />}
  </>;
}
