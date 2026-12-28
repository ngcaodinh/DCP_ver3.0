import { BrowserProvider, getAddress, id, isAddress, type Eip1193Provider } from 'ethers';
import { buildSameOriginApiUrl, fetchApi } from '../utils/apiClient';
import { readAuthSession } from '../utils/authSession';
import type { EmergencySigningPayload } from './emergencyApi';

export interface TreasuryCorrection {
  correctionId: string; fundingId: string; sourceKey: string; chainId: number; vaultAddress: string;
  treasuryAccountHash: string; beforeRevision: number; beforeHash: string; beforeAmountVnd: string | null;
  amountVnd: string; evidenceHash: string; reason: string; contentHash: string; createdAt: string;
  status: 'PENDING' | 'APPLIED' | 'SUPERSEDED'; committeeEpoch: string; paused: boolean;
  committeeSigners: string[]; regulatorySigned: boolean;
}
export type TreasuryCorrectionListItem = Pick<TreasuryCorrection, 'correctionId' | 'fundingId' | 'amountVnd' | 'createdAt'>;
const FIELDS = [['correctionId', 'bytes32'], ['contentHash', 'bytes32'], ['committeeEpoch', 'uint64'], ['nonce', 'uint256'], ['deadline', 'uint256']];

/** API riêng của đối soát; session hiện tại được đọc lại cho từng request. */
export async function treasuryCorrectionApi<T>(path: string, body?: unknown): Promise<T> {
  const session = readAuthSession();
  if (!session.accessToken) throw new Error('Vui lòng đăng nhập quản trị.');
  const response = await fetchApi<T>(buildSameOriginApiUrl(`/api/disbursement/treasury-corrections${path}`), {
    method: body === undefined ? 'GET' : 'POST', headers: { Authorization: `Bearer ${session.accessToken}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  return response.data;
}

/** Tính lại cam kết từ đúng bản trước/sau người dùng đang xem trước khi mở ví. */
export function assertTreasuryCorrectionPayload(payload: EmergencySigningPayload, record: TreasuryCorrection): void {
  const contentHash = id(JSON.stringify(['DCP:TREASURY:CORRECTION:V1', record.correctionId, record.fundingId, record.sourceKey,
    record.chainId, record.vaultAddress.toLowerCase(), record.treasuryAccountHash, record.beforeRevision, record.beforeHash,
    record.beforeAmountVnd, record.amountVnd, record.evidenceHash, record.reason]));
  const fields = payload.types.TreasuryCorrection;
  const now = Math.floor(Date.now() / 1000); const deadline = Number(payload.value.deadline);
  if (record.status !== 'PENDING' || record.paused || record.contentHash !== contentHash
    || payload.domain.name !== 'DcpTreasuryCorrection' || payload.domain.version !== '1'
    || payload.domain.chainId !== record.chainId || getAddress(payload.domain.verifyingContract) !== getAddress(record.vaultAddress)
    || !isAddress(payload.signer) || Object.keys(payload.types).length !== 1 || fields?.length !== FIELDS.length
    || FIELDS.some(([name, type], index) => fields[index].name !== name || fields[index].type !== type)
    || Object.keys(payload.value).length !== FIELDS.length || payload.value.correctionId !== id(record.correctionId)
    || payload.value.contentHash !== contentHash || payload.value.committeeEpoch !== record.committeeEpoch
    || !Number.isSafeInteger(deadline) || deadline <= now || deadline > now + 3600
    || !/^(0|[1-9]\d{0,77})$/.test(payload.value.nonce) || BigInt(payload.value.nonce) >= 2n ** 256n) throw new Error('Nội dung ký không khớp hồ sơ sửa đang xem hoặc đã hết hạn.');
}

/** Kiểm ví và mạng trước/sau lúc kết nối, chỉ ký dữ liệu đối soát chứ không gửi giao dịch chi tiền. */
export async function signTreasuryCorrection(payload: EmergencySigningPayload, record: TreasuryCorrection): Promise<string> {
  assertTreasuryCorrectionPayload(payload, record);
  const ethereum = (window as Window & { ethereum?: Eip1193Provider }).ethereum;
  if (!ethereum) throw new Error('Không tìm thấy MetaMask.');
  const provider = new BrowserProvider(ethereum);
  await provider.send('eth_requestAccounts', []);
  if ((await provider.getNetwork()).chainId !== BigInt(record.chainId)) throw new Error(`Vui lòng chuyển ví sang chain ID ${record.chainId}.`);
  const signer = await provider.getSigner();
  if (getAddress(await signer.getAddress()) !== getAddress(payload.signer)) throw new Error('Ví đang chọn khác ví quản trị đã liên kết.');
  assertTreasuryCorrectionPayload(payload, record);
  return signer.signTypedData(payload.domain, payload.types, payload.value);
}
