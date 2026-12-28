import { BrowserProvider, getAddress, type Eip1193Provider } from 'ethers';
import { buildSameOriginApiUrl, fetchApi } from '../utils/apiClient';
import { readAuthSession } from '../utils/authSession';
import { assertEmergencyApprovalPayload, assertEmergencyCancellationPayload, assertEmergencyGdacsPayload, assertEmergencyRecoveryPayload, assertEmergencyTransactionPayload } from './emergencyPayload';
import type { EvidencePhoto } from '../components/governance/ChallengeEvidenceGallery';

export interface EmergencyTransaction { to: string; data: string; chainId: number; value: '0'; }
export interface EmergencySigningPayload {
  signingRequestId: string; signer: string;
  domain: { name: string; version: string; chainId: number; verifyingContract: string };
  types: Record<string, Array<{ name: string; type: string }>>;
  value: Record<string, string>;
}
export interface EmergencyListItem { emergencyRequestId: string; projectId: string; amount: number; category: string; status: string; timeCriticalAt: string; }
export const emergencyStatusLabels: Record<string, string> = { PENDING_APPROVAL: 'Chờ phê duyệt', APPROVED: 'Đã phê duyệt', PAID: 'Đã chi trả', POST_AUDIT_SUBMITTED: 'Đã nộp hậu kiểm', REJECTED: 'Đã từ chối', CANCELLED: 'Đã hủy' };
export interface EmergencyDetail extends EmergencyListItem {
  cancellation?: { reason: string; reasonHash: string; requestedAt: string; transactionHash: string | null; signedRoles: string[];
    recovery?: { committeeEpoch: string; committeeSigners: string[]; regulatorySigned: boolean; paused: boolean } | null } | null;
  deployment: { chainId: number; vaultAddress: string }; vendorRef: string;
  vendorId: string; timeCriticalBasis: string; vndmsPublicationUrl: string; vndmsEvidenceCid: string;
  isOwner: boolean; role: string; postAuditDeadline: string | null; postAuditEvidenceCids: string[];
  postAuditPhotos?: EvidencePhoto[]; postAuditNote?: string;
  postAuditEscalation?: { openedAt: string; lockId: string } | null;
  postAuditClearedAt?: string | null;
  gdacsEvidence: { eventType: string; eventId: string; source: string | null } | null;
  gdacsException?: { reason: string; disasterFromAt: string; outageObservedAt: string; evidenceHash: string; committeeEpoch: string; chairSigned: boolean; memberSigners: string[]; paused: boolean } | null;
  chain: null | { chainId: number; vaultAddress: string; requestId: string; confirmations: number;
    drawnMember: string; drawBlock: string; memberResponseDeadline: string; committeeEpoch: string; approved: boolean; executed: boolean; expired: boolean;
    payoutStatus: string; payoutStartedAt: string | null; evidenceLockId: string | null; signedRoles: string[]; rescheduleCount: number;
    creationTransactionHash: string; approvalTransactionHash: string | null; finalizedTransactionHash: string | null; finalizationSubmittedHash?: string | null };
}

