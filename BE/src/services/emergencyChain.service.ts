import { Contract, Interface, JsonRpcProvider, ZeroAddress, getAddress, id, isAddress, type TransactionReceipt } from 'ethers';
import { getBlockchainRpcUrl } from '../config/blockchainRpc';
import { ApplicationError } from '../utils/applicationError';

export const EMERGENCY_VAULT_ABI = [
  'function fundVault(uint256,bytes32)',
  'function processedFundingMemo(bytes32) view returns (bool)',
  'event VaultFunded(address indexed funder,uint256 amount,bytes32 indexed memo,uint256 newBalance)',
  'function committeeGovernance() view returns (address)',
  'function disbursementExecutor() view returns (address)',
  'function paused() view returns (bool)',
  'function hasRole(bytes32,address) view returns (bool)',
  'function availableVaultLiquidity() view returns (uint256)',
  'function getRequest(uint256) view returns ((uint256 projectId,uint256 amount,bytes32 vendorRef,bytes32 memberRosterHash,bytes32 approvalSignersHash,address drawnMember,uint64 committeeEpoch,uint8 rescheduleCount,bool executed,bool expired,bool exists,bool approved,uint64 drawBlock,uint64 memberResponseDeadline))',
  'function createEmergencyRequest(uint256,uint256,bytes32) returns (uint256)',
  'function drawMember(uint256)',
  'function rescheduleDraw(uint256)',
  'function expireEmergencyRequest(uint256)',
  'function approveEmergency(uint256,(address signer,uint256 nonce,uint256 deadline,bytes signature),(address signer,uint256 nonce,uint256 deadline,bytes signature),(address signer,uint256 nonce,uint256 deadline,bytes signature))',
  'function finalizeEmergencyRequest(uint256,uint256)',
  'function cancelApprovedEmergency(uint256,bytes32,(address signer,uint256 nonce,uint256 deadline,bytes signature),(address signer,uint256 nonce,uint256 deadline,bytes signature),(address signer,uint256 nonce,uint256 deadline,bytes signature))',
  'event EmergencyCancelled(uint256 indexed requestId,uint256 indexed projectId,bytes32 indexed vendorRef,bytes32 reasonHash)',
  'function recoverApprovedEmergency(uint256,bytes32,(address signer,uint256 nonce,uint256 deadline,bytes signature)[],(address signer,uint256 nonce,uint256 deadline,bytes signature))',
  'event EmergencyRecovered(uint256 indexed requestId,uint256 indexed projectId,bytes32 indexed vendorRef,bytes32 reasonHash,uint64 committeeEpoch,address regulatoryApprover)',
  'event MemberDrawn(uint256 indexed requestId,uint256 indexed drawBlock,bytes32 seed,uint256 memberIndex,address indexed drawnMember)',
  'event DrawRescheduled(uint256 indexed requestId,uint256 previousDrawBlock,uint256 newDrawBlock,uint64 committeeEpoch,bytes32 memberRosterHash,uint8 rescheduleCount)',
  'event EmergencyRequestExpired(uint256 indexed requestId,uint256 indexed projectId,bytes32 indexed vendorRef)',
  'event EmergencyRequestCreated(uint256 indexed requestId,uint256 indexed projectId,uint256 amount,bytes32 indexed vendorRef,uint256 drawBlock,uint64 committeeEpoch,bytes32 memberRosterHash)',
  'event EmergencyApproved(uint256 indexed requestId,uint256 indexed projectId,uint256 amount,bytes32 indexed vendorRef,address chairSigner,address drawnMemberSigner,address regulatorySigner)',
  'event EmergencyFinalized(uint256 indexed requestId,uint256 indexed projectId,uint256 amount,bytes32 indexed vendorRef,uint256 transactionId)'
] as const;
export const EMERGENCY_EXECUTOR_ABI = [
  'function emergencyVault() view returns (address)',
  'function committeeGovernance() view returns (address)',
  'event EvidenceLockOpened(uint256 indexed projectId,uint256 indexed lockId,uint256 amount)',
  'function availableBudget(uint256) view returns (uint256)',
  'function isProjectFrozen(uint256) view returns (bool)',
  'function paused() view returns (bool)',
  'function evidenceLockCount(uint256) view returns (uint256)',
  'function getEvidenceLock(uint256,uint256) view returns ((uint256 amount,uint64 deadline,bool cleared))'
] as const;
const GOVERNANCE_ABI = ['function getSeats() view returns (address[5],uint8[5])', 'function committeeEpoch() view returns (uint64)', 'function paused() view returns (bool)'];

