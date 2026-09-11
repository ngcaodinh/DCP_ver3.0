'use client';

import { useCallback, useEffect, useState, type ReactElement } from 'react';
import { readAuthSession } from '@/app/utils/authSession';
import { buildSameOriginApiUrl } from '@/app/utils/apiClient';

type SignerRole = 'FUND_ISSUER' | 'IMPLEMENTING_ORG';
type QueueCertificate = { certificateId: string; donorName: string | null; projectName: string | null; amountRaw: string | null; issuedAt: string | null; attemptCount: number; lastErrorCode: string | null };
type Batch = { batchId: string; status: 'WAITING_CONFIRM' | 'APPLYING' | 'COMPLETED' | 'PARTIAL' | 'FAILED'; requestedCount: number; signedCount?: number; failedCount?: number; confirmDeadlineAt?: string; lastErrorCode?: string | null };
type SigningConfig = { enabled: boolean; mode: 'DEMO' | 'PRODUCTION'; padesLevel: string | null; batchMax?: number; activeBatchId?: string | null; signer: { subject: string; validUntil: string | null } | null };

/** Trả hướng dẫn đúng provider hiện hành, không yêu cầu SmartCA khi batch chạy local DEMO. */
function statusCopy(batch: Batch, mode: SigningConfig['mode'] | null): string {
  if (batch.status === 'WAITING_CONFIRM') return mode === 'DEMO' ? 'Lô DEMO đang chờ worker ký cục bộ.' : 'Lô đang chờ xác nhận trên ứng dụng SmartCA.';
  if (batch.status === 'APPLYING') return `Đang ghi chữ ký vào PDF (${batch.signedCount ?? 0}/${batch.requestedCount}).`;
  if (batch.status === 'COMPLETED') return 'Đã ký xong toàn bộ chứng từ.';
  if (batch.status === 'PARTIAL') return `Đã ký ${batch.signedCount ?? 0}/${batch.requestedCount}; phần còn lại đã trở về hàng đợi.`;
  return `Lô ký thất bại${batch.lastErrorCode ? ` (${batch.lastErrorCode})` : ''}. Các chứng từ chưa ký đã trở về hàng đợi.`;
}

