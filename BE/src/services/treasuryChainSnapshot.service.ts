import { Contract, Interface, ZeroAddress, getAddress, id, isAddress } from 'ethers';
import { ApplicationError } from '../utils/applicationError';
import { getEmergencyChainContext } from './emergencyChain.service';
import type { TreasuryPaymentFlow } from '../models/treasuryPaymentEvidenceModel';

const tokenAbi = [
  'function decimals() view returns (uint8)',
  'function totalSupply() view returns (uint256)',
  'function isProcessedOrderCode(bytes32) view returns (bool)',
  'event MintedByBackend(address indexed receiver,uint256 amount,string orderCode)'
];
const mintEvents = new Interface(tokenAbi);
const CHAIN_READ_BUDGET_MS = 45000;
export interface TreasuryMintSource {
  sourceKey: string; flow: Exclude<TreasuryPaymentFlow, 'DAO_FUNDING' | 'OPERATING_FUNDING'>; orderCode: string;
  amountVnd: string; walletAddress: string; transactionHash: string | null;
}
export interface TreasuryChainAnchor {
  chainId: number; vaultAddress: string; tokenAddress: string; executorAddress: string;
  blockNumber: number; blockHash: string;
}
export interface TreasuryChainSnapshot extends TreasuryChainAnchor {
  observedAt: Date;
  dctSupplyVnd: string; vaultLimitVnd: string; unmintedDepositsVnd: string | null;
  mintEvidenceComplete: boolean; issues: ('MINT_RECEIPT_UNVERIFIED' | 'MINT_SOURCE_INVALID' | 'MINT_READ_DEADLINE')[];
}

/** Kiểm mốc đọc lại từ lưu trữ trước RPC; không tự thay mốc hỏng bằng block mới nhất. */
function validateChainAnchor(anchor: TreasuryChainAnchor): void {
  if (!anchor || !Number.isSafeInteger(anchor.chainId) || anchor.chainId <= 0
    || !Number.isSafeInteger(anchor.blockNumber) || anchor.blockNumber < 0
    || typeof anchor.blockHash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(anchor.blockHash)
    || [anchor.vaultAddress, anchor.tokenAddress, anchor.executorAddress].some(address => typeof address !== 'string' || !isAddress(address) || address === ZeroAddress)) {
    throw new ApplicationError('Mốc chain đã lưu không hợp lệ.', 409, 'PAYOUT_UNVERIFIED');
  }
}

/** Mã mint theo đúng ba luồng hiện có; không suy ra từ trạng thái database hoặc mã relay donation. */
function mintOrder(source: TreasuryMintSource): string {
  if (source.flow === 'ACCOUNT_DEPOSIT') return source.orderCode;
  if (source.flow === 'GUEST_DEPOSIT') return `AUTO_DONATE_${source.orderCode}`;
  if (source.flow === 'GUEST_DONATION') return `PAYTING_DONATE_${source.orderCode}`;
  throw new ApplicationError('Luồng mint không hợp lệ.', 409, 'PAYOUT_UNVERIFIED');
}

/**
 * Đọc tổng cung một lần trong lô và phân loại tiền vào tại cùng block đã xác nhận.
 * Khi có mốc đã lưu, mọi RPC state giữ block đó; caller chỉ cộng tiền chưa mint giữa các lô, không cộng tổng cung/hạn mức.
 * Nguồn đầu vào phải được tầng chứng từ xác minh; kết quả này chưa chứng minh đầy đủ sổ ngân hàng.
 */
