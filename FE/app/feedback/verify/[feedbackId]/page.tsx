'use client';

import type { ReactElement } from 'react';
import { useCallback, useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { buildSameOriginApiUrl, fetchApi, getApiErrorMessage } from '@/app/utils/apiClient';

type VerificationStatus = 'pendingVerification' | 'verified' | 'expired';
type VerificationData = { feedbackId: string; status: VerificationStatus; expiresAt: string | null };

/** Hiển thị trang OTP công khai, chỉ sử dụng feedback ID trong link và không ghi số điện thoại vào trình duyệt. */
export default function FeedbackBatchVerificationPage(): ReactElement {
  const params = useParams<{ feedbackId?: string | string[] }>();
  const feedbackId = Array.isArray(params.feedbackId) ? params.feedbackId[0] || '' : params.feedbackId || '';
  const [status, setStatus] = useState<VerificationStatus | null>(null);
  const [code, setCode] = useState('');
  const [notice, setNotice] = useState('');
  const [isLoading, setIsLoading] = useState(true);
  const [isSubmitting, setIsSubmitting] = useState(false);

  /** Đồng bộ trạng thái OTP trước khi render form để mã đã dùng/hết hạn không tiếp tục được gửi. */
  const loadStatus = useCallback(async (): Promise<void> => {
    if (!feedbackId) return;
    setIsLoading(true);
    try {
      const response = await fetchApi<VerificationData>(buildSameOriginApiUrl('/api/feedback/verification/' + encodeURIComponent(feedbackId)));
      setStatus(response.data.status);
    } catch (error) {
      setNotice(getApiErrorMessage(error, 'Không thể tải trạng thái xác thực phản hồi.'));
    } finally {
      setIsLoading(false);
    }
  }, [feedbackId]);

  useEffect(() => { void loadStatus(); }, [loadStatus]);

  /** Gửi mã sáu số; backend mới quyết định giới hạn thử, hạn và thời điểm feedback được công bố. */
  const submit = async (): Promise<void> => {
    if (!/^\d{6}$/.test(code)) {
      setNotice('Vui lòng nhập đúng mã OTP gồm 6 chữ số.');
      return;
    }
    setIsSubmitting(true);
    try {
      await fetchApi(buildSameOriginApiUrl('/api/feedback/verification/' + encodeURIComponent(feedbackId)), {
        method: 'POST', body: JSON.stringify({ code })
      });
      setStatus('verified');
      setNotice('Phản hồi đã được xác thực và sẽ được hiển thị công khai theo chính sách kiểm duyệt.');
    } catch (error) {
      setNotice(getApiErrorMessage(error, 'Không thể xác thực mã OTP.'));
      await loadStatus();
    } finally {
      setIsSubmitting(false);
    }
  };

  const title = status === 'verified' ? 'Phản hồi đã xác thực' : status === 'expired' ? 'Mã xác thực đã hết hạn' : 'Xác thực phản hồi';
  return <main className="grid min-h-screen place-items-center bg-slate-50 px-4 py-10">
    <section className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-sm sm:p-8">
      <p className="text-sm font-bold uppercase tracking-[0.14em] text-emerald-700">DCP · Xác thực SMS</p>
      <h1 className="mt-2 text-2xl font-bold text-slate-950">{title}</h1>
      {isLoading ? <p className="mt-4 text-sm text-slate-600">Đang kiểm tra trạng thái mã…</p> : null}
      {!isLoading && status === 'pendingVerification' ? <>
        <p className="mt-3 text-sm leading-6 text-slate-600">Nhập mã 6 chữ số nhận được qua SMS. Phản hồi do tổ chức báo cáo chỉ được công bố sau khi bạn xác nhận.</p>
        <label className="mt-5 block text-sm font-semibold text-slate-800">Mã OTP
          <input aria-label="Mã OTP" value={code} onChange={event => setCode(event.target.value.replace(/\D/g, '').slice(0, 6))} inputMode="numeric" autoComplete="one-time-code" className="mt-2 min-h-11 w-full rounded-xl border border-slate-300 px-3 text-lg tracking-[0.35em] outline-none focus:border-emerald-700 focus:ring-2 focus:ring-emerald-100" />
        </label>
        <button type="button" onClick={() => void submit()} disabled={isSubmitting} className="mt-4 min-h-11 w-full rounded-xl bg-emerald-700 px-4 py-2 text-sm font-bold text-white transition-colors hover:bg-emerald-800 disabled:opacity-60">{isSubmitting ? 'Đang xác thực…' : 'Xác nhận phản hồi'}</button>
      </> : null}
      {!isLoading && status === 'verified' ? <p className="mt-4 rounded-xl bg-emerald-50 p-3 text-sm leading-6 text-emerald-950">Phản hồi này đã được xác thực thành công.</p> : null}
      {!isLoading && status === 'expired' ? <p className="mt-4 rounded-xl bg-amber-50 p-3 text-sm leading-6 text-amber-950">Mã đã hết hạn hoặc vượt số lần thử. Hãy liên hệ tổ chức đã gửi phản hồi để được hỗ trợ.</p> : null}
      {notice ? <p role="status" className="mt-4 rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm leading-6 text-amber-950">{notice}</p> : null}
    </section>
  </main>;
}
