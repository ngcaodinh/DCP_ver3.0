'use client';

import { useEffect, useId, useRef, useState, type FormEvent, type ReactElement } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { readAuthSession } from '@/app/utils/authSession';
import { buildSameOriginApiUrl, fetchApi } from '@/app/utils/apiClient';
import { removeDraft } from '@/app/utils/offlineEvidenceStore';
import { FieldSessionEvidenceCameraCapture } from '../common/evidenceCamera/FieldSessionEvidenceCameraCapture';
import type { CapturedEvidencePhoto } from '../common/evidenceCamera/types';

interface ChallengeSummary { challengeId: string; projectId: string; status: 'AWAITING_SIGNATURES' | 'AWAITING_CONFIRMATIONS' | 'FROZEN' | 'RESOLVED'; freezeDecisionId: string; freezeTransactionHash: string | null }
const statusLabels: Record<ChallengeSummary['status'], string> = { AWAITING_SIGNATURES: 'Chờ Ủy ban ký', AWAITING_CONFIRMATIONS: 'Chờ xác nhận giao dịch', FROZEN: 'Đã đóng băng', RESOLVED: 'Đã giải quyết' };
const inputClass = 'mt-2 w-full rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-sm font-normal text-slate-900 outline-none transition focus:border-emerald-500 focus:ring-4 focus:ring-emerald-50 disabled:bg-slate-50';
const buttonClass = 'inline-flex min-h-11 items-center justify-center rounded-xl bg-[#0e7c6b] px-4 py-2 text-sm font-bold text-white transition hover:bg-[#0a5c50] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200 disabled:cursor-not-allowed disabled:opacity-50';

