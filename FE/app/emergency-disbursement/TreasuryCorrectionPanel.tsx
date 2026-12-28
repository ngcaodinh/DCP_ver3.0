'use client';

import { useRef, useState, type FormEvent, type ReactElement } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { emergencyErrorMessage, type EmergencySigningPayload } from './emergencyApi';
import { signTreasuryCorrection, treasuryCorrectionApi, type TreasuryCorrection, type TreasuryCorrectionListItem } from './treasuryCorrectionApi';

const buttonStyle = 'min-h-11 rounded-xl bg-[#0e7c6b] px-4 py-2 text-sm font-medium text-white hover:bg-[#0a5c50] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200 disabled:opacity-50';
const inputStyle = 'mt-1 min-h-11 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 disabled:bg-slate-50';

/** Hiển thị tiền nguyên chính xác; dữ liệu hỏng không được biến thành số 0. */
function money(value: string | null): string {
  return value && /^\d+$/.test(value) ? `${BigInt(value).toLocaleString('vi-VN')} VNĐ` : 'Chưa xác định';
}

/** Phần đối soát mở theo nhu cầu, cùng bảng màu CERF và chỉ hiện thao tác phù hợp vai trò. */
export function TreasuryCorrectionPanel({ userId, role }: { userId: string; role: string }): ReactElement {
  const [open, setOpen] = useState(false);
  const [fundingId, setFundingId] = useState(''); const [reason, setReason] = useState('');
  const [attemptId, setAttemptId] = useState<string | null>(null);
  const busy = useRef(false); const client = useQueryClient(); const search = useSearchParams(); const router = useRouter();
  const page = Math.max(1, Math.min(10000, Math.floor(Number(search.get('correctionPage')) || 1)));
  const correctionId = search.get('correctionId') || '';
  const queryKey = ['treasury-corrections', userId];
  const list = useQuery({ queryKey: [...queryKey, 'list', page], queryFn: () => treasuryCorrectionApi<{ items: TreasuryCorrectionListItem[] }>(`?page=${page}`), enabled: open, retry: false });
  const detail = useQuery({ queryKey: [...queryKey, 'detail', correctionId], queryFn: () => treasuryCorrectionApi<TreasuryCorrection>(`/${correctionId}`), enabled: open && Boolean(correctionId), retry: false });
  // Khi quyền bị thu hồi, không tiếp tục hiển thị dữ liệu cache nhạy cảm hoặc cho phép ký trên dữ liệu cũ.
  const denied = [list.error, detail.error].some(error => error && 'statusCode' in error && [401, 403, 404].includes(Number(error.statusCode)));
  const blocked = list.isError || detail.isError || list.isFetching || detail.isFetching;
  const record = denied ? undefined : detail.data;

  /** Giữ các tham số CERF khác khi chọn hồ sơ hoặc chuyển trang đối soát. */
  function navigate(key: string, value: string): void {
    const params = new URLSearchParams(search.toString()); params.set(key, value);
    router.replace(`/emergency-disbursement?${params.toString()}`, { scroll: false });
  }

  const mutation = useMutation({
    mutationFn: async (input: { action: 'CREATE'; correctionId: string } | { action: 'SIGN' | 'APPLY'; record: TreasuryCorrection }) => {
      if (input.action === 'CREATE') {
        const result = await treasuryCorrectionApi<{ correctionId: string }>('', { correctionId: input.correctionId, fundingId: fundingId.trim(), reason: reason.trim() });
        navigate('correctionId', result.correctionId); return;
      }
      if (input.action === 'APPLY') { await treasuryCorrectionApi(`/${input.record.correctionId}/apply`, {}); return; }
      const payload = await treasuryCorrectionApi<EmergencySigningPayload>(`/${input.record.correctionId}/signing-payload`, {});
      const signature = await signTreasuryCorrection(payload, input.record);
      await treasuryCorrectionApi(`/${input.record.correctionId}/signatures`, { signingRequestId: payload.signingRequestId, signature });
    },
    onSuccess: (_result, input) => { if (input.action === 'CREATE') { setAttemptId(null); setFundingId(''); setReason(''); } },
    onSettled: () => { busy.current = false; void client.invalidateQueries({ queryKey }); }
  });

  /** Giữ UUID và nội dung khi request lỗi để thử lại không tạo nhiều hồ sơ. */
  function create(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault(); if (busy.current || blocked) return;
    const nextId = attemptId || crypto.randomUUID(); setAttemptId(nextId); busy.current = true;
    mutation.mutate({ action: 'CREATE', correctionId: nextId });
  }

  /** Một lần chỉ mở một thao tác ký hoặc áp dụng, không cho bấm đôi tạo challenge đua nhau. */
  function act(action: 'SIGN' | 'APPLY'): void {
    if (busy.current || blocked || !record) return;
    busy.current = true; mutation.mutate({ action, record });
  }

  return <details className="rounded-2xl border border-emerald-900/10 bg-white p-4 shadow-sm" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="min-h-11 cursor-pointer font-semibold text-[#0e7c6b] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500">Đối soát tiền DAO</summary>
    {open && <div className="space-y-4">
      <p className="text-sm text-slate-600">Sửa số ghi sổ theo chứng từ gốc cần đủ 5/5 Ủy ban và Regulatory độc lập.</p>
      {role === 'admin' && !denied && <details><summary className="min-h-11 cursor-pointer py-3 text-sm font-medium text-[#0e7c6b]">Lập hồ sơ sửa</summary><form onSubmit={create} className="space-y-3">
        <label className="block text-sm font-medium">Mã khoản nạp DAO<input className={inputStyle} value={fundingId} onChange={event => setFundingId(event.target.value)} required disabled={mutation.isPending || Boolean(attemptId)} /></label>
        <label className="block text-sm font-medium">Lý do sửa<textarea className={inputStyle} value={reason} onChange={event => setReason(event.target.value)} required minLength={20} maxLength={1000} disabled={mutation.isPending || Boolean(attemptId)} /></label>
        <button className={buttonStyle} disabled={mutation.isPending || blocked}>{attemptId ? 'Thử lại cùng hồ sơ' : 'Đối chiếu chứng từ và lập hồ sơ'}</button>
        {attemptId && !mutation.isPending && <button type="button" className="min-h-11 px-3 text-sm text-[#0e7c6b] underline" onClick={() => { setAttemptId(null); mutation.reset(); }}>Sửa nội dung yêu cầu</button>}
      </form></details>}
      {mutation.isPending && <p role="status" className="text-sm text-slate-600">Đang xử lý…</p>}
      {mutation.isError && <p role="alert" className="text-sm text-red-700">{emergencyErrorMessage(mutation.error)}</p>}
      {(list.error || detail.error) && <p role="alert" className="text-sm text-red-700">{emergencyErrorMessage(list.error || detail.error)}</p>}
      <button type="button" className="min-h-11 text-sm text-[#0e7c6b] underline" disabled={mutation.isPending || list.isFetching || detail.isFetching} onClick={() => { void list.refetch(); if (correctionId) void detail.refetch(); }}>Làm mới đối soát</button>
      {list.isPending && <p role="status" className="animate-pulse text-sm">Đang tải hồ sơ…</p>}
      {!denied && list.data?.items.length === 0 && <p className="text-sm text-slate-600">Chưa có hồ sơ sửa.</p>}
      <ul className="space-y-2">{!denied && list.data?.items.map(item => <li key={item.correctionId}><button type="button" disabled={mutation.isPending} aria-current={correctionId === item.correctionId ? 'true' : undefined} className={`min-h-11 w-full rounded-xl border p-3 text-left text-sm focus-visible:ring-2 focus-visible:ring-emerald-500 ${correctionId === item.correctionId ? 'border-emerald-300 bg-emerald-50' : 'border-slate-200'}`} onClick={() => navigate('correctionId', item.correctionId)}>{money(item.amountVnd)}<span className="mt-1 block text-xs text-slate-500">{new Date(item.createdAt).toLocaleString('vi-VN')}</span></button></li>)}</ul>
      {(page > 1 || list.data?.items.length === 25) && <nav className="flex items-center justify-between text-sm" aria-label="Phân trang đối soát"><button className="min-h-11 text-[#0e7c6b] disabled:opacity-40" disabled={page <= 1 || blocked || mutation.isPending} onClick={() => navigate('correctionPage', String(page - 1))}>Trang trước</button><span>Trang {page}</span><button className="min-h-11 text-[#0e7c6b] disabled:opacity-40" disabled={page >= 10000 || list.data?.items.length !== 25 || blocked || mutation.isPending} onClick={() => navigate('correctionPage', String(page + 1))}>Trang tiếp</button></nav>}
      {correctionId && detail.isPending && <p role="status" className="animate-pulse text-sm">Đang kiểm tra chữ ký…</p>}
      {record && <section aria-label="Bản sửa đối soát" className="space-y-3 rounded-xl border border-slate-200 p-3">
        <h3 className="font-semibold">{record.status === 'APPLIED' ? 'Đã áp dụng bản sửa' : record.status === 'SUPERSEDED' ? 'Nguồn đã thay đổi' : 'Chờ duyệt bản sửa'}</h3>
        <dl className="grid grid-cols-2 gap-2 text-sm"><div><dt className="text-slate-500">Đang ghi sổ</dt><dd className="font-medium">{money(record.beforeAmountVnd)}</dd></div><div><dt className="text-slate-500">Theo chứng từ</dt><dd className="font-medium text-[#0e7c6b]">{money(record.amountVnd)}</dd></div></dl>
        <p className="whitespace-pre-wrap break-words text-sm">{record.reason}</p>
        <p className="text-sm text-[#0e7c6b]">Ủy ban {record.committeeSigners.length}/5 · Regulatory {record.regulatorySigned ? 1 : 0}/1</p>
        {record.paused && <p role="status" className="text-sm text-amber-800">Ủy ban đang tạm dừng ký và áp dụng.</p>}
        <details><summary className="min-h-11 cursor-pointer py-3 text-sm text-[#0e7c6b]">Thông tin đối chiếu</summary><dl className="space-y-2 break-all text-xs"><div><dt>Khoản nạp</dt><dd className="font-mono">{record.fundingId}</dd></div><div><dt>Chứng từ đã xác minh</dt><dd className="font-mono">{record.evidenceHash}</dd></div><div><dt>Chain / nhiệm kỳ</dt><dd>{record.chainId} / {record.committeeEpoch}</dd></div></dl></details>
        {record.status === 'PENDING' && !record.paused && (role === 'admin'
          ? <button type="button" className={buttonStyle} disabled={mutation.isPending || blocked || record.committeeSigners.length !== 5 || !record.regulatorySigned} onClick={() => act('APPLY')}>Áp dụng bản sửa</button>
          : <button type="button" className={buttonStyle} disabled={mutation.isPending || blocked} onClick={() => act('SIGN')}>Ký xác nhận bản sửa</button>)}
      </section>}
    </div>}
  </details>;
}
