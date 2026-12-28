'use client';

import { useEffect, useState, type ReactElement } from 'react';
import Link from 'next/link';
import { DaoFundingPanel } from './DaoFundingPanel';
import { OperatingFundingPanel } from './OperatingFundingPanel';
import { TreasuryCorrectionPanel } from './TreasuryCorrectionPanel';
import { useSearchParams, useRouter } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { authenticationSessionUpdatedEventName, readAuthSession } from '../utils/authSession';
import { emergencyApi, emergencyErrorMessage, emergencyStatusLabels, type EmergencyListItem } from './emergencyApi';
import { EmergencyDetailPanel } from './EmergencyDetailPanel';
import { EmergencyForms } from './EmergencyForms';

/** Không gian CERF theo vai, tách khỏi hàng đợi giải ngân thường và hạn mức ngoại lệ. */
export default function EmergencyWorkspace(): ReactElement {
  const router = useRouter();
  const params = useSearchParams();
  const requestId = params.get('requestId') || '';
  const loginUrl = requestId ? `/governance/login?${new URLSearchParams({ returnTo: `/emergency-disbursement?requestId=${requestId}` }).toString()}` : '/governance/login';
  const page = Math.max(1, Math.min(10_000, Math.floor(Number(params.get('page')) || 1)));
  const [session, setSession] = useState<{ userId: string; role: string } | null>(null);
  const [sessionReady, setSessionReady] = useState(false);
  useEffect(() => {
    /** Đồng bộ phiên khi đổi tài khoản, không giữ cache của người trước trong màn hình hiện tại. */
    const refresh = (): void => {
      const current = readAuthSession();
      setSessionReady(true);
      if (!current.accessToken || !current.userId) { setSession(null); return; }
      setSession({ userId: current.userId, role: current.userRole || '' });
    };
    refresh();
    window.addEventListener(authenticationSessionUpdatedEventName, refresh);
    return () => window.removeEventListener(authenticationSessionUpdatedEventName, refresh);
  }, []);
  const allowed = Boolean(session && ['organizations', 'admin', 'regulatory', 'executive_chair', 'executive_member'].includes(session.role));
  const list = useQuery({ queryKey: ['cerf', session?.userId, 'list', page], queryFn: () => emergencyApi<{ items: EmergencyListItem[] }>(`?page=${page}`), enabled: allowed, refetchInterval: 30_000 });
  /** Đưa lựa chọn hồ sơ vào URL để liên kết email và tải lại trang cùng mở đúng hồ sơ. */
  function selectRequest(id: string): void {
    const next = new URLSearchParams(params.toString());
    next.set('requestId', id);
    next.set('page', String(page));
    router.push(`/emergency-disbursement?${next.toString()}`);
  }
  /** Chuyển trang hồ sơ và bỏ lựa chọn cũ, giữ bộ lọc nhà cung cấp đang dùng. */
  function changePage(nextPage: number): void {
    const next = new URLSearchParams(params.toString());
    next.set('page', String(nextPage));
    next.delete('requestId');
    router.push(`/emergency-disbursement?${next.toString()}`);
  }
  if (!sessionReady) return <main className="mx-auto max-w-6xl p-4 sm:p-8"><div role="status" aria-label="Đang tải phiên đăng nhập" className="h-48 animate-pulse rounded-2xl bg-slate-100" /></main>;
  if (!session) return <main className="min-h-screen bg-slate-50 px-4 py-12 text-slate-900"><section className="mx-auto max-w-lg rounded-2xl border border-emerald-900/10 bg-white p-6 shadow-sm sm:p-8"><Link href="/" className="inline-flex min-h-11 items-center text-sm text-[#0e7c6b] underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500">DCP</Link><h1 className="mt-2 text-2xl font-bold">Giải ngân khẩn cấp CERF</h1><p className="my-4 text-slate-600">Đăng nhập để xem hồ sơ và tiếp tục xử lý.</p><div className="space-y-3"><Link href={loginUrl} className="flex min-h-11 items-center justify-center rounded-xl bg-[#0e7c6b] px-4 py-3 text-center text-sm font-medium text-white hover:bg-[#0a5c50] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200">Đăng nhập quản trị bằng MetaMask</Link><Link href="/login" className="flex min-h-11 items-center justify-center rounded-xl border border-slate-200 px-4 py-3 text-sm font-medium text-[#0e7c6b] hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200">Đăng nhập tổ chức</Link></div></section></main>;
  if (!allowed) return <main className="mx-auto max-w-lg p-6 text-slate-900"><h1 className="text-2xl font-bold">Giải ngân khẩn cấp CERF</h1><p role="alert" className="my-4 text-slate-600">Tài khoản này không có quyền thao tác CERF.</p><Link href="/" className="inline-flex min-h-11 items-center text-[#0e7c6b] underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500">Về trang chủ</Link></main>;
  return <main className="min-h-screen bg-slate-50 p-4 text-slate-900 sm:p-8">
    <div className="mx-auto max-w-6xl space-y-6">
      <header><Link href="/" className="inline-flex min-h-11 items-center text-sm text-[#0e7c6b] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500">DCP</Link><h1 className="mt-2 text-2xl font-bold sm:text-3xl">Giải ngân khẩn cấp CERF</h1><p className="mt-2 text-sm text-slate-600">Duyệt cứu trợ, theo dõi thanh toán và hậu kiểm.</p></header>
      <div className="grid gap-6 lg:grid-cols-[340px_minmax(0,1fr)]">
        {requestId && <div className="min-w-0 lg:col-start-2 lg:row-start-1"><EmergencyDetailPanel key={`${session.userId}:${requestId}`} requestId={requestId} userId={session.userId} /></div>}
        <aside className="min-w-0 space-y-4 lg:col-start-1 lg:row-start-1">
          <section className="min-w-0 rounded-2xl border border-emerald-900/10 bg-white shadow-sm p-4"><h2 className="font-semibold">Hồ sơ CERF</h2>
            {list.isPending && <div className="mt-3 h-24 animate-pulse bg-slate-100" aria-label="Đang tải danh sách" />}
            {list.isError && <div className="mt-3 rounded-xl bg-red-50 p-3"><p role="alert" className="text-sm text-red-700">{emergencyErrorMessage(list.error)}</p><button type="button" className="mt-2 min-h-11 rounded-lg px-3 text-sm font-medium text-[#0e7c6b] hover:bg-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 disabled:opacity-50" disabled={list.isFetching} onClick={() => void list.refetch()}>Thử lại</button></div>}
            {list.data?.items.length === 0 && <p className="mt-3 text-sm">Chưa có hồ sơ.</p>}
            <ul className="mt-3 space-y-2">{list.data?.items.map(item => <li key={item.emergencyRequestId}><button className={`min-h-11 w-full rounded-xl border p-3 text-left focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200 ${requestId === item.emergencyRequestId ? 'border-emerald-300 bg-emerald-50' : 'border-transparent hover:bg-slate-50'}`} onClick={() => selectRequest(item.emergencyRequestId)} aria-current={requestId === item.emergencyRequestId ? 'true' : undefined}><strong className="text-sm">Dự án {item.projectId}</strong><span className="mt-1 block text-sm text-slate-600">{item.amount.toLocaleString('vi-VN')} VNĐ</span><span className="mt-1 block text-xs text-[#0e7c6b]">{emergencyStatusLabels[item.status] || 'Đang cập nhật'}</span></button></li>)}</ul>
            {(page > 1 || list.data?.items.length === 25) && <nav className="mt-3 flex items-center justify-between gap-2 text-sm" aria-label="Phân trang hồ sơ"><button className="min-h-11 rounded-lg px-2 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 disabled:opacity-40" disabled={page <= 1 || list.isFetching} onClick={() => changePage(page - 1)}>Trang trước</button><span>Trang {page}</span><button className="min-h-11 rounded-lg px-2 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 disabled:opacity-40" disabled={page >= 10_000 || list.isFetching || list.data?.items.length !== 25} onClick={() => changePage(page + 1)}>Trang tiếp</button></nav>}
          </section>
          {['organizations', 'regulatory'].includes(session.role) && <details key={session.userId} className="space-y-3"><summary className="min-h-11 cursor-pointer rounded-2xl border border-emerald-900/10 bg-white p-4 font-semibold text-[#0e7c6b] shadow-sm focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200">{session.role === 'organizations' ? 'Tạo hồ sơ cứu trợ' : 'Chứng thực và nhà cung cấp'}</summary><EmergencyForms role={session.role} userId={session.userId} onCreated={selectRequest} /></details>}
          {session.role === 'admin' && <EmergencyForms key={session.userId} role={session.role} userId={session.userId} onCreated={selectRequest} />}
          {session.role === 'admin' && <DaoFundingPanel key={`funding:${session.userId}`} userId={session.userId} />}
          {(session.role === 'admin' || session.role === 'organizations') && <OperatingFundingPanel key={`operating:${session.userId}:${session.role}`} userId={session.userId} role={session.role} />}
          {['admin', 'executive_chair', 'executive_member', 'regulatory'].includes(session.role) && <TreasuryCorrectionPanel key={`treasury:${session.userId}`} userId={session.userId} role={session.role} />}
        </aside>
        {!requestId && <p className="min-w-0 self-start rounded-2xl border border-emerald-900/10 bg-white p-6 text-sm text-slate-600 shadow-sm">Chọn hồ sơ để xem bằng chứng và thực hiện bước tiếp theo.</p>}
      </div>
    </div>
  </main>;
}
