'use client';

import { useEffect, useState } from 'react';
import { buildApiUrl, fetchApi, type ApiErrorResponse } from '@/app/utils/apiClient';
import { readAuthSession } from '@/app/utils/authSession';

type FeeOwner = { chargedVnd: string; refundedVnd: string; netVnd: string };
type FeeSummary = { requestId: string; status: 'UNVERIFIED' | 'RECORDED'; actualFeeVnd: string | null;
  refundedFeeVnd: string | null; organization: FeeOwner | null; system: FeeOwner | null };
const BUTTON_CLASS = 'min-h-11 rounded-lg px-3 py-2 text-sm font-medium text-[#0e7c6b] hover:bg-emerald-50 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200 disabled:opacity-50';

/** Chỉ định dạng chuỗi nguyên từ sổ; không chuyển qua Number làm tròn tiền lớn. */
function currency(value: string): string { return `${new Intl.NumberFormat('vi-VN').format(BigInt(value))} ₫`; }

/** Giữ riêng vòng đời dữ liệu theo hồ sơ/phiên; đóng panel hoặc đổi hồ sơ sẽ hủy request cũ. */
function FeeSummaryContent({ requestId, userId }: { requestId: string; userId: string }) {
  const [data, setData] = useState<FeeSummary | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setLoading(true); setError(''); setData(null);
    async function load() {
      try {
        const session = readAuthSession();
        if (!session.accessToken || session.userId !== userId) throw new Error('Phiên đăng nhập đã đổi.');
        const response = await fetchApi<FeeSummary>(buildApiUrl(`/api/disbursement/operating-fees/${encodeURIComponent(requestId)}`), {
          method: 'GET', headers: { Authorization: `Bearer ${session.accessToken}` }, cache: 'no-store', signal: controller.signal
        });
        const currentSession = readAuthSession();
        if (currentSession.userId !== userId || currentSession.accessToken !== session.accessToken) throw new Error('Phiên đăng nhập đã đổi.');
        const summary = response.data;
        if (!summary || summary.requestId !== requestId || !['UNVERIFIED', 'RECORDED'].includes(summary.status)) throw new Error('Dữ liệu phí chưa hợp lệ.');
        if (summary.status === 'RECORDED' && (!summary.organization || !summary.system || [summary.actualFeeVnd, summary.refundedFeeVnd,
          summary.organization.chargedVnd, summary.organization.refundedVnd, summary.organization.netVnd,
          summary.system.chargedVnd, summary.system.refundedVnd, summary.system.netVnd].some(value => typeof value !== 'string' || !/^(0|[1-9]\d{0,77})$/.test(value)))) {
          throw new Error('Dữ liệu phí chưa hợp lệ.');
        }
        if (active) setData(summary);
      } catch (cause) {
        if (active) setError((cause as Partial<ApiErrorResponse>).errorCode === 'FEE_LEDGER_INCONSISTENT'
          ? 'Phí đang chờ đối soát.' : 'Chưa tải được thông tin phí.');
      } finally { if (active) setLoading(false); }
    }
    void load();
    return () => { active = false; controller.abort(); };
  }, [requestId, userId, reload]);

  return <div className="space-y-2 pb-2 text-sm text-slate-700">
    {loading && <p role="status">Đang tải phí…</p>}
    {error && <p role="alert">{error}</p>}
    {!loading && data?.status === 'UNVERIFIED' && <p>Phí thực tế: <span className="font-medium">Chưa xác định</span></p>}
    {!loading && data?.status === 'RECORDED' && data.organization && data.system && <dl className="grid gap-2 sm:grid-cols-2">
      <div><dt>Phí đã ghi nhận</dt><dd className="font-medium">{currency(data.actualFeeVnd!)}</dd></div>
      {data.refundedFeeVnd !== '0' && <div><dt>Tổng phí đã hoàn</dt><dd className="font-medium">{currency(data.refundedFeeVnd!)}</dd></div>}
      <div><dt>Phần tổ chức chịu{data.refundedFeeVnd !== '0' ? ' sau hoàn' : ''}</dt><dd className="font-medium">{currency(data.organization.netVnd)}</dd></div>
      <div><dt>Hệ thống hỗ trợ{data.refundedFeeVnd !== '0' ? ' sau hoàn' : ''}</dt><dd className="font-medium text-[#0e7c6b]">{currency(data.system.netVnd)}</dd></div>
    </dl>}
    <button type="button" className={BUTTON_CLASS} disabled={loading} onClick={() => setReload(value => value + 1)}>{error ? 'Thử lại' : 'Cập nhật phí'}</button>
  </div>;
}

/** Chỉ đọc phí khi người dùng mở chi tiết; danh sách dài không phát một request cho mỗi dòng. */
export function OperatingFeeSummaryPanel({ requestId, userId }: { requestId: string; userId: string }) {
  const [open, setOpen] = useState(false);
  if (!userId) return null;
  return <details className="border-t border-slate-100" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="min-h-11 cursor-pointer rounded-lg py-3 text-sm font-medium text-[#0e7c6b] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200">Phí chuyển tiền</summary>
    {open && <FeeSummaryContent key={`${userId}:${requestId}`} requestId={requestId} userId={userId} />}
  </details>;
}
