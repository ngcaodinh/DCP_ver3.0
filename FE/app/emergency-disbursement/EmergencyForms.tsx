'use client';

import { useState, type FormEvent, type ReactElement } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { emergencyApi, emergencyErrorMessage } from './emergencyApi';

const CATEGORIES = [
  ['MEDICAL_EMERGENCY', 'Cấp cứu y tế'], ['CLEAN_WATER', 'Nước sạch'], ['EMERGENCY_FOOD', 'Lương thực khẩn cấp'],
  ['EVACUATION_TRANSPORT', 'Vận chuyển sơ tán'], ['LIFE_JACKET_AND_RESCUE_GEAR', 'Áo phao và thiết bị cứu hộ']
];
const FIELD_CLASS = 'mt-2 w-full rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-sm outline-none focus:border-emerald-500 focus:ring-4 focus:ring-emerald-50';

/** Form có nhãn rõ ràng cho vendor, công bố VNDMS và hồ sơ tổ chức theo đúng vai hiện tại. */
export function EmergencyForms({ role, userId, onCreated }: { role: string; userId: string; onCreated: (id: string) => void }): ReactElement | null {
  const [message, setMessage] = useState('');
  const [inputError, setInputError] = useState('');
  const [requestGdacsException, setRequestGdacsException] = useState(false);
  const queryClient = useQueryClient();
  const router = useRouter();
  const params = useSearchParams();
  const vendorPage = Math.max(1, Math.min(10_000, Math.floor(Number(params.get('vendorPage')) || 1)));
  const vendors = useQuery({ queryKey: ['cerf-vendors', userId, vendorPage], queryFn: () => emergencyApi<{ items: Array<{ vendorId: string; legalName: string; verifiedAt: string }> }>(`/vendors?page=${vendorPage}`), enabled: role === 'organizations' });
  const mutation = useMutation({
    retry: false,
    mutationFn: ({ path, body }: { path: string; body: Record<string, unknown> }) => emergencyApi<{ emergencyRequestId?: string; attestationId?: string; vendorId?: string; requiresGdacsException?: boolean }>(path, body),
    onSuccess: async result => {
      setMessage(result.attestationId ? `Mã chứng thực VNDMS: ${result.attestationId}` : result.vendorId ? `Đã đăng ký nhà cung cấp. Thời gian chờ: 7 ngày.` : result.requiresGdacsException ? 'Hồ sơ chờ Chair và hai Member ký ngoại lệ GDACS.' : 'Đã tạo hồ sơ CERF.');
      await queryClient.invalidateQueries({ queryKey: ['cerf'] });
      if (result.emergencyRequestId) onCreated(result.emergencyRequestId);
    }
  });
  /** Giữ trang nhà cung cấp trong URL để tải lại không mất vị trí lựa chọn. */
  function changeVendorPage(page: number): void {
    const next = new URLSearchParams(params.toString());
    next.set('vendorPage', String(page));
    router.replace(`/emergency-disbursement?${next.toString()}`, { scroll: false });
  }
  /** Chuẩn hóa dữ liệu form và giao ngày giờ địa phương cho backend bằng ISO timestamp. */
  function submit(event: FormEvent<HTMLFormElement>, path: string): void {
    event.preventDefault();
    if (mutation.isPending) return;
    setMessage('');
    setInputError('');
    const values = Object.fromEntries(new FormData(event.currentTarget).entries());
    const body: Record<string, unknown> = { ...values };
    if ('amount' in values) body.amount = Number(values.amount);
    if ('timeCriticalAt' in values) {
      const timeCriticalAt = new Date(String(values.timeCriticalAt));
      if (!Number.isFinite(timeCriticalAt.getTime())) { setInputError('Vui lòng nhập mốc thời gian cứu sinh hợp lệ.'); return; }
      body.timeCriticalAt = timeCriticalAt.toISOString();
    }
    if ('disasterFromAt' in values) {
      const disasterFromAt = new Date(String(values.disasterFromAt));
      if (!Number.isFinite(disasterFromAt.getTime()) || disasterFromAt.getTime() > Date.now()) { setInputError('Thời điểm bắt đầu thiên tai phải hợp lệ và không ở tương lai.'); return; }
      body.disasterFromAt = disasterFromAt.toISOString();
    }
    mutation.mutate({ path, body });
  }
  /** Dựng input chung với nhãn truy cập được bằng bàn phím và trình đọc màn hình. */
  function field(name: string, label: string, type = 'text', maximum = 300): ReactElement {
    return <label key={name} className="block text-sm">{label}<input className={FIELD_CLASS} name={name} type={type} required maxLength={maximum} {...(type === 'number' ? { min: 1, max: Number.MAX_SAFE_INTEGER, step: 1 } : {})} /></label>;
  }
  if (!['organizations', 'regulatory', 'admin'].includes(role)) return null;
  return <section className="space-y-4 min-w-0 rounded-2xl border border-emerald-900/10 bg-white shadow-sm p-5">
    <fieldset disabled={mutation.isPending} aria-busy={mutation.isPending} className="min-w-0 space-y-4 disabled:opacity-70"><legend className="sr-only">Thông tin CERF</legend>
    {role === 'organizations' && <form className="space-y-3" onSubmit={event => submit(event, '')}>
      <h2 className="text-lg font-semibold">Tạo hồ sơ cứu trợ khẩn cấp</h2>
      {field('projectId', 'Mã dự án')}
      <label className="block text-sm">Nhà cung cấp đã thẩm định<select className={FIELD_CLASS} name="vendorId" required defaultValue=""><option value="" disabled>Chọn nhà cung cấp</option>{vendors.data?.items.map(vendor => {
        const ready = Date.now() >= new Date(vendor.verifiedAt).getTime() + 7 * 86400000;
        return <option key={vendor.vendorId} value={vendor.vendorId} disabled={!ready}>{vendor.legalName}{ready ? '' : ' — chưa đủ 7 ngày'}</option>;
      })}</select></label>
      {vendors.isError && <p role="alert">{emergencyErrorMessage(vendors.error)}</p>}
      {vendors.isPending && <p role="status" className="text-sm text-slate-500">Đang tải nhà cung cấp…</p>}
      {vendors.data?.items.length === 0 && <p className="text-sm text-slate-500">Chưa có nhà cung cấp trên trang này.</p>}
      {(vendorPage > 1 || vendors.data?.items.length === 25) && <nav className="flex items-center justify-between gap-2 text-sm" aria-label="Phân trang nhà cung cấp"><button className="min-h-11 rounded-lg px-2 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 disabled:opacity-40" type="button" disabled={vendorPage === 1 || vendors.isFetching} onClick={() => changeVendorPage(vendorPage - 1)}>Trang trước</button><span>{vendorPage}</span><button className="min-h-11 rounded-lg px-2 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 disabled:opacity-40" type="button" disabled={vendorPage >= 10_000 || vendors.isFetching || vendors.data?.items.length !== 25} onClick={() => changeVendorPage(vendorPage + 1)}>Trang tiếp</button></nav>}
      {field('amount', 'Số tiền (VNĐ)', 'number')}
      <label className="block text-sm">Hành động cứu sinh<select className={FIELD_CLASS} name="category" required>{CATEGORIES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
      {field('timeCriticalAt', 'Mốc nguy hiểm đến tính mạng (trong 72 giờ tới)', 'datetime-local')}
      {field('timeCriticalBasis', 'Cơ sở xác định mốc thời gian', 'text', 2000)}
      {field('vndmsAttestationId', 'Mã chứng thực VNDMS do Cơ quan giám sát cấp')}
      <details><summary className="min-h-11 cursor-pointer rounded-lg py-2 text-sm text-slate-600 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200">Khi GDACS gián đoạn</summary>
        <label className="flex min-h-11 items-center gap-2 text-sm"><input type="checkbox" checked={requestGdacsException} onChange={event => setRequestGdacsException(event.target.checked)} />Đề nghị ngoại lệ nếu hệ thống xác nhận lỗi nguồn</label>
        {requestGdacsException && <div className="space-y-3"><p className="text-sm text-slate-600">Cần Chair và hai Member ký căn cứ riêng. Hồ sơ ngoài vùng ảnh hưởng vẫn bị từ chối.</p>
          {field('gdacsFallbackReason', 'Lý do và căn cứ vùng dự án chịu ảnh hưởng', 'text', 2000)}
          {field('disasterFromAt', 'Thời điểm bắt đầu thiên tai theo công bố VNDMS', 'datetime-local')}
        </div>}
      </details>
      <button className="min-h-11 rounded-xl bg-[#0e7c6b] hover:bg-[#0a5c50] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200 px-4 py-2 text-white disabled:opacity-50" disabled={mutation.isPending}>Tạo hồ sơ</button>
    </form>}
    {role === 'regulatory' && <form className="space-y-3" onSubmit={event => submit(event, '/vndms-attestations')}>
      <h2 className="text-lg font-semibold">Chứng thực công bố thiên tai</h2>
      {field('projectId', 'Mã dự án')}{field('publicationUrl', 'Liên kết công bố VNDMS chính thức', 'url', 2000)}{field('evidenceCid', 'CID tài liệu công bố')}
      <button className="min-h-11 rounded-xl bg-[#0e7c6b] hover:bg-[#0a5c50] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200 px-4 py-2 text-white" disabled={mutation.isPending}>Ghi nhận chứng thực</button>
    </form>}
    {['admin', 'regulatory'].includes(role) && <details><summary className="cursor-pointer font-semibold">Đăng ký nhà cung cấp đã thẩm định</summary>
      <form className="mt-3 space-y-3" onSubmit={event => submit(event, '/vendors')}>
        {field('legalName', 'Tên pháp nhân', 'text', 200)}{field('taxIdentificationNumber', 'Mã số thuế', 'text', 50)}
        {field('bankCode', 'Mã BIN ngân hàng', 'text', 30)}{field('bankAccountNumber', 'Số tài khoản', 'text', 80)}
        {field('accountHolderName', 'Tên chủ tài khoản', 'text', 200)}{field('vendorType', 'Loại đơn vị (bệnh viện, vận tải…)')}
        <p className="text-sm text-slate-600">Nhà cung cấp cần chờ ít nhất 7 ngày trước khi nhận khoản chi CERF.</p>
        <button className="min-h-11 rounded-xl bg-[#0e7c6b] hover:bg-[#0a5c50] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200 px-4 py-2 text-white" disabled={mutation.isPending}>Đăng ký</button>
      </form>
    </details>}
    </fieldset>
    {mutation.isPending && <p role="status" className="text-sm text-slate-600">Đang lưu hồ sơ…</p>}
    {inputError && <p role="alert" className="text-sm text-red-700">{inputError}</p>}
    {message && <p role="status" className="break-all text-green-800">{message}</p>}
    {mutation.isError && <p role="alert" className="text-red-700">{emergencyErrorMessage(mutation.error)}</p>}
  </section>;
}