export async function readTreasuryChainSnapshot(sources: readonly TreasuryMintSource[], deadlineAt = Date.now() + CHAIN_READ_BUDGET_MS, anchor?: TreasuryChainAnchor): Promise<TreasuryChainSnapshot> {
  if (!Number.isSafeInteger(deadlineAt) || new Set(sources.map(source => source.sourceKey)).size !== sources.length) {
    throw new ApplicationError('Danh sách nguồn mint bị trùng hoặc hạn đọc không hợp lệ.', 409, 'PAYOUT_UNVERIFIED');
  }
  if (anchor !== undefined) validateChainAnchor(anchor);
  const bindingKeys = ['BLOCKCHAIN_RPC_URL', 'BLOCKCHAIN_CHAIN_ID', 'EMERGENCY_RESERVE_VAULT_ADDRESS', 'DISBURSEMENT_EXECUTOR_ADDRESS', 'CHARITY_TOKEN_CONTRACT_ADDRESS'] as const;
  const initialBinding = bindingKeys.map(key => process.env[key]);
  const context = await getEmergencyChainContext();
  const configuredToken = process.env.CHARITY_TOKEN_CONTRACT_ADDRESS?.trim() || '';
  if (!isAddress(configuredToken) || configuredToken === ZeroAddress) throw new ApplicationError('Chưa cấu hình DCT để đối soát.', 503, 'BLOCKCHAIN_UNAVAILABLE');
  if (typeof context.executor.target !== 'string' || !isAddress(context.executor.target) || context.executor.target === ZeroAddress) {
    throw new ApplicationError('Chưa xác định được Executor đối soát.', 503, 'CHAIN_BINDING_MISMATCH');
  }
  const executorAddress = getAddress(context.executor.target);
  if (anchor && (anchor.chainId !== context.chainId || getAddress(anchor.vaultAddress) !== getAddress(context.vaultAddress)
    || getAddress(anchor.tokenAddress) !== getAddress(configuredToken) || getAddress(anchor.executorAddress) !== executorAddress)) {
    throw new ApplicationError('Mốc chain thuộc deployment khác.', 409, 'CHAIN_BINDING_MISMATCH');
  }
  const confirmedBlockNumber = await context.provider.getBlockNumber() - context.confirmations + 1;
  const blockNumber = anchor?.blockNumber ?? confirmedBlockNumber;
  if (!Number.isSafeInteger(confirmedBlockNumber) || confirmedBlockNumber < 0 || blockNumber > confirmedBlockNumber) {
    throw new ApplicationError('Mốc chain chưa đủ block xác nhận.', 503, 'CHAIN_UNCONFIRMED');
  }
  const block = await context.provider.getBlock(blockNumber);
  if (!block?.hash || (anchor && block.hash.toLowerCase() !== anchor.blockHash.toLowerCase())) {
    throw new ApplicationError('Block đối soát không còn khớp mốc đã chọn.', 503, 'CHAIN_UNCONFIRMED');
  }
  const binding = new Contract(executorAddress, ['function charityToken() view returns (address)'], context.provider);
  const tokenAddress = getAddress(await binding.charityToken({ blockTag: blockNumber }) as string);
  if (tokenAddress !== getAddress(configuredToken)) throw new ApplicationError('DCT không khớp Executor.', 503, 'CHAIN_BINDING_MISMATCH');
  const token = new Contract(tokenAddress, tokenAbi, context.provider);
  const vault = new Contract(context.vaultAddress, ['function vaultBalance() view returns (uint256)'], context.provider);
  const [decimals, supply, limit] = await Promise.all([
    token.decimals({ blockTag: blockNumber }) as Promise<bigint>,
    token.totalSupply({ blockTag: blockNumber }) as Promise<bigint>,
    vault.vaultBalance({ blockTag: blockNumber }) as Promise<bigint>
  ]);
  if (decimals !== 0n) throw new ApplicationError('Đơn vị DCT không khớp VNĐ nguyên.', 503, 'CHAIN_BINDING_MISMATCH');
  const issues = new Set<TreasuryChainSnapshot['issues'][number]>();
  let unminted = 0n;
  // Tối đa bốn nguồn gọi RPC đồng thời, không tạo một request cho mỗi ví/token balance.
  for (let offset = 0; offset < sources.length; offset += 4) {
    if (Date.now() >= deadlineAt) { issues.add('MINT_READ_DEADLINE'); break; }
    await Promise.all(sources.slice(offset, offset + 4).map(async source => {
      if (!/^0x[0-9a-fA-F]{64}$/.test(source.sourceKey) || !/^[1-9]\d{0,15}$/.test(source.orderCode)
        || !/^[1-9]\d{0,77}$/.test(source.amountVnd) || BigInt(source.amountVnd) >= 2n ** 256n
        || !isAddress(source.walletAddress) || source.walletAddress === ZeroAddress) {
        issues.add('MINT_SOURCE_INVALID'); return;
      }
      const order = mintOrder(source);
      const minted = await token.isProcessedOrderCode(id(order), { blockTag: blockNumber }) as boolean;
      if (!minted) { unminted += BigInt(source.amountVnd); return; }
      // Cờ chống mint lặp chứng minh mã đã dùng; receipt còn phải khớp người nhận và số tiền.
      if (!source.transactionHash || !/^0x[0-9a-fA-F]{64}$/.test(source.transactionHash)) {
        issues.add('MINT_RECEIPT_UNVERIFIED'); return;
      }
      const receipt = await context.provider.getTransactionReceipt(source.transactionHash);
      if (!receipt || receipt.status !== 1 || receipt.blockNumber > blockNumber
        || receipt.hash.toLowerCase() !== source.transactionHash.toLowerCase()) {
        issues.add('MINT_RECEIPT_UNVERIFIED'); return;
      }
      const canonical = await context.provider.getBlock(receipt.blockNumber);
      if (!canonical?.hash || canonical.hash !== receipt.blockHash) { issues.add('MINT_RECEIPT_UNVERIFIED'); return; }
      const events = receipt.logs.filter(log => log.address.toLowerCase() === tokenAddress.toLowerCase()).flatMap(log => {
        try { const event = mintEvents.parseLog(log); return event?.name === 'MintedByBackend' && event.args.orderCode === order ? [event] : []; }
        catch { return []; }
      });
      if (events.length !== 1 || events[0].args.amount !== BigInt(source.amountVnd)
        || getAddress(events[0].args.receiver as string) !== getAddress(source.walletAddress)) issues.add('MINT_RECEIPT_UNVERIFIED');
    }));
  }
  // Phát hiện reorg trong lúc đọc; không công bố hỗn hợp state của hai nhánh chain.
  const finalBlock = await context.provider.getBlock(blockNumber);
  if (finalBlock?.hash !== block.hash || bindingKeys.some((key, index) => process.env[key] !== initialBinding[index])) {
    throw new ApplicationError('Block hoặc cấu hình DCT đổi trong lúc đối soát.', 409, 'CHAIN_UNCONFIRMED');
  }
  if (Date.now() >= deadlineAt) issues.add('MINT_READ_DEADLINE');
  return { chainId: context.chainId, vaultAddress: context.vaultAddress, tokenAddress, executorAddress, blockNumber, blockHash: block.hash,
    observedAt: new Date(block.timestamp * 1000), dctSupplyVnd: supply.toString(), vaultLimitVnd: limit.toString(),
    unmintedDepositsVnd: issues.size ? null : unminted.toString(), mintEvidenceComplete: issues.size === 0, issues: [...issues].sort() };
}
