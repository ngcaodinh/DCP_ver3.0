import { BrowserProvider, Interface, getAddress, id, type Eip1193Provider } from 'ethers';
import { buildSameOriginApiUrl, fetchApi } from '../utils/apiClient';
import { readAuthSession } from '../utils/authSession';
import type { EmergencyTransaction } from './emergencyApi';

export interface DaoFunding {
  fundingId: string; amountVnd: number; createdAt: string; paymentUrl: string | null;
  bankConfirmedAt: string | null; transactionHash: string | null; fundingMemo: string;
  deployment: { chainId: number; vaultAddress: string };
}
const fundingAbi = new Interface(['function fundVault(uint256,bytes32)']);

/** API vận hành nguồn DAO, tách khỏi hồ sơ nhận cứu trợ của dự án. */
export async function daoFundingApi<T>(path: string, body?: unknown): Promise<T> {
  const session = readAuthSession();
  if (!session.accessToken) throw new Error('Vui lòng đăng nhập quản trị.');
  const response = await fetchApi<T>(buildSameOriginApiUrl(`/api/disbursement/emergency-funding${path}`), {
    method: body === undefined ? 'GET' : 'POST', headers: { Authorization: `Bearer ${session.accessToken}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  return response.data;
}

/** Kiểm memo tự tính, số tiền và deployment theo khoản tiền thực đang xem trước khi mở ví. */
export function assertDaoFundingTransaction(payload: EmergencyTransaction, record: DaoFunding): void {
  const memo = id(JSON.stringify(['DCP:DAO:FUNDING:V1', record.deployment.chainId, record.deployment.vaultAddress.toLowerCase(), record.fundingId]));
  if (!record.bankConfirmedAt || record.transactionHash || !Number.isSafeInteger(record.amountVnd) || record.amountVnd <= 0
    || record.fundingMemo !== memo || payload.chainId !== record.deployment.chainId || getAddress(payload.to) !== getAddress(record.deployment.vaultAddress)
    || payload.value !== '0' || payload.data.toLowerCase() !== fundingAbi.encodeFunctionData('fundVault', [record.amountVnd, memo]).toLowerCase()) {
    throw new Error('Giao dịch không khớp tiền nạp DAO đã xác nhận.');
  }
}

/** Người vận hành tự gửi giao dịch bằng ví; trả hash ngay để còn xác nhận lại nếu mất kết nối. */
export async function sendDaoFundingTransaction(payload: EmergencyTransaction, record: DaoFunding): Promise<string> {
  assertDaoFundingTransaction(payload, record);
  const ethereum = (window as Window & { ethereum?: Eip1193Provider }).ethereum;
  if (!ethereum) throw new Error('Không tìm thấy MetaMask.');
  const provider = new BrowserProvider(ethereum);
  await provider.send('eth_requestAccounts', []);
  if ((await provider.getNetwork()).chainId !== BigInt(payload.chainId)) throw new Error(`Vui lòng chuyển MetaMask sang chain ID ${payload.chainId}.`);
  const signer = await provider.getSigner();
  assertDaoFundingTransaction(payload, record);
  return (await signer.sendTransaction({ to: payload.to, data: payload.data, value: 0n })).hash;
}

/** Chỉ mở link checkout HTTPS của PayOS, không dùng URL tùy ý trả về từ dữ liệu cũ. */
export function daoCheckoutUrl(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'pay.payos.vn' && !url.username && !url.password ? url.toString() : null;
  } catch { return null; }
}
