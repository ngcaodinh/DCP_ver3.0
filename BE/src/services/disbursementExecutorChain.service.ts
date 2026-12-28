import { AbiCoder, Contract, Interface, JsonRpcProvider, Wallet, ZeroAddress, getAddress, id, isAddress, keccak256, type TransactionReceipt } from 'ethers';
import { ApplicationError } from '../utils/applicationError';
import type { DisbursementRecord } from '../models/disbursementModel';

export const DISBURSEMENT_EXECUTOR_ABI = [
  'event RequestCreated(uint256 indexed requestId,uint256 indexed projectId,address indexed beneficiary,uint256 amount,string evidenceCid,uint8 requestMode)',
  'event DisbursementExecuted(uint256 indexed requestId,uint256 indexed projectId,uint256 amount,address beneficiary,uint256 transactionId)',
  'function createDisbursementRequest(uint256 projectId,address beneficiary,uint256 amount,string evidenceCid,uint8 requestMode,string emergencyReason) returns (uint256)',
  'function approveViaCommittee(uint256 requestId,bytes32 reasonHash,(address signer,uint256 nonce,uint256 deadline,bytes signature)[] signatures)',
  'function rejectViaCommittee(uint256 requestId,bytes32 reasonHash,(address signer,uint256 nonce,uint256 deadline,bytes signature)[] signatures)',
  'function finalizeDisbursement(uint256 requestId,uint256 transactionId) returns (uint256)',
  'function expireRequest(uint256 requestId)',
  'function availableBudget(uint256 projectId) view returns (uint256)',
  'function hasCompletedNormalDisbursement(uint256 projectId) view returns (bool)',
  'function isProjectFrozen(uint256 projectId) view returns (bool)',
  'function paused() view returns (bool)',
  'function hasRole(bytes32,address) view returns (bool)',
  'function committeeGovernance() view returns (address)',
  'function getRequest(uint256 requestId) view returns ((uint256 projectId,uint256 amount,address beneficiaryAddress,uint64 createdAt,uint64 timeoutDeadline,uint64 executedAt,uint8 status,uint8 requestMode,bool exists,bytes32 rejectReasonHash,string evidenceCid,string emergencyReason))'
] as const;

let providerCache: { url: string; provider: JsonRpcProvider } | null = null;

/** Lấy Executor đúng cấu hình chain; không suy ra địa chỉ từ Multisig cũ. */
export async function getDisbursementExecutorContext(): Promise<{ provider: JsonRpcProvider; contract: Contract; address: string; chainId: number; confirmations: number }> {
  const address = process.env.DISBURSEMENT_EXECUTOR_ADDRESS?.trim() || '';
  const rpcUrl = process.env.BLOCKCHAIN_RPC_URL?.trim();
  const chainId = Number(process.env.BLOCKCHAIN_CHAIN_ID);
  const confirmations = Number(process.env.DISBURSEMENT_EXECUTOR_CONFIRMATIONS || 12);
  if (!isAddress(address) || address === ZeroAddress || !rpcUrl || !Number.isSafeInteger(chainId) || chainId <= 0 || !Number.isInteger(confirmations) || confirmations < 1 || confirmations > 1000) {
    throw new ApplicationError('Thiếu cấu hình DisbursementExecutor, chain hoặc số block xác nhận.', 503, 'BLOCKCHAIN_UNAVAILABLE');
  }
  if (!providerCache || providerCache.url !== rpcUrl) {
    providerCache?.provider.destroy();
    providerCache = { url: rpcUrl, provider: new JsonRpcProvider(rpcUrl) };
  }
  const provider = providerCache.provider;
  if ((await provider.getNetwork()).chainId !== BigInt(chainId)) throw new ApplicationError('RPC không đúng chain Executor.', 503, 'CHAIN_MISMATCH');
  const contract = new Contract(address, DISBURSEMENT_EXECUTOR_ABI, provider);
  const configuredGovernance = process.env.COMMITTEE_GOVERNANCE_ADDRESS?.trim() || '';
  if (!isAddress(configuredGovernance) || getAddress(await contract.committeeGovernance()) !== getAddress(configuredGovernance)) throw new ApplicationError('Executor không nối đúng CommitteeGovernance.', 503, 'CHAIN_BINDING_MISMATCH');
  return { provider, contract, address: getAddress(address), chainId, confirmations };
}