/** Gọi API bằng phiên hiện hành; không tự thử lại POST có thể đã commit. */
async function challengeApi<T>(path: string, body?: unknown): Promise<T> {
  const token = readAuthSession().accessToken;
  if (!token) throw new Error('Vui lòng đăng nhập để gửi khiếu nại.');
  const response = await fetchApi<T>(buildSameOriginApiUrl(`/api/project-governance${path}`), { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}` }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return response.data;
}

/** Khiếu nại ACTIVE mở đề xuất 5/5 riêng, không sử dụng phán quyết niêm yết 3/5. */
export default function ActiveProjectChallengePanel({ projects }: { projects: Array<{ projectId: string; name: string }> }): ReactElement {
  const client = useQueryClient();
  const userId = readAuthSession().userId;
  const formId = useId();
  const [formOpen, setFormOpen] = useState(false);
  const [projectId, setProjectId] = useState('');
  const [reason, setReason] = useState('');
  const [photos, setPhotos] = useState<CapturedEvidencePhoto[]>([]);
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const requestedPage = Number(searchParams.get('activeChallengePage') || '1');
  const page = Number.isInteger(requestedPage) && requestedPage >= 1 && requestedPage <= 10000 ? requestedPage : 1;
  const [message, setMessage] = useState('');
  const photosRef = useRef(photos);
  useEffect(() => { photosRef.current = photos; }, [photos]);
  useEffect(() => () => photosRef.current.forEach(photo => URL.revokeObjectURL(photo.previewObjectUrl)), []);
  const history = useQuery({ queryKey: ['active-project-challenges', userId, page], queryFn: () => challengeApi<{ items: ChallengeSummary[] }>(`/auditor/active-challenges?page=${page}`), enabled: !!userId, refetchInterval: 15000 });
  /** Dọn preview khi chuyển dự án hoặc sau khi chứng cứ đã được ghi nhận. */
  function clearPhotos(): void { photos.forEach(photo => URL.revokeObjectURL(photo.previewObjectUrl)); setPhotos([]); }
  /** Giữ phân trang trong URL để quay lại lịch sử mà không mất các bộ lọc portal khác. */
  function setPage(nextPage: number): void {
    const params = new URLSearchParams(searchParams.toString());
    params.set('activeChallengePage', String(nextPage));
    router.replace(`${pathname}?${params.toString()}`, { scroll: false });
  }
  const submit = useMutation({ retry: false, mutationFn: async () => {
    if (!projects.some(project => project.projectId === projectId) || reason.trim().length < 30) throw new Error('Chọn dự án ACTIVE và nhập lý do từ 30 ký tự.');
    return challengeApi<{ freezeDecisionId: string }>('/challenges', { projectId, reason: reason.trim(), clientSubmittedAt: new Date().toISOString(), photos: photos.map(({ localId, previewObjectUrl, ...photo }) => photo) });
  }, onSuccess: async () => {
    await Promise.allSettled(photos.map(photo => removeDraft(photo.localId)));
    clearPhotos(); setReason(''); setProjectId('');
    setFormOpen(false);
    setMessage('Đã gửi khiếu nại. Bạn có thể theo dõi kết quả bên dưới.');
    await client.invalidateQueries({ queryKey: ['active-project-challenges', userId] });
  } });
  /** Giữ lỗi POST cho người dùng đối chiếu lịch sử trước khi quyết định gửi lại. */
  function onSubmit(event: FormEvent<HTMLFormElement>): void { event.preventDefault(); if (submit.isPending) return; setMessage(''); submit.mutate(); }
  return <section className="mt-6 min-w-0 rounded-2xl border border-emerald-900/10 bg-[#fbfefd] p-4 sm:p-5">
    <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
      <div><h3 className="text-lg font-bold text-slate-900">Khiếu nại dự án</h3><p className="mt-1 max-w-xl text-sm leading-6 text-slate-500">Dự án chỉ đóng băng khi đủ 5/5 chữ ký và giao dịch được xác nhận.</p></div>
      {!!projects.length && <button type="button" aria-expanded={formOpen} aria-controls={formId} disabled={submit.isPending} onClick={() => setFormOpen(!formOpen)} className={`${formOpen ? 'min-h-11 rounded-xl border border-slate-200 px-4 text-sm font-semibold text-slate-600 hover:bg-slate-50 focus-visible:ring-4 focus-visible:ring-emerald-200' : buttonClass} shrink-0`}>{formOpen ? 'Thu gọn' : 'Tạo khiếu nại'}</button>}
    </div>
    {!projects.length && <p className="mt-4 text-sm text-slate-500">Chưa có dự án đang hoạt động để khiếu nại.</p>}
    {formOpen && <form id={formId} onSubmit={onSubmit} className="mt-5 space-y-4 border-t border-emerald-100 pt-5" aria-busy={submit.isPending}>
      <label className="block text-sm font-semibold text-slate-700">Dự án<select required disabled={submit.isPending} value={projectId} onChange={event => { clearPhotos(); setProjectId(event.target.value); submit.reset(); }} className={inputClass}><option value="">Chọn dự án đang hoạt động</option>{projects.map(project => <option key={project.projectId} value={project.projectId}>{project.name}</option>)}</select></label>
      <div><label className="block text-sm font-semibold text-slate-700">Lý do khiếu nại<textarea required minLength={30} maxLength={2000} rows={4} aria-describedby={`${formId}-reason-hint`} disabled={submit.isPending} value={reason} onChange={event => setReason(event.target.value)} className={`${inputClass} resize-y`} placeholder="Mô tả sự việc và căn cứ cần Ủy ban xem xét." /></label><p id={`${formId}-reason-hint`} className="mt-1 text-xs text-slate-500">Tối thiểu 30 ký tự · {reason.trim().length}/2.000</p></div>
      {projectId && <details className="rounded-xl border border-slate-200 bg-white p-3"><summary className="cursor-pointer text-sm font-semibold text-slate-700">Ảnh minh chứng <span className="font-normal text-slate-500">(không bắt buộc, tối đa 5 ảnh)</span></summary><div className="mt-3"><FieldSessionEvidenceCameraCapture key={projectId} projectId={projectId} maxPhotos={5} photos={photos} onChange={setPhotos} moduleLabel="khiếu nại dự án" disabled={submit.isPending} /></div></details>}
      <button type="submit" disabled={submit.isPending || !projectId || reason.trim().length < 30} className={`${buttonClass} w-full sm:w-auto`}>{submit.isPending ? 'Đang gửi…' : 'Gửi khiếu nại'}</button>
    </form>}
    {submit.error && <p className="mt-4 rounded-xl bg-red-50 p-3 text-sm text-red-700" role="alert">{submit.error.message || 'Chưa gửi được khiếu nại.'} Kiểm tra lịch sử trước khi gửi lại.</p>}
    {message && <p className="mt-4 rounded-xl bg-emerald-50 p-3 text-sm text-emerald-800" role="status">{message}</p>}
    <div className="mt-6 border-t border-slate-100 pt-4"><h4 className="text-sm font-bold text-slate-800">Khiếu nại của tôi</h4>
      {history.isPending && <div className="mt-3 h-20 animate-pulse rounded-xl bg-slate-100" aria-label="Đang tải lịch sử khiếu nại" />}
      {history.data?.items.length === 0 && <p className="py-5 text-sm text-slate-500">Chưa có khiếu nại ở trang này.</p>}
      {history.isError && <p className="mt-3 text-sm text-red-700" role="alert">Không tải được lịch sử. <button type="button" onClick={() => void history.refetch()} className="min-h-11 underline">Thử lại</button></p>}
      <ul className="mt-3 space-y-3">{history.data?.items.map(item => <li key={item.challengeId} className="min-w-0 rounded-xl border border-slate-200 bg-white p-4 text-sm">
        <div className="flex flex-col items-start gap-2 sm:flex-row sm:justify-between"><p className="min-w-0 break-words font-semibold text-slate-800">{projects.find(project => project.projectId === item.projectId)?.name || `Dự án ${item.projectId}`}</p><span className={`shrink-0 rounded-full px-2.5 py-1 text-xs font-semibold ${item.status === 'RESOLVED' ? 'bg-emerald-50 text-emerald-800' : item.status === 'FROZEN' ? 'bg-red-50 text-red-700' : 'bg-amber-50 text-amber-800'}`}>{statusLabels[item.status]}</span></div>
        <details className="mt-3 text-slate-500"><summary className="cursor-pointer text-xs">Thông tin đối chiếu</summary><dl className="mt-2 space-y-1 break-all text-xs"><dt>Mã đề xuất</dt><dd className="font-mono text-slate-700">{item.freezeDecisionId}</dd>{item.freezeTransactionHash && <><dt>Giao dịch đóng băng</dt><dd className="font-mono text-slate-700">{item.freezeTransactionHash}</dd></>}</dl></details>
      </li>)}</ul>
      {(page > 1 || history.data?.items.length === 25) && <nav className="mt-4 flex items-center justify-between gap-3 text-sm" aria-label="Phân trang khiếu nại"><button type="button" className="min-h-11 rounded-lg px-3 font-medium text-[#0e7c6b] hover:bg-emerald-50 disabled:text-slate-400" disabled={page <= 1 || history.isFetching} onClick={() => setPage(page - 1)}>Trang trước</button><span className="text-slate-500">Trang {page}</span><button type="button" className="min-h-11 rounded-lg px-3 font-medium text-[#0e7c6b] hover:bg-emerald-50 disabled:text-slate-400" disabled={history.data?.items.length !== 25 || history.isFetching || page >= 10000} onClick={() => setPage(page + 1)}>Trang sau</button></nav>}
    </div>
  </section>;
}