/** Gọi API CERF bằng phiên hiện tại; dữ liệu máy chủ thuộc TanStack Query ở component sử dụng. */
export async function emergencyApi<T>(path: string, body?: unknown): Promise<T> {
  const session = readAuthSession();
  if (!session.accessToken) throw new Error('Vui lòng đăng nhập trước khi thao tác CERF.');
  const response = await fetchApi<T>(buildSameOriginApiUrl(`/api/disbursement/emergency${path}`), {
    method: body === undefined ? 'GET' : 'POST', headers: { Authorization: `Bearer ${session.accessToken}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  return response.data;
}

/** Kiểm mạng trước khi mở MetaMask; không yêu cầu hoặc lưu private key của người dùng. */
async function getEmergencyWallet(chainId: number) {
  const ethereum = (window as Window & { ethereum?: Eip1193Provider }).ethereum;
  if (!ethereum) throw new Error('Không tìm thấy MetaMask.');
  const provider = new BrowserProvider(ethereum);
  await provider.send('eth_requestAccounts', []);
  if ((await provider.getNetwork()).chainId !== BigInt(chainId)) throw new Error(`Vui lòng chuyển MetaMask sang chain ID ${chainId}.`);
  return provider.getSigner();
}

/** Ký đúng payload backend cấp và đúng ví quản trị đã liên kết. */
export async function signEmergencyApproval(payload: EmergencySigningPayload, detail: EmergencyDetail): Promise<{ signingRequestId: string; signature: string }> {
  assertEmergencyApprovalPayload(payload, detail);
  const signer = await getEmergencyWallet(payload.domain.chainId);
  if (getAddress(await signer.getAddress()) !== getAddress(payload.signer)) throw new Error('Ví đang chọn trong MetaMask không khớp ví được phép ký.');
  // Người dùng có thể chờ lâu ở bước kết nối ví; kiểm lại hạn ngay trước khi yêu cầu chữ ký.
  assertEmergencyApprovalPayload(payload, detail);
  const signature = await signer.signTypedData(payload.domain, payload.types, payload.value);
  return { signingRequestId: payload.signingRequestId, signature };
}

/** Kiểm riêng nội dung hủy trước và sau kết nối ví; không tái sử dụng payload phê duyệt chi. */
export async function signEmergencyCancellation(payload: EmergencySigningPayload, detail: EmergencyDetail): Promise<{ signingRequestId: string; signature: string }> {
  assertEmergencyCancellationPayload(payload, detail);
  const signer = await getEmergencyWallet(payload.domain.chainId);
  if (getAddress(await signer.getAddress()) !== getAddress(payload.signer)) throw new Error('Ví đang chọn không khớp ví được phép ký hủy.');
  assertEmergencyCancellationPayload(payload, detail);
  return { signingRequestId: payload.signingRequestId, signature: await signer.signTypedData(payload.domain, payload.types, payload.value) };
}

/** Kiểm schema recovery và cả hai nhiệm kỳ trước/sau kết nối ví để không ký nhầm payload hủy thường. */
export async function signEmergencyRecovery(payload: EmergencySigningPayload, detail: EmergencyDetail): Promise<{ signingRequestId: string; signature: string }> {
  assertEmergencyRecoveryPayload(payload, detail);
  const signer = await getEmergencyWallet(payload.domain.chainId);
  if (getAddress(await signer.getAddress()) !== getAddress(payload.signer)) throw new Error('Ví đang chọn không khớp ví được phép ký recovery.');
  assertEmergencyRecoveryPayload(payload, detail);
  return { signingRequestId: payload.signingRequestId, signature: await signer.signTypedData(payload.domain, payload.types, payload.value) };
}

/** Chỉ ký ngoại lệ GDACS đúng căn cứ đang xem; không dùng domain chi trả trên Vault. */
export async function signEmergencyGdacsException(payload: EmergencySigningPayload, detail: EmergencyDetail): Promise<{ signingRequestId: string; signature: string }> {
  assertEmergencyGdacsPayload(payload, detail);
  const signer = await getEmergencyWallet(payload.domain.chainId);
  if (getAddress(await signer.getAddress()) !== getAddress(payload.signer)) throw new Error('Ví đang chọn không khớp ví được phép ký ngoại lệ.');
  assertEmergencyGdacsPayload(payload, detail);
  return { signingRequestId: payload.signingRequestId, signature: await signer.signTypedData(payload.domain, payload.types, payload.value) };
}

/** Gửi giao dịch đã kiểm tra trong MetaMask và trả hash ngay để người dùng khôi phục khi mạng chậm. */
export async function sendEmergencyTransaction(payload: EmergencyTransaction, detail: EmergencyDetail, action: string): Promise<string> {
  assertEmergencyTransactionPayload(payload, detail, action);
  const signer = await getEmergencyWallet(payload.chainId);
  assertEmergencyTransactionPayload(payload, detail, action);
  const transaction = await signer.sendTransaction({ to: payload.to, data: payload.data, value: 0n });
  return transaction.hash;
}

/** Hiển thị lỗi API và lỗi ví theo một thông điệp dễ đọc. */
export function emergencyErrorMessage(error: unknown): string {
  return error && typeof error === 'object' && 'message' in error ? String(error.message) : 'Thao tác chưa hoàn tất. Vui lòng thử lại.';
}