/** Namespace request theo deployment để hai Executor có requestId bằng nhau không đụng sổ. */
export function getExecutorBusinessId(chainId: number, executorAddress: string, requestId: number): string {
  if (!Number.isSafeInteger(requestId) || requestId < 1) throw new ApplicationError('RequestId vượt giới hạn lưu trữ an toàn.', 409, 'VALIDATION_ERROR');
  return `DS-${chainId}-${executorAddress.toLowerCase()}-${requestId}`;
}

/** Dựng subject đúng abi.encode của Solidity, không dùng subject string của Governance cũ. */
export function getExecutorDisbursementSubjectId(requestId: number): string {
  return keccak256(AbiCoder.defaultAbiCoder().encode(['bytes32', 'uint256'], [id('DCP_DISBURSEMENT_REQUEST'), BigInt(requestId)]));
}

/** Kiểm tra bản ghi thuộc đúng chain/deployment trước mọi side effect dòng tiền. */
export function assertExecutorRecordScope(record: Pick<DisbursementRecord, 'chainId' | 'executorAddress'>, context: { chainId: number; address: string }): void {
  if (record.chainId !== context.chainId || record.executorAddress?.toLowerCase() !== context.address.toLowerCase()) throw new ApplicationError('Hồ sơ không thuộc Executor hiện tại.', 409, 'CHAIN_BINDING_MISMATCH');
}

/** Cấp signer kỹ thuật đúng một nhiệm vụ; không dùng khóa của ghế Ủy ban. */
export async function getExecutorOperator(role: 'REQUEST_CREATOR_ROLE' | 'FINALIZER_ROLE'): Promise<Awaited<ReturnType<typeof getDisbursementExecutorContext>> & { writable: Contract; signerAddress: string }> {
  const context = await getDisbursementExecutorContext();
  const key = role === 'REQUEST_CREATOR_ROLE' ? process.env.DISBURSEMENT_REQUEST_CREATOR_PRIVATE_KEY : process.env.DISBURSEMENT_FINALIZER_PRIVATE_KEY;
  if (!key?.trim()) throw new ApplicationError('Chưa cấu hình ví vận hành Executor.', 503, 'BLOCKCHAIN_UNAVAILABLE');
  const signer = new Wallet(key.trim(), context.provider);
  const governance = new Contract(await context.contract.committeeGovernance(), ['function seatOf(address) view returns (uint8)'], context.provider);
  if (Number(await governance.seatOf(signer.address)) !== 0) throw new ApplicationError('Ví dịch vụ không được là ghế Ủy ban.', 503, 'FORBIDDEN');
  if (!await context.contract.hasRole(id(role), signer.address)) throw new ApplicationError('Ví vận hành chưa được cấp role trên Executor.', 503, 'FORBIDDEN');
  return { ...context, writable: context.contract.connect(signer) as Contract, signerAddress: signer.address };
}

/** Đọc request ở block đã xác nhận và đối chiếu toàn bộ nội dung bất biến. */
export async function readVerifiedExecutorRequest(record: DisbursementRecord): Promise<{ status: number; executedAt: Date | null }> {
  const context = await getDisbursementExecutorContext();
  assertExecutorRecordScope(record, context);
  const blockTag = Math.max(0, await context.provider.getBlockNumber() - context.confirmations + 1);
  const request = await context.contract.getRequest(record.onChainRequestId, { blockTag });
  if (!request.exists || BigInt(request.projectId) !== BigInt(record.onChainProjectId) || BigInt(request.amount) !== BigInt(record.amount) || getAddress(request.beneficiaryAddress) !== getAddress(record.beneficiaryWalletAddress) || request.evidenceCid !== record.evidenceCid) throw new ApplicationError('Nội dung request không khớp bản ghi Executor.', 409, 'CHAIN_BINDING_MISMATCH');
  return { status: Number(request.status), executedAt: Number(request.executedAt) ? new Date(Number(request.executedAt) * 1000) : null };
}

