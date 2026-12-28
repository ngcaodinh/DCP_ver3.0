'use client';

import type { ReactElement } from 'react';
import { useQuery } from '@tanstack/react-query';
import { buildSameOriginApiUrl, fetchApi, getApiErrorMessage } from '@/app/utils/apiClient';

type EmergencyVaultEvent = {
  eventType: 'FUNDED' | 'REQUEST_CREATED' | 'MEMBER_DRAWN' | 'FINALIZED';
  blockNumber: number;
  transactionHash: string;
  requestId: string | null;
  projectId: string | null;
  amount: string | null;
  drawBlock: string | null;
  drawnMember: string | null;
  transactionId: string | null;
};

type EmergencyVaultSnapshot = {
  configured: boolean;
  chainId: string | null;
  snapshotBlock?: number | null;
  vaultAddress: string | null;
  vaultBalance: string | null;
  availableLiquidity: string | null;
  eventsTruncated: boolean;
  events: EmergencyVaultEvent[];
};

/** Định dạng số nguyên DCT/VND giữ nguyên độ chính xác thay vì ép sang Number. */
function formatTokenAmount(value: string | null): string {
  if (!value) return '—';
  try {
    return `${new Intl.NumberFormat('vi-VN').format(BigInt(value))} DCT`;
  } catch {
    return '—';
  }
}

/** Rút gọn mã giao dịch trên link; bản đầy đủ nằm trong phần đối chiếu của từng sự kiện. */
function abbreviateValue(value: string | null): string {
  if (!value || value.length <= 18) return value || '—';
  return `${value.slice(0, 10)}…${value.slice(-8)}`;
}

/** Chuyển loại event on-chain thành mô tả nghiệp vụ không công bố vendorRef hay dữ liệu ngân hàng. */
function getEventLabel(event: EmergencyVaultEvent): string {
  if (event.eventType === 'FUNDED') return 'DAO nạp thanh khoản';
  if (event.eventType === 'REQUEST_CREATED') return `Tạo hồ sơ ứng #${event.requestId || '—'}`;
  if (event.eventType === 'MEMBER_DRAWN') return `Bốc Ủy viên cho hồ sơ #${event.requestId || '—'}`;
  return `Đã chốt khoản ứng #${event.requestId || '—'}`;
}

/** Chỉ liên kết explorer của mạng đã biết và mã giao dịch hợp lệ, không đoán Amoy cho mạng khác. */
function getTransactionUrl(chainId: string | null, hash: string): string | null {
  if (!/^0x[\da-fA-F]{64}$/.test(hash)) return null;
  if (chainId === '80002') return `https://amoy.polygonscan.com/tx/${hash}`;
  if (chainId === '137') return `https://polygonscan.com/tx/${hash}`;
  return null;
}

const CONTROL_CLASS = 'min-h-11 rounded-xl px-3 py-2 text-sm font-medium text-[#0e7c6b] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200';

