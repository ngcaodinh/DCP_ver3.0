'use client';

import { useEffect, useId, useRef, useState, type FormEvent, type ReactElement } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { FieldSessionEvidenceCameraCapture } from '../components/common/evidenceCamera/FieldSessionEvidenceCameraCapture';
import type { CapturedEvidencePhoto } from '../components/common/evidenceCamera/types';
import { removeDraft } from '../utils/offlineEvidenceStore';
import { emergencyApi, emergencyErrorMessage } from './emergencyApi';

/** Thu ảnh hiện trường và giải trình hậu kiểm; lỗi gửi giữ nguyên bản nháp, thành công mới dọn ảnh cục bộ. */
export function EmergencyPostAuditForm({ requestId, projectId }: { requestId: string; projectId: string }): ReactElement {
  const client = useQueryClient();
  const noteHintId = useId();
  const [photos, setPhotos] = useState<CapturedEvidencePhoto[]>([]);
  const [note, setNote] = useState('');
  const [documents, setDocuments] = useState('');
  const photosRef = useRef(photos);
  photosRef.current = photos;
  useEffect(() => () => photosRef.current.forEach(photo => URL.revokeObjectURL(photo.previewObjectUrl)), []);
  const mutation = useMutation({ retry: false, mutationFn: async () => {
    if (!photos.length || photos.length > 5 || note.trim().length < 20) throw new Error('Cần 1–5 ảnh và giải trình từ 20 ký tự.');
    const evidenceCids = [...new Set(documents.split(/\s+/).filter(Boolean))];
    if (evidenceCids.length > 20) throw new Error('Tối đa 20 tài liệu bổ sung.');
    await emergencyApi(`/${requestId}/post-audit`, { note: note.trim(), evidenceCids, clientSubmittedAt: new Date().toISOString(), photos: photos.map(({ localId, previewObjectUrl, ...photo }) => photo) });
  }, onSuccess: async () => {
    await Promise.allSettled(photos.map(photo => removeDraft(photo.localId)));
    photos.forEach(photo => URL.revokeObjectURL(photo.previewObjectUrl));
    photosRef.current = [];
    setPhotos([]); setNote(''); setDocuments('');
    await client.invalidateQueries({ queryKey: ['cerf'] });
  } });
  /** Chặn gửi liên tiếp trong lúc HTTP đang xử lý nhưng không xóa chứng từ khi có lỗi. */
  function submit(event: FormEvent<HTMLFormElement>): void { event.preventDefault(); if (!mutation.isPending) mutation.mutate(); }
  return <form onSubmit={submit} aria-busy={mutation.isPending} className="space-y-4 border-t border-slate-100 pt-5">
    <div><h3 className="font-semibold text-slate-900">Nộp chứng từ hậu kiểm</h3><p className="mt-1 text-sm text-slate-500">Đính kèm 1–5 ảnh thực tế và đối chiếu kết quả cứu trợ với mốc thời gian đã khai.</p></div>
    <div><label className="block text-sm font-medium text-slate-700">Kết quả thực hiện<textarea className="mt-2 w-full rounded-xl border border-slate-200 px-3 py-2.5 outline-none focus:border-emerald-500 focus:ring-4 focus:ring-emerald-50" rows={3} value={note} onChange={event => setNote(event.target.value)} minLength={20} maxLength={2000} required disabled={mutation.isPending} aria-describedby={noteHintId} placeholder="Nêu thời điểm thực hiện, kết quả và lý do nếu khác kế hoạch." /></label><p id={noteHintId} className="mt-1 text-xs text-slate-500">Tối thiểu 20 ký tự · {note.trim().length}/2.000</p></div>
    <FieldSessionEvidenceCameraCapture projectId={projectId} maxPhotos={5} photos={photos} onChange={setPhotos} moduleLabel="hậu kiểm cứu trợ" disabled={mutation.isPending} />
    <details><summary className="min-h-11 cursor-pointer py-2 text-sm text-slate-600">Tài liệu bổ sung (không bắt buộc)</summary><label className="block text-sm text-slate-600">Mã CID tài liệu đã lưu, mỗi dòng một mã<textarea className="mt-2 w-full rounded-xl border border-slate-200 p-3 font-mono text-xs outline-none focus:border-emerald-500 focus:ring-4 focus:ring-emerald-50" value={documents} onChange={event => setDocuments(event.target.value)} maxLength={6020} disabled={mutation.isPending} /></label></details>
    <button className="min-h-11 rounded-xl bg-[#0e7c6b] px-4 py-2 text-sm font-semibold text-white hover:bg-[#0a5c50] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200 disabled:cursor-not-allowed disabled:opacity-50" disabled={mutation.isPending || !photos.length || photos.length > 5 || note.trim().length < 20}>{mutation.isPending ? 'Đang nộp…' : 'Nộp hậu kiểm'}</button>
    {mutation.isError && <p role="alert" className="text-sm text-red-700">{emergencyErrorMessage(mutation.error)} Kiểm tra hồ sơ trước khi gửi lại.</p>}
    {mutation.isSuccess && <p role="status" className="text-sm text-emerald-800">Đã nộp hậu kiểm. Việc mở khóa chờ Ủy ban phê duyệt.</p>}
  </form>;
}