/** Phục hồi hash finalize đã xác nhận; đối chiếu mã ngân hàng để retry không burn lần hai. */
export async function findConfirmedExecutorFinalization(record: DisbursementRecord, transactionId: bigint): Promise<string | null> {
  const request = await readVerifiedExecutorRequest(record);
  if (request.status !== 4) return null;
  if (!request.executedAt) throw new ApplicationError('Executor thiếu thời điểm hoàn tất.', 409, 'CHAIN_BINDING_MISMATCH');
  const context = await getDisbursementExecutorContext();
  const confirmedBlock = Math.max(0, await context.provider.getBlockNumber() - context.confirmations + 1);
  const anchor = await context.provider.getBlock(confirmedBlock);
  if (!anchor?.hash) throw new ApplicationError('Thiếu block đối soát Executor.', 503, 'BLOCKCHAIN_UNAVAILABLE');
  const executedTimestamp = Math.floor(request.executedAt.getTime() / 1000);
  let low = 0;
  let high = confirmedBlock;
  // Timestamp block tăng không giảm; tìm đầu khoảng chứa thời điểm burn, không quét toàn lịch sử RPC.
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    const block = await context.provider.getBlock(middle);
    if (!block) throw new ApplicationError('RPC không trả đủ lịch sử block để đối soát.', 503, 'BLOCKCHAIN_UNAVAILABLE');
    if (block.timestamp < executedTimestamp) low = middle + 1;
    else high = middle;
  }
  const logs = await context.contract.queryFilter(
    context.contract.filters.DisbursementExecuted(record.onChainRequestId), low, Math.min(low + 1999, confirmedBlock)
  );
  if ((await context.provider.getBlock(confirmedBlock))?.hash !== anchor.hash || logs.some(log => log.removed)) {
    throw new ApplicationError('Chain đổi trong lúc phục hồi finalize; sẽ đọc lại.', 409, 'CHAIN_UNCONFIRMED');
  }
  const abi = new Interface(DISBURSEMENT_EXECUTOR_ABI);
  for (const log of logs) {
    const event = abi.parseLog(log);
    if (event?.name !== 'DisbursementExecuted' || BigInt(event.args.requestId) !== BigInt(record.onChainRequestId)) continue;
    if (BigInt(event.args.projectId) !== BigInt(record.onChainProjectId) || BigInt(event.args.amount) !== BigInt(record.amount)
      || getAddress(event.args.beneficiary) !== getAddress(record.beneficiaryWalletAddress) || BigInt(event.args.transactionId) !== transactionId) {
      throw new ApplicationError('Finalize on-chain không khớp khoản chi ngân hàng đã xác minh.', 409, 'CHAIN_BINDING_MISMATCH');
    }
    return log.transactionHash;
  }
  throw new ApplicationError('Chưa tìm được event finalize đã xác nhận.', 409, 'CHAIN_UNCONFIRMED');
}

/** Đối chiếu receipt tạo request với intent trước khi dựng sổ và mở phiếu. */
export async function parseExecutorCreationReceipt(receipt: TransactionReceipt, expected: { projectId: string; beneficiaryWalletAddress: string; amount: number; evidenceCid: string }): Promise<{ onChainRequestId: number; createdAt: Date; timeoutDeadline: Date; requestMode: 'NORMAL' | 'EMERGENCY'; requiredApprovals: number; raisedRatioBpsAtCreation: number }> {
  const context = await getDisbursementExecutorContext();
  if (receipt.status !== 1 || receipt.to?.toLowerCase() !== context.address.toLowerCase() || await receipt.confirmations() < context.confirmations) throw new ApplicationError('Receipt Executor chưa được xác nhận.', 409, 'CHAIN_UNCONFIRMED');
  const abi = new Interface(DISBURSEMENT_EXECUTOR_ABI);
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== context.address.toLowerCase()) continue;
    let event;
    try { event = abi.parseLog(log); } catch { continue; }
    if (event?.name !== 'RequestCreated') continue;
    if (BigInt(event.args.projectId) !== BigInt(expected.projectId) || getAddress(event.args.beneficiary) !== getAddress(expected.beneficiaryWalletAddress) || BigInt(event.args.amount) !== BigInt(expected.amount) || event.args.evidenceCid !== expected.evidenceCid) throw new ApplicationError('Event tạo Executor không khớp intent.', 409, 'CHAIN_BINDING_MISMATCH');
    const requestId = Number(event.args.requestId);
    getExecutorBusinessId(context.chainId, context.address, requestId);
    const request = await context.contract.getRequest(requestId, { blockTag: receipt.blockNumber });
    return { onChainRequestId: requestId, createdAt: new Date(Number(request.createdAt) * 1000), timeoutDeadline: new Date(Number(request.timeoutDeadline) * 1000), requestMode: Number(request.requestMode) === 1 ? 'EMERGENCY' : 'NORMAL', requiredApprovals: 3, raisedRatioBpsAtCreation: 0 };
  }
  throw new ApplicationError('Không có event tạo request từ Executor.', 409, 'EVENT_NOT_FOUND');
}