export interface EmergencyChainContext {
  provider: JsonRpcProvider;
  vault: Contract;
  executor: Contract;
  governance: Contract;
  chainId: number;
  vaultAddress: string;
  confirmations: number;
}
export interface EmergencyChainRequest {
  projectId: bigint; amount: bigint; vendorRef: string; drawnMember: string;
  committeeEpoch: bigint; drawBlock: bigint; memberResponseDeadline: bigint;
  rescheduleCount: bigint; exists: boolean; approved: boolean; executed: boolean; expired: boolean;
}
export interface EmergencyTransactionPayload { to: string; data: string; chainId: number; value: '0'; }
let cachedProvider: { rpcUrl: string; provider: JsonRpcProvider } | undefined;

/** Mở kết nối chỉ đọc và kiểm chain cùng hai địa chỉ đã nối dây trước mọi hành động CERF. */
export async function getEmergencyChainContext(): Promise<EmergencyChainContext> {
  const rpcUrl = getBlockchainRpcUrl();
  const address = process.env.EMERGENCY_RESERVE_VAULT_ADDRESS?.trim() || '';
  const chainId = Number(process.env.BLOCKCHAIN_CHAIN_ID);
  const confirmations = Number(process.env.EMERGENCY_CONFIRMATIONS || 12);
  if (!rpcUrl || !isAddress(address) || address === ZeroAddress || !Number.isSafeInteger(chainId) || chainId <= 0 || !Number.isSafeInteger(confirmations) || confirmations < 1 || confirmations > 1000) {
    throw new ApplicationError('Thiếu cấu hình chain/Vault CERF hợp lệ.', 503, 'BLOCKCHAIN_UNAVAILABLE');
  }
  if (!cachedProvider || cachedProvider.rpcUrl !== rpcUrl) {
    cachedProvider?.provider.destroy();
    cachedProvider = { rpcUrl, provider: new JsonRpcProvider(rpcUrl) };
  }
  const provider = cachedProvider.provider;
  if ((await provider.getNetwork()).chainId !== BigInt(chainId)) throw new ApplicationError('RPC CERF đang ở sai mạng.', 503, 'BLOCKCHAIN_UNAVAILABLE');
  const vaultAddress = getAddress(address);
  const vault = new Contract(vaultAddress, EMERGENCY_VAULT_ABI, provider);
  const [executorAddress, governanceAddress] = await Promise.all([vault.disbursementExecutor() as Promise<string>, vault.committeeGovernance() as Promise<string>]);
  const configuredExecutor = process.env.DISBURSEMENT_EXECUTOR_ADDRESS?.trim() || '';
  const configuredGovernance = process.env.COMMITTEE_GOVERNANCE_ADDRESS?.trim() || '';
  if (!isAddress(configuredExecutor) || !isAddress(configuredGovernance)
    || configuredExecutor === ZeroAddress || configuredGovernance === ZeroAddress
    || getAddress(executorAddress) !== getAddress(configuredExecutor) || getAddress(governanceAddress) !== getAddress(configuredGovernance)) {
    throw new ApplicationError('Vault không nối đúng Executor và Governance đã cấu hình.', 503, 'CHAIN_BINDING_MISMATCH');
  }
  const executor = new Contract(executorAddress, EMERGENCY_EXECUTOR_ABI, provider);
  const [boundVault, boundGovernance] = await Promise.all([executor.emergencyVault(), executor.committeeGovernance()]);
  if (getAddress(boundVault) !== vaultAddress || getAddress(boundGovernance) !== getAddress(configuredGovernance)) {
    throw new ApplicationError('Liên kết ngược Executor không khớp Vault/Governance.', 503, 'CHAIN_BINDING_MISMATCH');
  }
  return { provider, vault, chainId, vaultAddress, confirmations,
    executor,
    governance: new Contract(governanceAddress, GOVERNANCE_ABI, provider) };
}

