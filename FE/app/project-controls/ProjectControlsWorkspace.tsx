'use client';

import { useEffect, useState, type FormEvent, type ReactElement } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { authenticationSessionUpdatedEventName, readAuthSession } from '../utils/authSession';
import { projectActionLabels, projectControlApi, projectControlError, type ProjectDecision } from './projectControlApi';
import ProjectDecisionForm from './ProjectDecisionForm';
import ProjectDecisionDetail from './ProjectDecisionDetail';

/** Quản lý bộ lọc URL và cache theo danh tính cho cổng quyết định Executor. */
export default function ProjectControlsWorkspace(): ReactElement {
  const params = useSearchParams();
  const router = useRouter();
  const queryClient = useQueryClient();
  const projectId = params.get('projectId') || '';
  const decisionId = params.get('decisionId') || '';
  const page = Math.max(1, Math.min(10000, Math.floor(Number(params.get('page')) || 1)));
  const [session, setSession] = useState<{ userId: string; role: string } | null>(null);
  useEffect(() => {
    /** Đổi danh tính ngay khi phiên thay đổi, tránh hiển thị hồ sơ cache của người trước. */
    function refresh(): void {
      const current = readAuthSession();
      setSession(current.accessToken && current.userId ? { userId: current.userId, role: current.userRole || '' } : null);
    }
    refresh();
    window.addEventListener(authenticationSessionUpdatedEventName, refresh);
    return () => window.removeEventListener(authenticationSessionUpdatedEventName, refresh);
  }, []);
  const operator = !!session && ['admin', 'regulatory', 'executive_chair', 'executive_member'].includes(session.role);
  const allowed = operator || session?.role === 'organizations';
  const validProject = /^[1-9]\d{0,77}$/.test(projectId);
  const list = useQuery({ queryKey: ['project-controls', session?.userId, 'list', projectId, page], enabled: allowed && validProject,
    queryFn: () => projectControlApi<{ items: ProjectDecision[]; hasMore: boolean }>(`?projectId=${encodeURIComponent(projectId)}&page=${page}`) });
  /** Giữ phân trang và đề xuất đang chọn trong URL để có thể gửi liên kết cho người ký. */
  function navigate(update: Record<string, string>): void {
    const next = new URLSearchParams(params.toString());
    Object.entries(update).forEach(([key, value]) => value ? next.set(key, value) : next.delete(key));
    router.push(`/project-controls?${next.toString()}`);
  }
  /** Chỉ truy vấn khi người dùng gửi mã dự án hợp lệ qua form. */
  function selectProject(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const value = String(new FormData(event.currentTarget).get('projectId') || '').trim();
    if (/^[1-9]\d{0,77}$/.test(value)) navigate({ projectId: value, page: '1', decisionId: '' });
  }
  if (!session) return <main className="p-8"><h1 className="text-2xl font-bold">Quyết định dự án</h1><Link href="/governance/login" className="underline">Đăng nhập quản trị để tiếp tục</Link></main>;
  if (!allowed) return <main className="p-8"><p>Tài khoản này không có quyền xem quyết định dự án.</p></main>;
  return <main className="min-h-screen bg-slate-50 p-4 sm:p-8"><div className="mx-auto max-w-6xl space-y-5">
    <header><Link href="/emergency-disbursement" className="text-[#0e7c6b] underline">Hồ sơ CERF</Link><h1 className="mt-3 text-3xl font-bold">Quyết định dự án</h1><p className="mt-2">Đóng/gỡ băng dự án và duyệt hậu kiểm bằng chữ ký của Ủy ban.</p></header>
    <form onSubmit={selectProject} className="flex flex-wrap items-end gap-3"><label className="min-w-0 flex-1 text-sm font-medium sm:max-w-sm">Mã dự án<input key={projectId} name="projectId" defaultValue={projectId} required inputMode="numeric" pattern="[1-9][0-9]*" maxLength={78} className="mt-1 min-h-11 w-full rounded-xl border border-slate-300 bg-white p-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600" /></label><button className="min-h-11 rounded-xl border border-emerald-200 bg-white px-4 py-2 font-medium text-[#0e7c6b] hover:bg-emerald-50 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200">Xem đề xuất</button></form>
    {validProject && <div className="grid gap-5 lg:grid-cols-[340px_minmax(0,1fr)]"><aside className="space-y-4">
      {operator && <details className="rounded-2xl border border-emerald-900/10 bg-white shadow-sm"><summary className="min-h-11 cursor-pointer rounded-2xl px-4 py-3 font-medium text-[#0e7c6b] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200">Tạo đề xuất mới</summary><ProjectDecisionForm key={`${session.userId}:${projectId}`} projectId={projectId} onCreated={decision => { void queryClient.invalidateQueries({ queryKey: ['project-controls', session.userId] }); navigate({ decisionId: decision.decisionId, page: '1' }); }} /></details>}
      <section className="space-y-3 min-w-0 rounded-2xl border border-emerald-900/10 bg-white shadow-sm p-4"><h2 className="font-semibold">Lịch sử đề xuất</h2>
        {list.isPending && <div className="h-20 animate-pulse bg-slate-100" aria-label="Đang tải lịch sử" />}
        {list.isError && <p role="alert">{projectControlError(list.error)} <button className="underline" onClick={() => void list.refetch()}>Thử lại</button></p>}
        {list.data?.items.length === 0 && <p>Chưa có đề xuất.</p>}
        {list.data?.items.map(item => <button key={item.decisionId} onClick={() => navigate({ decisionId: item.decisionId })} aria-pressed={decisionId === item.decisionId} className={`block min-h-11 w-full rounded-xl border p-3 text-left transition focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200 ${decisionId === item.decisionId ? 'border-emerald-300 bg-emerald-50 text-emerald-900' : 'border-slate-200 hover:bg-slate-50'}`}><span className="text-sm font-semibold">{projectActionLabels[item.action]}</span><span className="mt-1 block text-xs text-slate-500">{item.confirmedTransactionHash ? 'Đã xác nhận' : 'Chờ xử lý'}{item.activeChallengeId ? ' · Khiếu nại dự án' : ''}</span></button>)}
        {(page > 1 || list.data?.hasMore) && <nav className="flex flex-wrap items-center justify-between gap-2 text-sm" aria-label="Phân trang đề xuất"><button className="min-h-11 rounded-xl px-3 text-[#0e7c6b] hover:bg-emerald-50 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200 disabled:opacity-50" disabled={page <= 1 || list.isFetching} onClick={() => navigate({ page: String(page - 1) })}>Trang trước</button><span>Trang {page}</span><button className="min-h-11 rounded-xl px-3 text-[#0e7c6b] hover:bg-emerald-50 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200 disabled:opacity-50" disabled={!list.data?.hasMore || list.isFetching} onClick={() => navigate({ page: String(page + 1) })}>Trang tiếp</button></nav>}
      </section></aside>
      {decisionId ? <ProjectDecisionDetail key={`${session.userId}:${decisionId}`} decisionId={decisionId} userId={session.userId} role={session.role} /> : <div className="flex min-h-48 items-center justify-center rounded-2xl border border-dashed border-emerald-200 bg-white p-6 text-center text-sm text-slate-500">Chọn đề xuất để xem nội dung và xử lý.</div>}
    </div>}
  </div></main>;
}