/** Hiển thị snapshot Vault chỉ-đọc và cho phép bên thứ ba kiểm tra kết quả bốc thăm bằng drawBlock. */
export function EmergencyVaultTransparencyPanel(): ReactElement {
  const query = useQuery({
    queryKey: ['public-emergency-vault'],
    queryFn: async ({ signal }) => (await fetchApi<EmergencyVaultSnapshot>(buildSameOriginApiUrl('/api/transparency/emergency-vault'), { signal })).data,
    staleTime: 30_000
  });
  const snapshot = query.data;

  return (
    <section className="mx-auto my-8 max-w-7xl px-4" aria-labelledby="emergency-vault-title">
      <div className="min-w-0 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm sm:p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 id="emergency-vault-title" className="text-xl font-bold text-slate-900">Kho ứng khẩn cấp on-chain</h2>
            <p className="mt-1 text-sm text-slate-600">Hạn mức ứng trên chuỗi, không phải số dư tài khoản ngân hàng.</p>
          </div>
          <button type="button" onClick={() => { void query.refetch(); }} disabled={query.isFetching} className={`${CONTROL_CLASS} border border-emerald-200 hover:bg-emerald-50 disabled:cursor-not-allowed disabled:opacity-50`}>
            {query.isFetching ? 'Đang tải…' : query.isError ? 'Thử lại' : 'Làm mới'}
          </button>
        </div>

        {query.isError ? (
          <div role="alert" className="mt-4 rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-700">{getApiErrorMessage(query.error, 'Không thể tải dữ liệu kho ứng khẩn cấp.')}{snapshot?.configured && <p className="mt-1">Đang hiển thị dữ liệu lần tải trước.</p>}</div>
        ) : null}

        {query.isPending && <div role="status" aria-label="Đang tải kho ứng khẩn cấp" className="mt-4 h-48 animate-pulse rounded-xl bg-slate-100" />}

        {snapshot && !snapshot.configured ? (
          <p className="mt-4 rounded-xl bg-slate-50 p-4 text-sm text-slate-600">Dữ liệu kho ứng khẩn cấp chưa khả dụng.</p>
        ) : null}

        {snapshot?.configured ? (
          <>
            <div className="mt-4 grid gap-3 sm:grid-cols-2">
              <div className="min-w-0 rounded-xl bg-slate-50 p-4">
                <p className="text-sm text-slate-500">Hạn mức kho trên chuỗi</p>
                <p className="mt-1 break-words font-mono text-lg font-bold text-slate-900">{formatTokenAmount(snapshot.vaultBalance)}</p>
              </div>
              <div className="min-w-0 rounded-xl bg-emerald-50 p-4">
                <p className="text-sm text-slate-500">Hạn mức còn khả dụng</p>
                <p className="mt-1 break-words font-mono text-lg font-bold text-[#0e7c6b]">{formatTokenAmount(snapshot.availableLiquidity)}</p>
              </div>
            </div>
            <details className="mt-3">
              <summary className={`${CONTROL_CLASS} cursor-pointer`}>Thông tin mạng · Chain ID {snapshot.chainId}</summary>
              <p className="break-all px-3 font-mono text-xs text-slate-600">Vault: {snapshot.vaultAddress}</p>
              {snapshot.snapshotBlock != null && <p className="px-3 text-xs text-slate-600">Dữ liệu tại block #{snapshot.snapshotBlock.toLocaleString('vi-VN')}</p>}
            </details>
            {snapshot.eventsTruncated ? (
              <p className="mt-3 rounded-xl bg-amber-50 p-3 text-sm text-amber-800">Đang hiển thị lịch sử gần đây. Sự kiện cũ hơn chưa được tải.</p>
            ) : null}

            <div role="region" aria-label="Lịch sử kho ứng khẩn cấp" tabIndex={0} className="mt-5 overflow-x-auto rounded-xl border border-slate-200 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200">
              <table className="min-w-full text-left text-sm">
                <caption className="sr-only">Các lần nạp, tạo hồ sơ, bốc Ủy viên và chốt khoản ứng</caption>
                <thead className="bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
                  <tr><th scope="col" className="px-4 py-3">Sự kiện</th><th scope="col" className="px-4 py-3">Dữ liệu kiểm chứng</th><th scope="col" className="px-4 py-3">Block / giao dịch</th></tr>
                </thead>
                <tbody>
                  {snapshot.events.length === 0 ? (
                    <tr><td colSpan={3} className="px-4 py-5 text-center text-slate-500">Chưa có sự kiện.</td></tr>
                  ) : snapshot.events.map((event, index) => {
                    const transactionUrl = getTransactionUrl(snapshot.chainId, event.transactionHash);
                    return <tr key={`${event.transactionHash}-${event.eventType}-${index}`} className="border-t border-slate-100 align-top">
                      <td className="px-4 py-3 font-semibold text-slate-800">{getEventLabel(event)}</td>
                      <td className="px-4 py-3 text-slate-600">
                        {event.amount ? <p>{formatTokenAmount(event.amount)}</p> : null}
                        {event.drawBlock ? <p>drawBlock: <span className="font-mono">{event.drawBlock}</span></p> : null}
                        {event.projectId ? <p>Dự án #{event.projectId}</p> : null}
                        <details><summary className={`${CONTROL_CLASS} cursor-pointer px-0`}>Xem đối chiếu</summary><dl className="mt-1 max-w-72 space-y-1 break-all text-xs">
                          {event.drawnMember && <><dt>Ví Ủy viên</dt><dd className="font-mono">{event.drawnMember}</dd></>}
                          <dt>Mã giao dịch</dt><dd className="font-mono">{event.transactionHash}</dd>
                          {event.transactionId && <><dt>Mã chi trên chuỗi</dt><dd className="font-mono">{event.transactionId}</dd></>}
                        </dl></details>
                      </td>
                      <td className="px-4 py-3 text-slate-600"><p>#{event.blockNumber.toLocaleString('vi-VN')}</p>{transactionUrl ? <a className={`${CONTROL_CLASS} inline-flex items-center px-0 font-mono underline`} href={transactionUrl} target="_blank" rel="noopener noreferrer">{abbreviateValue(event.transactionHash)}<span className="sr-only"> (mở explorer trong tab mới)</span></a> : <span className="font-mono text-xs">{abbreviateValue(event.transactionHash)}</span>}</td>
                    </tr>;
                  })}
                </tbody>
              </table>
            </div>
          </>
        ) : null}
      </div>
    </section>
  );
}