/** Đọc hồ sơ tại block đã xác nhận để không chuyển tiền dựa trên giao dịch vừa xuất hiện có thể bị reorg. */
export async function readEmergencyChainRequest(context: EmergencyChainContext, requestId: string): Promise<EmergencyChainRequest> {
  const blockTag = Math.max(0, await context.provider.getBlockNumber() - context.confirmations + 1);
  return context.vault.getRequest(requestId, { blockTag }) as Promise<EmergencyChainRequest>;
}

/** Dựng calldata để ví người vận hành gửi giao dịch; backend không giữ khóa của ba người phê duyệt. */
export function encodeEmergencyTransaction(context: EmergencyChainContext, method: string, args: readonly unknown[]): EmergencyTransactionPayload {
  return { to: context.vaultAddress, chainId: context.chainId, value: '0', data: new Interface(EMERGENCY_VAULT_ABI).encodeFunctionData(method, args) };
}

/** Bắt buộc cả Vault, Executor và Governance đang mở trước bước tạo nghĩa vụ tiền thật. */
export async function ensureEmergencyChainUnpaused(context: EmergencyChainContext): Promise<void> {
  const paused = await Promise.all([context.vault.paused(), context.executor.paused(), context.governance.paused()]);
  if (paused.some(Boolean)) throw new ApplicationError('Giải ngân đang tạm dừng trên blockchain.', 409, 'CHAIN_PAUSED');
}

/** Kiểm số dư hiện tại từ chain; không tin số tiền đã gây quỹ trong database để mở CERF. */
export async function ensureEmergencyBudget(projectId: string, amount: number): Promise<void> {
  if (!/^[1-9]\d*$/.test(projectId)) throw new ApplicationError('Dự án chưa có mã on-chain hợp lệ.', 409, 'PROJECT_NOT_ON_CHAIN');
  const context = await getEmergencyChainContext();
  await ensureEmergencyChainUnpaused(context);
  const [budget, liquidity, frozen] = await Promise.all([
    context.executor.availableBudget(projectId) as Promise<bigint>, context.vault.availableVaultLiquidity() as Promise<bigint>, context.executor.isProjectFrozen(projectId) as Promise<boolean>
  ]);
  if (budget === 0n) throw new ApplicationError('Dự án chưa có số dư để hoàn ứng.', 409, 'INSUFFICIENT_PROJECT_BUDGET');
  if (frozen || BigInt(amount) >= budget || BigInt(amount) > liquidity) throw new ApplicationError('Dự án đang bị khóa hoặc khoản ứng vượt hạn mức khả dụng.', 409, 'INSUFFICIENT_PROJECT_BUDGET');
}

/** Chỉ nhận receipt thành công từ đúng Vault, đủ xác nhận; client không được tự khai trạng thái giao dịch. */
export async function getEmergencyReceipt(context: EmergencyChainContext, transactionHash: string): Promise<TransactionReceipt> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(transactionHash)) throw new ApplicationError('Transaction hash không hợp lệ.', 400, 'VALIDATION_ERROR');
  const receipt = await context.provider.getTransactionReceipt(transactionHash);
  if (!receipt || receipt.status !== 1 || receipt.to?.toLowerCase() !== context.vaultAddress.toLowerCase() || await receipt.confirmations() < context.confirmations) {
    throw new ApplicationError('Giao dịch Vault chưa thành công hoặc chưa đủ xác nhận.', 409, 'CHAIN_UNCONFIRMED');
  }
  return receipt;
}

/** Chặn ví thao tác không giữ role on-chain dù tài khoản web có quyền quản trị. */
export async function ensureEmergencyOperatorRole(context: EmergencyChainContext, wallet: string, role: string): Promise<void> {
  if (!isAddress(wallet) || !await context.vault.hasRole(id(role), wallet)) throw new ApplicationError('Ví hiện tại không có quyền thao tác Vault.', 403, 'FORBIDDEN');
}