/** Cổng signer hiển thị cấu hình, queue, trạng thái batch và audit theo subject đã được BE xác thực. */
export function CertificateSigningPortal({ role }: { role: SignerRole }): ReactElement {
  const [items, setItems] = useState<QueueCertificate[]>([]);
  const [batch, setBatch] = useState<Batch | null>(null);
  const [config, setConfig] = useState<SigningConfig | null>(null);
  const [audit, setAudit] = useState<Batch[]>([]);
  const [message, setMessage] = useState('');
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);

  const request = useCallback(async <T,>(path: string, init?: RequestInit): Promise<T> => {
    const accessToken = readAuthSession().accessToken;
    if (!accessToken) throw new Error('Vui lòng đăng nhập lại để sử dụng cổng ký.');
    const response = await fetch(buildSameOriginApiUrl(path), { ...init, headers: { Authorization: `Bearer ${accessToken}`, ...(init?.body ? { 'Content-Type': 'application/json' } : {}) }, cache: 'no-store' });
    const payload = await response.json() as { success: boolean; data?: T; message?: string; errorCode?: string };
    if (!response.ok || !payload.success || !payload.data) throw new Error(payload.errorCode ?? payload.message ?? 'Không thể kết nối dịch vụ ký.');
    return payload.data;
  }, []);

  /** Tải đồng thời dữ liệu độc lập để UI phản ánh queue mới nhất sau mỗi batch terminal. */
  const loadPortal = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const [nextConfig, queue, auditData] = await Promise.all([
        request<SigningConfig>(`/api/certificates/signing/config?role=${role}`),
        request<{ certificates: QueueCertificate[] }>(`/api/certificates/signing/queue?role=${role}`),
        request<{ batches: Batch[] }>(`/api/certificates/signing/audit?role=${role}`)
      ]);
      setConfig(nextConfig);
      setItems(queue.certificates);
      setAudit(auditData.batches);
      if (nextConfig.activeBatchId) setBatch(await request<Batch>(`/api/certificates/signing/batches/${encodeURIComponent(nextConfig.activeBatchId)}`));
      setMessage('');
    } catch (error) { setMessage(error instanceof Error ? error.message : 'Không thể tải cổng ký.'); }
    finally { setLoading(false); }
  }, [request, role]);

  useEffect(() => { void loadPortal(); }, [loadPortal]);
  useEffect(() => {
    if (!batch || !['WAITING_CONFIRM', 'APPLYING'].includes(batch.status)) return;
    const timer = window.setInterval(async () => {
      try { setBatch(await request<Batch>(`/api/certificates/signing/batches/${encodeURIComponent(batch.batchId)}`)); }
      catch (error) { setMessage(error instanceof Error ? error.message : 'Không thể cập nhật trạng thái lô ký.'); }
    }, 3_000);
    return () => window.clearInterval(timer);
  }, [batch, request]);
  useEffect(() => {
    if (batch && ['COMPLETED', 'PARTIAL', 'FAILED'].includes(batch.status)) void loadPortal();
  }, [batch, loadPortal]);

  /** Tạo batch mặc định từ queue hiện có, sau đó để polling và invalidation tải lại dữ liệu server. */
  const createBatch = async (): Promise<void> => {
    setSubmitting(true);
    try {
      const nextBatch = await request<Batch>('/api/certificates/signing/batches', { method: 'POST', body: JSON.stringify({ role }) });
      setBatch(nextBatch);
      setMessage('');
    } catch (error) { setMessage(error instanceof Error ? error.message : 'Không thể tạo lô ký.'); }
    finally { setSubmitting(false); }
  };

  const organizationNotice = role === 'IMPLEMENTING_ORG'
    ? 'Bạn ký với tư cách đơn vị thực hiện dự án. Chứng từ do DAO phát hành và phải được DAO ký trước.'
    : 'Bạn ký với tư cách đơn vị phát hành chứng từ, xác nhận DAO đã nhận khoản đóng góp.';
  const isActiveBatch = Boolean(batch && ['WAITING_CONFIRM', 'APPLYING'].includes(batch.status));
  return <main className="min-h-screen bg-slate-50 px-4 py-10 text-slate-900"><section className="mx-auto max-w-5xl rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
    {config?.mode === 'DEMO' && config.enabled && <p role="alert" className="rounded-lg border-2 border-red-500 bg-red-50 px-4 py-3 text-sm font-semibold text-red-900">DEMO — chữ ký chỉ dùng để kiểm thử, không phải chứng từ thuế hoặc chứng từ production.</p>}
    <p className="mt-3 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">{organizationNotice}</p>
    {config && <div className="mt-4 rounded-lg border border-slate-200 bg-slate-50 p-4 text-sm"><strong>Cấu hình ký:</strong> {config.enabled ? `${config.mode} · ${config.padesLevel ?? 'chưa xác minh'} · tối đa ${config.batchMax ?? 0} chứng từ/lô` : 'Tính năng ký số đang tắt.'}{config.signer && <p className="mt-1">Chứng thư: {config.signer.subject} · hiệu lực đến {config.signer.validUntil ? new Intl.DateTimeFormat('vi-VN').format(new Date(config.signer.validUntil)) : 'không xác định'}</p>}</div>}
    <div className="mt-6 flex flex-wrap items-center justify-between gap-3"><div><h1 className="text-2xl font-bold">Hàng đợi chứng từ chờ ký</h1><p className="mt-1 text-sm text-slate-600">{loading ? 'Đang tải…' : `Đang hiển thị ${items.length} chứng từ đủ điều kiện`}</p></div>
      <button type="button" disabled={loading || submitting || !config?.enabled || items.length === 0 || isActiveBatch} onClick={() => void createBatch()} className="rounded-lg bg-teal-700 px-4 py-2.5 text-sm font-semibold text-white disabled:cursor-not-allowed disabled:bg-slate-300">{submitting ? 'Đang tạo lô…' : 'Ký hàng loạt'}</button></div>
    {message && <p role="alert" className="mt-4 rounded-lg bg-red-50 p-3 text-sm text-red-700">{message}</p>}
    {batch && <div className="mt-4 rounded-lg border border-teal-200 bg-teal-50 p-4 text-sm text-teal-950"><strong>{batch.status}</strong><p className="mt-1">{statusCopy(batch, config?.mode ?? null)}</p></div>}
    <div className="mt-6 overflow-x-auto"><table className="min-w-full text-left text-sm"><thead className="border-b text-slate-500"><tr><th className="px-3 py-2">Mã chứng từ</th><th className="px-3 py-2">Dự án</th><th className="px-3 py-2">Người đóng góp</th><th className="px-3 py-2">Số lần thử</th></tr></thead><tbody>{items.map(item => <tr key={item.certificateId} className="border-b"><td className="px-3 py-3 font-mono text-xs">{item.certificateId}</td><td className="px-3 py-3">{item.projectName ?? '—'}</td><td className="px-3 py-3">{item.donorName ?? 'Ẩn danh'}</td><td className="px-3 py-3">{item.attemptCount}</td></tr>)}{!loading && items.length === 0 && <tr><td colSpan={4} className="px-3 py-8 text-center text-slate-500">Không có chứng từ đủ điều kiện ký.</td></tr>}</tbody></table></div>
    <section className="mt-6 border-t pt-5"><h2 className="text-base font-bold">Nhật ký ký gần đây</h2><ul className="mt-2 space-y-1 text-sm text-slate-600">{audit.slice(0, 5).map(entry => <li key={entry.batchId} className="font-mono">{entry.batchId} · {entry.status} · {entry.signedCount ?? 0}/{entry.requestedCount}</li>)}{audit.length === 0 && <li>Chưa có batch nào.</li>}</ul></section>
  </section></main>;
}
