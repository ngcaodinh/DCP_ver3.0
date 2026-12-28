import { Contract, JsonRpcProvider, getAddress, isAddress } from 'ethers';
import { getBlockchainRpcUrl } from '../config/blockchainRpc';

const EMERGENCY_VAULT_READ_ABI = [
  'function vaultBalance() view returns (uint256)',
  'function availableVaultLiquidity() view returns (uint256)',
  'event VaultFunded(address indexed funder,uint256 amount,bytes32 indexed memo,uint256 newBalance)',
  'event EmergencyRequestCreated(uint256 indexed requestId,uint256 indexed projectId,uint256 amount,bytes32 indexed vendorRef,uint256 drawBlock,uint64 committeeEpoch,bytes32 memberRosterHash)',
  'event MemberDrawn(uint256 indexed requestId,uint256 indexed drawBlock,bytes32 seed,uint256 memberIndex,address indexed drawnMember)',
  'event EmergencyFinalized(uint256 indexed requestId,uint256 indexed projectId,uint256 amount,bytes32 indexed vendorRef,uint256 transactionId)'
] as const;

/** Số block RPC tối đa đọc cho một request public để lịch sử dài không làm nghẽn endpoint. */
const EMERGENCY_VAULT_MAX_EVENT_SCAN_BLOCKS = 50_000;

/** Kích thước chunk tương thích giới hạn log range phổ biến của RPC công cộng. */
const EMERGENCY_VAULT_EVENT_SCAN_CHUNK_BLOCKS = 10_000;

/** Bản ghi công khai, chỉ mang dữ liệu đã tồn tại công khai trên blockchain. */
export interface EmergencyVaultTransparencyEvent {
  eventType: 'FUNDED' | 'REQUEST_CREATED' | 'MEMBER_DRAWN' | 'FINALIZED';
  blockNumber: number;
  transactionHash: string;
  requestId: string | null;
  projectId: string | null;
  amount: string | null;
  drawBlock: string | null;
  drawnMember: string | null;
  transactionId: string | null;
}

/** Snapshot công khai cho trang minh bạch của kho ứng khẩn cấp. */
export interface EmergencyVaultTransparencySnapshot {
  configured: boolean;
  chainId: string | null;
  snapshotBlock: number | null;
  vaultAddress: string | null;
  vaultBalance: string | null;
  availableLiquidity: string | null;
  eventsTruncated: boolean;
  events: EmergencyVaultTransparencyEvent[];
}

type EmergencyVaultEventLog = {
  args: Record<string, unknown>;
  blockNumber: number;
  transactionHash: string;
};

type EmergencyVaultRuntimeConfig = {
  contractAddress: string;
  deploymentBlock: number;
  rpcUrl: string;
};

/** Đọc cấu hình công khai của Vault; thiếu một phần thì endpoint chỉ báo chưa cấu hình, không gọi RPC mơ hồ. */
function getEmergencyVaultRuntimeConfig(): EmergencyVaultRuntimeConfig | null {
  const configuredAddress = process.env.EMERGENCY_RESERVE_VAULT_ADDRESS?.trim() || '';
  const deploymentBlock = Number(process.env.EMERGENCY_RESERVE_VAULT_DEPLOYMENT_BLOCK);
  const rpcUrl = getBlockchainRpcUrl();
  if (!isAddress(configuredAddress) || !rpcUrl || !Number.isSafeInteger(deploymentBlock) || deploymentBlock <= 0) {
    return null;
  }
  return {
    contractAddress: getAddress(configuredAddress),
    deploymentBlock,
    rpcUrl
  };
}

/** Chuẩn hóa một giá trị ABI thành chuỗi decimal để không làm mất chính xác số tiền lớn ở boundary JSON. */
function toDecimalString(value: unknown): string | null {
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  if (typeof value === 'string' && /^\d+$/.test(value)) return value;
  return null;
}

/** Trích xuất log event từ ethers v6 mà vẫn bỏ qua log không decode được thay vì làm hỏng toàn bộ trang công khai. */
function toEmergencyVaultEventLog(value: unknown): EmergencyVaultEventLog | null {
  if (!value || typeof value !== 'object' || !('args' in value)) return null;
  const eventLog = value as { args?: unknown; blockNumber?: unknown; transactionHash?: unknown };
  if (
    !eventLog.args ||
    typeof eventLog.args !== 'object' ||
    typeof eventLog.blockNumber !== 'number' ||
    !Number.isSafeInteger(eventLog.blockNumber) ||
    typeof eventLog.transactionHash !== 'string'
  ) return null;
  return {
    args: eventLog.args as Record<string, unknown>,
    blockNumber: eventLog.blockNumber,
    transactionHash: eventLog.transactionHash
  };
}

/** Ánh xạ event ABI sang DTO công khai, cố tình bỏ vendorRef, memo và seed dù chúng đã ở chain để giảm dữ liệu không cần thiết. */
function mapEmergencyVaultEvent(
  eventType: EmergencyVaultTransparencyEvent['eventType'],
  value: unknown
): EmergencyVaultTransparencyEvent | null {
  const eventLog = toEmergencyVaultEventLog(value);
  if (!eventLog) return null;
  const args = eventLog.args;
  return {
    eventType,
    blockNumber: eventLog.blockNumber,
    transactionHash: eventLog.transactionHash,
    requestId: toDecimalString(args.requestId),
    projectId: toDecimalString(args.projectId),
    amount: toDecimalString(args.amount),
    drawBlock: toDecimalString(args.drawBlock),
    drawnMember: typeof args.drawnMember === 'string' && isAddress(args.drawnMember) ? getAddress(args.drawnMember) : null,
    transactionId: toDecimalString(args.transactionId)
  };
}

