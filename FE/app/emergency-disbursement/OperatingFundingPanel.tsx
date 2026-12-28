'use client';

import { useRef, useState, type FormEvent, type ReactElement } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { operatingCheckoutUrl, operatingFundingApi, type OperatingFunding } from './operatingFundingApi';
import { emergencyErrorMessage } from './emergencyApi';

const buttonStyle = 'min-h-11 rounded-xl bg-[#0e7c6b] px-3 py-2 text-sm font-medium text-white hover:bg-[#0a5c50] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200 disabled:opacity-50';
const inputStyle = 'mt-1 min-h-11 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 disabled:bg-slate-50';

/** Khoản nạp kinh phí hiển thị theo nhu cầu; không gọi tổng nạp là số dư có thể chi. */
export function OperatingFundingPanel({ userId, role }: { userId: string; role: 'admin' | 'organizations' }): ReactElement {
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState('');
  const [attemptId, setAttemptId] = useState<string | null>(null);
  const [validationError, setValidationError] = useState('');
  const busy = useRef(false);
  const router = useRouter(); const search = useSearchParams();
  const page = Math.max(1, Math.min(10_000, Math.floor(Number(search.get('operatingPage')) || 1)));
  const client = useQueryClient();
  const queryKey = ['operating-funding', userId, role];
  const list = useQuery({ queryKey: [...queryKey, page], queryFn: () => operatingFundingApi<{ items: OperatingFunding[] }>(`?page=${page}`), enabled: open, retry: false });
  const unavailable = Boolean(list.error && 'statusCode' in list.error && [401, 403, 404].includes(Number(list.error.statusCode)));
  const mutation = useMutation({
    mutationFn: (input: { action: 'CREATE'; fundingId: string; amountVnd: number } | { action: 'RECOVER_LINK'; fundingId: string }) => input.action === 'CREATE'
      ? operatingFundingApi<OperatingFunding>('', { fundingId: input.fundingId, amountVnd: input.amountVnd })
      : operatingFundingApi<OperatingFunding>(`/${input.fundingId}/payment-link`, {}),
    onSuccess: (_result, input) => {
      if (input.action === 'CREATE') { setAttemptId(null); setAmount(''); }
      void client.invalidateQueries({ queryKey });
    },
    onError: () => { void client.invalidateQueries({ queryKey }); },
    onSettled: () => { busy.current = false; }
  });

  /** Giữ cùng mã và số tiền khi thử lại sau timeout; không tạo khoản nạp thứ hai. */
  function createFunding(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (busy.current || list.isError || list.isFetching) return;
    const amountVnd = Number(amount);
    if (!/^\d+$/.test(amount) || !Number.isSafeInteger(amountVnd) || amountVnd < 10_000) { setValidationError('Nhập số tiền nguyên từ 10.000 VNĐ.'); return; }
    setValidationError(''); busy.current = true;
    const fundingId = attemptId || crypto.randomUUID();
    setAttemptId(fundingId);
    mutation.mutate({ action: 'CREATE', fundingId, amountVnd });
  }

  /** Chỉ tra lại link của khoản nạp đã có; khóa thao tác bấm nhanh hoặc dữ liệu lỗi. */
  function recoverLink(fundingId: string): void {
    if (busy.current || list.isError || list.isFetching) return;
    busy.current = true; mutation.mutate({ action: 'RECOVER_LINK', fundingId });
  }

  /** Chuyển trang kinh phí và giữ nguyên hồ sơ CERF đang xem. */
  function changePage(next: number): void {
    const params = new URLSearchParams(search.toString()); params.set('operatingPage', String(next));
    router.replace(`/emergency-disbursement?${params.toString()}`, { scroll: false });
  }

  return <details className="rounded-2xl border border-emerald-900/10 bg-white p-4 shadow-sm" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="min-h-11 cursor-pointer font-semibold text-[#0e7c6b] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500">Nạp kinh phí chuyển tiền</summary>
    {open && <div className="space-y-4">
      <p className="text-sm text-slate-600">Kinh phí {role === 'admin' ? 'hệ thống' : 'của tổ chức'}. Tiền nạp được ghi riêng; phí thực thu sẽ được đối soát sau.</p>
      {!unavailable && <form onSubmit={createFunding} className="space-y-3">
        <label className="block text-sm font-medium">Số tiền nạp kinh phí (VNĐ)<input className={inputStyle} inputMode="numeric" value={amount} onChange={event => setAmount(event.target.value)} disabled={mutation.isPending || Boolean(attemptId)} required /></label>
        <button className={buttonStyle} disabled={mutation.isPending || list.isError || list.isFetching}>{attemptId ? 'Thử lại cùng yêu cầu' : 'Tạo mã nạp kinh phí'}</button>
      </form>}
      {validationError && <p role="alert" className="text-sm text-red-700">{validationError}</p>}
      {mutation.isPending && <p role="status" className="text-sm text-slate-600">Đang xử lý…</p>}
      {mutation.isError && <p role="alert" className="text-sm text-red-700">{emergencyErrorMessage(mutation.error)}</p>}
      <button type="button" className="min-h-11 rounded-lg px-2 text-sm text-[#0e7c6b] focus-visible:ring-2 focus-visible:ring-emerald-500 disabled:opacity-50" disabled={list.isFetching || mutation.isPending} onClick={() => void list.refetch()}>Làm mới kinh phí</button>
      {list.isPending && <p role="status" className="animate-pulse text-sm">Đang tải khoản nạp…</p>}
      {list.isError && <p role="alert" className="text-sm text-red-700">{emergencyErrorMessage(list.error)}</p>}
      {!unavailable && list.data?.items.length === 0 && <p className="text-sm text-slate-600">Chưa có khoản nạp kinh phí.</p>}
      <ul className="space-y-3">{!unavailable && list.data?.items.map(record => {
        const checkout = operatingCheckoutUrl(record.paymentUrl);
        const disabled = mutation.isPending || list.isError || list.isFetching;
        return <li key={record.fundingId} className="space-y-2 rounded-xl border border-slate-200 p-3">
          <p className="font-semibold">{record.amountVnd.toLocaleString('vi-VN')} VNĐ</p>
          <p className="text-xs text-slate-500">{new Date(record.createdAt).toLocaleString('vi-VN')}</p>
          <p className="text-sm text-[#0e7c6b]">{record.bankConfirmedAt ? 'Đã xác nhận tiền nạp' : 'Chờ xác nhận tiền nạp'}</p>
          {!record.bankConfirmedAt && checkout && !list.isError && <a href={checkout} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-11 items-center text-sm text-[#0e7c6b] underline focus-visible:ring-2 focus-visible:ring-emerald-500">Mở thanh toán PayOS</a>}
          {!record.bankConfirmedAt && !checkout && <button type="button" className={buttonStyle} disabled={disabled} onClick={() => recoverLink(record.fundingId)}>Tìm lại link PayOS</button>}
          <details><summary className="min-h-11 cursor-pointer text-sm text-[#0e7c6b] focus-visible:ring-2 focus-visible:ring-emerald-500">Mã khoản nạp để đối soát</summary><p className="break-all font-mono text-xs">{record.fundingId}</p></details>
        </li>;
      })}</ul>
      {!unavailable && (page > 1 || list.data?.items.length === 25) && <nav aria-label="Phân trang kinh phí" className="flex justify-between text-sm">
        <button type="button" className="min-h-11 px-2 text-[#0e7c6b] focus-visible:ring-2 focus-visible:ring-emerald-500 disabled:opacity-50" disabled={page === 1 || list.isFetching || mutation.isPending} onClick={() => changePage(page - 1)}>Trang trước</button>
        <span className="py-3">Trang {page}</span>
        <button type="button" className="min-h-11 px-2 text-[#0e7c6b] focus-visible:ring-2 focus-visible:ring-emerald-500 disabled:opacity-50" disabled={page >= 10_000 || list.isFetching || mutation.isPending || list.data?.items.length !== 25} onClick={() => changePage(page + 1)}>Trang tiếp</button>
      </nav>}
    </div>}
  </details>;
}
