import { BrowserProvider, type Eip1193Provider } from 'ethers';
import { buildSameOriginApiUrl, fetchApi } from '../utils/apiClient';
import { readAuthSession } from '../utils/authSession';
import { assertProjectDecisionTransactionPayload } from './projectDecisionPayload';

export type ProjectAction = 'FREEZE' | 'UNFREEZE' | 'CLEAR_EVIDENCE' | 'CLOSE_PROJECT' | 'SLASH_AUDITOR';
export interface ProjectDecision {
  activeChallengeId?: string | null;
  decisionId: string; projectId: string; action: ProjectAction; reason: string; evidenceCids: string[];
  reasonHash: string; subjectId: string; lockId: string | null; chainId: number; executorAddress: string; confirmedTransactionHash: string | null;
  penalty?: { fieldReportId: string; auditorUserId: string; staker: string; amount: string; reasonCode: string } | null;
}
export interface ProjectDecisionDetail {
  decision: ProjectDecision; requiredSignatures: number | null; signatures: Array<{ signer: string; seat: number }>;
  actionable: boolean; unavailableReason?: string; role: string;
}
export interface ProjectTransaction { to: string; data: string; chainId: number; value: '0' }
export const projectActionLabels: Record<ProjectAction, string> = { FREEZE: 'Đóng băng dự án', UNFREEZE: 'Gỡ đóng băng', CLEAR_EVIDENCE: 'Duyệt hậu kiểm và gỡ khóa chứng từ', CLOSE_PROJECT: 'Hủy dự án vĩnh viễn', SLASH_AUDITOR: 'Tịch thu cọc theo biên bản phạt' };

/** Gọi API quyết định bằng phiên hiện tại, không lưu token trong cache truy vấn. */
export async function projectControlApi<T>(path: string, body?: unknown): Promise<T> {
  const session = readAuthSession();
  if (!session.accessToken) throw new Error('Vui lòng đăng nhập quản trị.');
  const response = await fetchApi<T>(buildSameOriginApiUrl(`/api/disbursement/project-decisions${path}`), {
    method: body === undefined ? 'GET' : 'POST', headers: { Authorization: `Bearer ${session.accessToken}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  return response.data;
}

/** Kiểm calldata, deployment và mạng ví trước khi gửi quyết định đã đủ chữ ký. */
export async function sendProjectDecision(payload: ProjectTransaction, decision: ProjectDecision): Promise<string> {
  assertProjectDecisionTransactionPayload(payload, decision);
  const ethereum = (window as Window & { ethereum?: Eip1193Provider }).ethereum;
  if (!ethereum) throw new Error('Không tìm thấy MetaMask.');
  const provider = new BrowserProvider(ethereum);
  await provider.send('eth_requestAccounts', []);
  if ((await provider.getNetwork()).chainId !== BigInt(payload.chainId)) throw new Error(`Vui lòng chuyển ví sang chain ID ${payload.chainId}.`);
  const signer = await provider.getSigner();
  return (await signer.sendTransaction({ to: payload.to, data: payload.data, value: 0n })).hash;
}

/** Chuẩn hóa lỗi API hoặc ví để người vận hành có thể thử lại. */
export function projectControlError(error: unknown): string {
  return error instanceof Error ? error.message : 'Thao tác chưa hoàn tất. Vui lòng thử lại.';
}
