'use client';

import { useState, type FormEvent, type ReactElement } from 'react';
import { useMutation } from '@tanstack/react-query';
import { projectControlApi, projectControlError, projectActionLabels, type ProjectAction, type ProjectDecision } from './projectControlApi';

/** Tạo đề xuất bất biến để các thành viên cùng duyệt lý do và danh sách chứng từ. */
export default function ProjectDecisionForm({ projectId, onCreated }: { projectId: string; onCreated: (decision: ProjectDecision) => void }): ReactElement {
  const [action, setAction] = useState<ProjectAction>('FREEZE');
  const [lockId, setLockId] = useState('');
  const [penaltyFieldReportId, setPenaltyFieldReportId] = useState('');
  const [penaltyAmount, setPenaltyAmount] = useState('');
  const [reason, setReason] = useState('');
  const [evidence, setEvidence] = useState('');
  const mutation = useMutation({ retry: false, mutationFn: async () => {
    const evidenceCids = [...new Set(evidence.split(/\s+/).filter(Boolean))];
    if (reason.trim().length < 30 || reason.trim().length > 2000 || evidenceCids.length < 1 || evidenceCids.length > 20
      || evidenceCids.some(cid => !/^[A-Za-z0-9]{20,256}$/.test(cid)) || (action === 'CLEAR_EVIDENCE' && !/^\d+$/.test(lockId))) throw new Error('Cần lý do từ 30 ký tự, 1–20 CID hợp lệ và mã khóa nếu duyệt hậu kiểm.');
    return projectControlApi<ProjectDecision>('', { projectId, action, lockId: action === 'CLEAR_EVIDENCE' ? lockId : null, reason: reason.trim(), evidenceCids, ...(action === 'SLASH_AUDITOR' ? { penaltyFieldReportId: penaltyFieldReportId.trim(), ...(penaltyAmount ? { penaltyAmountVnd: Number(penaltyAmount) } : {}) } : {}) });
  }, onSuccess: onCreated });
  /** Chặn submit mặc định và chỉ tạo hồ sơ sau khi kiểm tra đầu vào. */
  function submit(event: FormEvent<HTMLFormElement>): void { event.preventDefault(); mutation.mutate(); }
  return <form onSubmit={submit} className="space-y-3 min-w-0 rounded-2xl border border-emerald-900/10 bg-white shadow-sm p-5">
    <h2 className="font-semibold">Đề xuất mới cho dự án {projectId}</h2>
    <fieldset disabled={mutation.isPending} className="min-w-0 space-y-3 disabled:opacity-70">
    <legend className="sr-only">Nội dung đề xuất</legend>
    <label className="block">Quyết định<select value={action} onChange={event => setAction(event.target.value as ProjectAction)} className="mt-1 min-h-11 w-full rounded-xl border border-slate-300 bg-white p-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600">{Object.entries(projectActionLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
    {action === 'CLEAR_EVIDENCE' && <label className="block">Mã khóa chứng từ (lock ID)<input required inputMode="numeric" pattern="[0-9]+" value={lockId} onChange={event => setLockId(event.target.value)} className="mt-1 min-h-11 w-full rounded-xl border border-slate-300 p-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600" /></label>}
    {action === 'SLASH_AUDITOR' && <label className="block">Mã biên bản auditor của dự án<input required value={penaltyFieldReportId} onChange={event => setPenaltyFieldReportId(event.target.value)} className="mt-1 min-h-11 w-full rounded-xl border border-slate-300 p-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600" /></label>}
    {action === 'SLASH_AUDITOR' && <label className="block">Số tiền phạt đề xuất (VNĐ; bỏ trống để dùng khoản đã ghi sổ)<input type="number" min={1} max={Number.MAX_SAFE_INTEGER} step={1} value={penaltyAmount} onChange={event => setPenaltyAmount(event.target.value)} className="mt-1 min-h-11 w-full rounded-xl border border-slate-300 p-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600" /></label>}
    <label className="block">Lý do và kết luận<textarea required minLength={30} maxLength={2000} value={reason} onChange={event => setReason(event.target.value)} className="mt-1 min-h-28 w-full rounded-xl border border-slate-300 p-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600" /></label>
    <label className="block">CID chứng từ (mỗi dòng một CID)<textarea required value={evidence} onChange={event => setEvidence(event.target.value)} className="mt-1 min-h-24 w-full rounded-xl border border-slate-300 p-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600 font-mono text-sm" /></label>
    <p className="text-xs leading-5 text-slate-500">{action === 'CLEAR_EVIDENCE' ? 'Trong hạn cần Chủ tịch và 2 Ủy viên; quá hạn cần đủ 5/5 chữ ký.' : 'Cần đủ 5/5 chữ ký của Ủy ban.'}</p>
    {action === 'CLOSE_PROJECT' && <p className="rounded-xl bg-red-50 p-3 text-sm text-red-700">Hủy dự án sẽ chặn vĩnh viễn quyên góp và giải ngân.</p>}
    {mutation.isError && <p role="alert" className="text-red-700">{projectControlError(mutation.error)}</p>}
    <button disabled={mutation.isPending} className="min-h-11 rounded-xl bg-[#0e7c6b] hover:bg-[#0a5c50] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200 px-4 py-2 text-white disabled:opacity-50">{mutation.isPending ? 'Đang tạo đề xuất…' : 'Tạo đề xuất chờ ký'}</button>
    </fieldset>
  </form>;
}