/** Sắp xếp event mới nhất trước và cắt đúng giới hạn response sau khi gom nhiều stream event. */
export function mapEmergencyVaultTransparencyEvents(
  eventGroups: Array<{ eventType: EmergencyVaultTransparencyEvent['eventType']; logs: unknown[] }>,
  limit: number
): EmergencyVaultTransparencyEvent[] {
  return eventGroups
    .flatMap(({ eventType, logs }) => logs.map(log => mapEmergencyVaultEvent(eventType, log)).filter((event): event is EmergencyVaultTransparencyEvent => event !== null))
    .sort((left, right) => right.blockNumber - left.blockNumber || right.transactionHash.localeCompare(left.transactionHash))
    .slice(0, limit);
}

/** Đọc event mới nhất theo chunk ngược thời gian; dừng sớm khi đủ response hoặc báo rõ khi chạm giới hạn scan. */
async function readRecentEmergencyVaultEventGroups(
  contract: Contract,
  deploymentBlock: number,
  latestBlock: number,
  requiredEventCount: number
): Promise<{ eventGroups: Array<{ eventType: EmergencyVaultTransparencyEvent['eventType']; logs: unknown[] }>; eventsTruncated: boolean }> {
  const eventGroups: Array<{ eventType: EmergencyVaultTransparencyEvent['eventType']; logs: unknown[] }> = [
    { eventType: 'FUNDED', logs: [] },
    { eventType: 'REQUEST_CREATED', logs: [] },
    { eventType: 'MEMBER_DRAWN', logs: [] },
    { eventType: 'FINALIZED', logs: [] }
  ];
  const minimumBlock = Math.max(deploymentBlock, latestBlock - EMERGENCY_VAULT_MAX_EVENT_SCAN_BLOCKS + 1);
  let upperBlock = latestBlock;
  let reachedDeploymentBlock = false;

  while (upperBlock >= minimumBlock) {
    const lowerBlock = Math.max(minimumBlock, upperBlock - EMERGENCY_VAULT_EVENT_SCAN_CHUNK_BLOCKS + 1);
    const [fundedLogs, createdLogs, drawnLogs, finalizedLogs] = await Promise.all([
      contract.queryFilter(contract.filters.VaultFunded(), lowerBlock, upperBlock),
      contract.queryFilter(contract.filters.EmergencyRequestCreated(), lowerBlock, upperBlock),
      contract.queryFilter(contract.filters.MemberDrawn(), lowerBlock, upperBlock),
      contract.queryFilter(contract.filters.EmergencyFinalized(), lowerBlock, upperBlock)
    ]);
    eventGroups[0].logs.push(...fundedLogs);
    eventGroups[1].logs.push(...createdLogs);
    eventGroups[2].logs.push(...drawnLogs);
    eventGroups[3].logs.push(...finalizedLogs);
    if (lowerBlock === deploymentBlock) {
      reachedDeploymentBlock = true;
      break;
    }
    if (eventGroups.reduce((total, group) => total + group.logs.length, 0) >= requiredEventCount) break;
    upperBlock = lowerBlock - 1;
  }

  const totalEventCount = eventGroups.reduce((total, group) => total + group.logs.length, 0);
  return {
    eventGroups,
    eventsTruncated: !reachedDeploymentBlock || totalEventCount > requiredEventCount
  };
}

/** Đọc số dư và lịch sử Vault tại cùng block bằng RPC chỉ-đọc, không dùng signer hoặc dữ liệu ngân hàng vendor. */
export async function getEmergencyVaultTransparencySnapshot(limit = 30): Promise<EmergencyVaultTransparencySnapshot> {
  const runtimeConfig = getEmergencyVaultRuntimeConfig();
  if (!runtimeConfig) {
    return {
      configured: false,
      chainId: null,
      snapshotBlock: null,
      vaultAddress: null,
      vaultBalance: null,
      availableLiquidity: null,
      eventsTruncated: false,
      events: []
    };
  }

  const normalizedLimit = Math.max(1, Math.min(50, Math.floor(limit)));
  const provider = new JsonRpcProvider(runtimeConfig.rpcUrl);
  const contract = new Contract(runtimeConfig.contractAddress, EMERGENCY_VAULT_READ_ABI, provider);
  const [network, latestBlock] = await Promise.all([
    provider.getNetwork(),
    provider.getBlockNumber()
  ]);
  // Chờ chốt block rồi mới đọc song song; không ghép số dư latest với lịch sử ở block cũ.
  const [vaultBalance, availableLiquidity, { eventGroups, eventsTruncated }] = await Promise.all([
    contract.vaultBalance({ blockTag: latestBlock }) as Promise<bigint>,
    contract.availableVaultLiquidity({ blockTag: latestBlock }) as Promise<bigint>,
    readRecentEmergencyVaultEventGroups(contract, runtimeConfig.deploymentBlock, latestBlock, normalizedLimit)
  ]);

  return {
    configured: true,
    chainId: network.chainId.toString(),
    snapshotBlock: latestBlock,
    vaultAddress: runtimeConfig.contractAddress,
    vaultBalance: vaultBalance.toString(),
    availableLiquidity: availableLiquidity.toString(),
    eventsTruncated,
    events: mapEmergencyVaultTransparencyEvents(eventGroups, normalizedLimit)
  };
}
