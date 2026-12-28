import { buildSameOriginApiUrl, fetchApi } from '../utils/apiClient';
import { readAuthSession } from '../utils/authSession';

export interface OperatingFunding {
  fundingId: string; ownerKind: 'ORGANIZATION' | 'SYSTEM'; amountVnd: number;
  createdAt: string; paymentUrl: string | null; bankConfirmedAt: string | null;
}

/** API tiền nạp kinh phí; chủ tiền được backend xác định từ phiên đăng nhập. */
export async function operatingFundingApi<T>(path: string, body?: unknown): Promise<T> {
  const session = readAuthSession();
  if (!session.accessToken) throw new Error('Vui lòng đăng nhập.');
  const response = await fetchApi<T>(buildSameOriginApiUrl(`/api/disbursement/operating-funding${path}`), {
    method: body === undefined ? 'GET' : 'POST', headers: { Authorization: `Bearer ${session.accessToken}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  return response.data;
}

/** Chỉ cho mở đúng checkout PayOS qua HTTPS, kể cả dữ liệu cũ trong cache. */
export function operatingCheckoutUrl(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.origin === 'https://pay.payos.vn' && !url.username && !url.password ? url.toString() : null;
  } catch { return null; }
}
