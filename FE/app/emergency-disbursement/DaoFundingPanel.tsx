'use client';

import { useRef, useState, type FormEvent, type ReactElement } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { daoCheckoutUrl, daoFundingApi, sendDaoFundingTransaction, type DaoFunding } from './daoFundingApi';
import { emergencyErrorMessage, type EmergencyTransaction } from './emergencyApi';

const buttonStyle = 'min-h-11 rounded-xl bg-[#0e7c6b] px-3 py-2 text-sm font-medium text-white hover:bg-[#0a5c50] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200 disabled:opacity-50';
const inputStyle = 'mt-1 min-h-11 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 disabled:bg-slate-50';

/** Phần nạp dự trữ mở theo nhu cầu, tách tiền ngân hàng với bước cấp hạn mức trên Vault. */
export function DaoFundingPanel({ userId }: { userId: string }): ReactElement {
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState('');
  const [attemptId, setAttemptId] = useState<string | null>(null);
  const [hashes, setHashes] = useState<Record<string, string>>({});
  const [validationError, setValidationError] = useState('');
  const busy = useRef(false);
  const router = useRouter(); const search = useSearchParams();
  const page = Math.max(1, Math.min(10_000, Math.floor(Number(search.get('fundingPage')) || 1)));
  const client = useQueryClient();
  const queryKey = ['dao-funding', userId];
  const list = useQuery({ queryKey: [...queryKey, page], queryFn: () => daoFundingApi<{ items: DaoFunding[] }>(`?page=${page}`), enabled: open, retry: false });
  const unavailable = Boolean(list.error && 'statusCode' in list.error && [401, 403, 404].includes(Number(list.error.statusCode)));
  const mutation = useMutation({
    mutationFn: async (input: { action: 'CREATE'; fundingId: string; amountVnd: number } | { action: 'FUND' | 'CONFIRM' | 'RECOVER_LINK'; record: DaoFunding }) => {
      if (input.action === 'CREATE') return daoFundingApi<DaoFunding>('', { fundingId: input.fundingId, amountVnd: input.amountVnd });
      if (input.action === 'RECOVER_LINK') return daoFundingApi<DaoFunding>(`/${input.record.fundingId}/payment-link`, {});
      if (input.action === 'FUND') {
        const payload = await daoFundingApi<EmergencyTransaction>(`/${input.record.fundingId}/transaction`, {});
        const hash = await sendDaoFundingTransaction(payload, input.record);
        setHashes(current => ({ ...current, [input.record.fundingId]: hash }));
        return;
      }
      const transactionHash = (hashes[input.record.fundingId] || '').trim();
      if (!/^0x[0-9a-fA-F]{64}$/.test(transactionHash)) throw new Error('Nhập mã giao dịch hợp lệ để xác nhận.');
      await daoFundingApi(`/${input.record.fundingId}/confirm`, { transactionHash });
    },
    onSuccess: (_result, input) => {
      if (input.action === 'CREATE') { setAttemptId(null); setAmount(''); }
      void client.invalidateQueries({ queryKey });
    },
    onError: () => { void client.invalidateQueries({ queryKey }); },
    onSettled: () => { busy.current = false; }
  });

  /** Khóa UUID của lần gửi bị lỗi để thao tác thử lại không tạo khoản nạp thứ hai. */
  function createFunding(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (busy.current || list.isError) return;
    const amountVnd = Number(amount);
    if (!/^\d+$/.test(amount) || !Number.isSafeInteger(amountVnd) || amountVnd < 10_000) { setValidationError('Nhập số tiền nguyên từ 10.000 VNĐ.'); return; }
    setValidationError(''); busy.current = true;
    const fundingId = attemptId || crypto.randomUUID();
    setAttemptId(fundingId);
    mutation.mutate({ action: 'CREATE', fundingId, amountVnd });
  }

  /** Một lần chỉ mở một thao tác ví hoặc xác nhận để tránh gửi trùng khi bấm nhanh. */
  function fundingAction(action: 'FUND' | 'CONFIRM' | 'RECOVER_LINK', record: DaoFunding): void {
    if (busy.current || list.isError || list.isFetching) return;
    busy.current = true; mutation.mutate({ action, record });
  }

  /** Giữ nguyên hồ sơ CERF đang mở khi chuyển trang nguồn DAO. */
  function changePage(next: number): void {
    const params = new URLSearchParams(search.toString()); params.set('fundingPage', String(next));
    router.replace(`/emergency-disbursement?${params.toString()}`, { scroll: false });
  }

  return <details className="rounded-2xl border border-emerald-900/10 bg-white p-4 shadow-sm" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="min-h-11 cursor-pointer font-semibold text-[#0e7c6b] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500">Nạp dự trữ DAO</summary>
    {open && <div className="space-y-4">
      <p className="text-sm text-slate-600">Xác nhận tiền vào ngân hàng, sau đó cấp hạn mức bằng ví DAO.</p>
      {!unavailable && <form onSubmit={createFunding} className="space-y-3">
        <label className="block text-sm font-medium">Số tiền nạp DAO (VNĐ)<input className={inputStyle} inputMode="numeric" value={amount} onChange={event => setAmount(event.target.value)} disabled={mutation.isPending || Boolean(attemptId)} required /></label>
        <button className={buttonStyle} disabled={mutation.isPending || list.isError}>{attemptId ? 'Thử lại cùng yêu cầu' : 'Tạo mã thanh toán DAO'}</button>
      </form>}
      {validationError && <p role="alert" className="text-sm text-red-700">{validationError}</p>}
      {mutation.isPending && <p role="status" className="text-sm text-slate-600">Đang xử lý…</p>}
      {mutation.isError && <p role="alert" className="text-sm text-red-700">{emergencyErrorMessage(mutation.error)}</p>}
      <button type="button" className="min-h-11 rounded-lg px-2 text-sm text-[#0e7c6b] focus-visible:ring-2 focus-visible:ring-emerald-500 disabled:opacity-50" disabled={list.isFetching || mutation.isPending} onClick={() => void list.refetch()}>Làm mới tiền nạp</button>
      {list.isPending && <p role="status" className="animate-pulse text-sm">Đang tải khoản nạp…</p>}
      {list.isError && <p role="alert" className="text-sm text-red-700">{emergencyErrorMessage(list.error)}</p>}
      {!unavailable && list.data?.items.length === 0 && <p className="text-sm text-slate-600">Chưa có khoản nạp dự trữ.</p>}
      <ul className="space-y-3">{!unavailable && list.data?.items.map(record => {
        const checkout = daoCheckoutUrl(record.paymentUrl);
        const hash = hashes[record.fundingId] || '';
        const disabled = mutation.isPending || list.isError || list.isFetching;
        return <li key={record.fundingId} className="space-y-2 rounded-xl border border-slate-200 p-3">
          <p className="font-semibold">{record.amountVnd.toLocaleString('vi-VN')} VNĐ</p>
          <p className="text-xs text-slate-500">{new Date(record.createdAt).toLocaleString('vi-VN')}</p>
          <p className="text-sm text-[#0e7c6b]">{record.transactionHash ? 'Đã cấp hạn mức' : record.bankConfirmedAt ? 'Đã nhận tiền · Chờ cấp hạn mức' : 'Chờ ngân hàng xác nhận'}</p>
          {!record.bankConfirmedAt && checkout && <a href={checkout} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-11 items-center text-sm text-[#0e7c6b] underline">Mở thanh toán PayOS</a>}
          {!record.bankConfirmedAt && !checkout && <><p className="text-sm text-slate-600">Chưa nhận được link thanh toán.</p><button type="button" className={buttonStyle} disabled={disabled} onClick={() => fundingAction('RECOVER_LINK', record)}>Tìm lại link PayOS</button></>}
          {record.bankConfirmedAt && !record.transactionHash && <>
            {!hash && <button type="button" className={buttonStyle} disabled={disabled} onClick={() => fundingAction('FUND', record)}>Cấp hạn mức bằng MetaMask</button>}
            <details open={Boolean(hash)}><summary className="min-h-11 cursor-pointer text-sm text-[#0e7c6b]">Xác nhận giao dịch đã gửi</summary>
              <label className="block text-sm">Mã giao dịch cấp hạn mức<input className={`${inputStyle} font-mono`} value={hash} onChange={event => setHashes(current => ({ ...current, [record.fundingId]: event.target.value }))} disabled={mutation.isPending} /></label>
              <button type="button" className={`${buttonStyle} mt-2`} disabled={disabled || !hash.trim()} onClick={() => fundingAction('CONFIRM', record)}>Xác nhận cấp hạn mức</button>
            </details>
          </>}
          {record.transactionHash && <details><summary className="min-h-11 cursor-pointer text-sm text-[#0e7c6b]">Mã giao dịch</summary><p className="break-all font-mono text-xs">{record.transactionHash}</p></details>}
          <details><summary className="min-h-11 cursor-pointer text-sm text-[#0e7c6b]">Mã khoản nạp để đối soát</summary><p className="break-all font-mono text-xs">{record.fundingId}</p></details>
        </li>;
      })}</ul>
      {!unavailable && (page > 1 || list.data?.items.length === 25) && <nav aria-label="Phân trang nguồn DAO" className="flex justify-between text-sm">
        <button type="button" className="min-h-11 px-2 text-[#0e7c6b] disabled:opacity-50" disabled={page === 1 || list.isFetching || mutation.isPending} onClick={() => changePage(page - 1)}>Trang trước</button>
        <span className="py-3">Trang {page}</span>
        <button type="button" className="min-h-11 px-2 text-[#0e7c6b] disabled:opacity-50" disabled={page >= 10_000 || list.isFetching || mutation.isPending || list.data?.items.length !== 25} onClick={() => changePage(page + 1)}>Trang tiếp</button>
      </nav>}
    </div>}
  </details>;
}
