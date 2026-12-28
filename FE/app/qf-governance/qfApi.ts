import { buildSameOriginApiUrl, fetchApi } from '../utils/apiClient';
import { readAuthSession } from '../utils/authSession';

export interface QfRound { roundId: string; name: string; startAt: string; endAt: string; matchingPoolAmount: number; status: 'DRAFT' | 'OPEN' | 'CLOSED' | 'SETTLED' }
export interface QfAdvance { advanceId: string; projectId: string; amount: number; settlementStatus: string; settledAmount: number; disbursedAt: string }

/** Không tiếp tục hiển thị cache quản trị khi phiên mất quyền hoặc tài nguyên đã bị gỡ. */
export function isQfDataUnavailable(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'statusCode' in error && [401, 403, 404].includes(Number(error.statusCode)));
}

/** Gọi API quản trị QF bằng phiên hiện tại; mọi quyền được backend kiểm tra lại. */
export async function qfApi<T>(path: string, method: 'GET' | 'POST' | 'PATCH' = 'GET', body?: unknown): Promise<T> {
  const session = readAuthSession();
  if (!session.accessToken) throw new Error('Vui lòng đăng nhập để quản trị QF.');
  return (await fetchApi<T>(buildSameOriginApiUrl(`/api/rankings${path}`), {
    method, headers: { Authorization: `Bearer ${session.accessToken}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) })
  })).data;
}

/** Chuẩn hóa lỗi vận hành thành thông điệp có thể đọc trực tiếp trong biểu mẫu. */
export function qfError(error: unknown): string {
  return error && typeof error === 'object' && 'message' in error ? String(error.message) : 'Thao tác chưa hoàn tất. Vui lòng kiểm tra sổ trước khi thử lại.';
}
