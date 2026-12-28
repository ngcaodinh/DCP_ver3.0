'use client';

import { useEffect, useRef, useState, type FormEvent, type ReactElement } from 'react';
import { useMutation } from '@tanstack/react-query';
import { FieldSessionEvidenceCameraCapture } from '../common/evidenceCamera/FieldSessionEvidenceCameraCapture';
import type { CapturedEvidencePhoto } from '../common/evidenceCamera/types';
import { buildSameOriginApiUrl, fetchApi } from '@/app/utils/apiClient';
import { readAuthSession } from '@/app/utils/authSession';
import { removeDraft } from '@/app/utils/offlineEvidenceStore';

interface VerificationProject { projectId: string; name: string; pendingFieldVerificationBatchIndex?: number | null }

/** Tái sử dụng camera hiện trường để nộp biên bản riêng cho từng đợt giải ngân. */
export default function DisbursementFieldVerificationForm({ projects, onSubmitted }: { projects: VerificationProject[]; onSubmitted: () => Promise<void> }): ReactElement {
  const [projectId, setProjectId] = useState('');
  const [note, setNote] = useState('');
  const [vatInvoiceCid, setVatInvoiceCid] = useState('');
  const [supplyContractCid, setSupplyContractCid] = useState('');
  const [photos, setPhotos] = useState<CapturedEvidencePhoto[]>([]);
  const [message, setMessage] = useState('');
  const photosRef = useRef(photos);
  const eligible = projects.filter(project => (project.pendingFieldVerificationBatchIndex ?? 0) >= 2);
  const selected = eligible.find(project => project.projectId === projectId);
  useEffect(() => { photosRef.current = photos; }, [photos]);
  useEffect(() => () => photosRef.current.forEach(photo => URL.revokeObjectURL(photo.previewObjectUrl)), []);

  /** Thu hồi preview khi chuyển dự án hoặc nộp thành công. */
  function clearPhotos(): void { photos.forEach(photo => URL.revokeObjectURL(photo.previewObjectUrl)); setPhotos([]); }

  const submission = useMutation({
    /** Gửi đúng số đợt server công bố; loại các trường preview nội bộ khỏi payload. */
    mutationFn: async (): Promise<void> => {
      const token = readAuthSession().accessToken;
      if (!token || !selected) throw new Error('Cần đăng nhập và chọn dự án đang chờ xác minh.');
      if (!photos.length || note.trim().length < 20) throw new Error('Cần ít nhất một ảnh và ghi chú từ 20 ký tự.');
      await fetchApi(buildSameOriginApiUrl('/api/oracle/disbursement-field-verification'), {
        method: 'POST', headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ projectId, batchIndex: selected.pendingFieldVerificationBatchIndex, note: note.trim(),
          vatInvoiceCid: vatInvoiceCid.trim() || undefined, supplyContractCid: supplyContractCid.trim() || undefined,
          clientSubmittedAt: new Date().toISOString(), photos: photos.map(({ localId, previewObjectUrl, ...photo }) => photo) })
      });
    },
    /** Dọn bản nháp sau commit và cập nhật danh sách đợt còn thiếu. */
    onSuccess: async (): Promise<void> => {
      await Promise.allSettled(photos.map(photo => removeDraft(photo.localId)));
      clearPhotos(); setNote(''); setVatInvoiceCid(''); setSupplyContractCid(''); setProjectId(''); setMessage('Đã nộp biên bản theo đợt.');
      await onSubmitted();
    }
  });

  /** Chặn submit HTML mặc định để mutation quản lý trạng thái và lỗi. */
  function submit(event: FormEvent<HTMLFormElement>): void { event.preventDefault(); setMessage(''); submission.mutate(); }

  return <section className="mt-6 rounded-2xl border border-emerald-200 bg-white p-5">
    <h3 className="text-lg font-bold text-slate-900">Xác minh đợt giải ngân tiếp theo</h3>
    <p className="mt-2 text-sm text-slate-600">Từ đợt 2, mỗi đợt cần một biên bản riêng. Biên bản chỉ được sử dụng cho một yêu cầu giải ngân.</p>
    {!eligible.length ? <p className="mt-4 text-sm text-slate-600">Chưa có đợt tiếp theo cần xác minh.</p> : <form onSubmit={submit} className="mt-4 space-y-4">
      <label className="block text-sm font-semibold">Dự án và đợt cần xác minh
        <select className="mt-2 w-full rounded-lg border p-3" required value={projectId} disabled={submission.isPending}
          onChange={event => { setProjectId(event.target.value); clearPhotos(); setVatInvoiceCid(''); setSupplyContractCid(''); submission.reset(); }}>
          <option value="">Chọn dự án</option>
          {eligible.map(project => <option key={project.projectId} value={project.projectId}>{project.name} — Đợt {project.pendingFieldVerificationBatchIndex}</option>)}
        </select>
      </label>
      <p className="text-sm text-slate-600">Chứng từ bổ sung tính vào mức đầy đủ hồ sơ. Chỉ nhập CID của chứng từ đã nộp và đã được bạn kiểm tra.</p>
      <label className="block text-sm font-semibold">CID hóa đơn VAT (nếu có)
        <input className="mt-2 w-full rounded-lg border p-3" maxLength={256} value={vatInvoiceCid} disabled={submission.isPending} onChange={event => setVatInvoiceCid(event.target.value)} />
      </label>
      <label className="block text-sm font-semibold">CID hợp đồng cung ứng (nếu có)
        <input className="mt-2 w-full rounded-lg border p-3" maxLength={256} value={supplyContractCid} disabled={submission.isPending} onChange={event => setSupplyContractCid(event.target.value)} />
      </label>
      <label className="block text-sm font-semibold">Ghi chú kiểm tra thực địa
        <textarea className="mt-2 w-full rounded-lg border p-3" required minLength={20} maxLength={2000} rows={4} value={note} disabled={submission.isPending} onChange={event => setNote(event.target.value)} />
      </label>
      {selected && <FieldSessionEvidenceCameraCapture key={`${projectId}:${selected.pendingFieldVerificationBatchIndex}`} projectId={projectId} maxPhotos={5} photos={photos} onChange={setPhotos} moduleLabel={`biên bản đợt ${selected.pendingFieldVerificationBatchIndex}`} disabled={submission.isPending} />}
      <button type="submit" disabled={!selected || submission.isPending || !photos.length} className="min-h-11 rounded-xl bg-[#0e7c6b] px-5 py-3 font-semibold text-white transition hover:bg-[#0a5c50] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200 disabled:opacity-50">{submission.isPending ? 'Đang nộp…' : 'Nộp biên bản theo đợt'}</button>
    </form>}
    {submission.error && <p className="mt-3 text-red-700" role="alert">{submission.error.message || 'Không thể nộp biên bản.'}</p>}
    {message && <p className="mt-3 text-emerald-800" role="status">{message}</p>}
  </section>;
}
