import { Contract, Interface, JsonRpcProvider, ZeroAddress, getAddress, id, isAddress, zeroPadValue } from 'ethers';

export interface DepositMintScope { chainId: number; tokenAddress: string; }
export interface DepositMintReceiptSource extends DepositMintScope { walletAddress: string; amountVnd: number; orderCode: string; }
const abi = ['function decimals() view returns (uint8)', 'function isProcessedOrderCode(bytes32) view returns (bool)',
  'event MintedByBackend(address indexed receiver,uint256 amount,string orderCode)'];
const events = new Interface(abi);
const REQUIRED_CONFIRMATIONS = 2;
const READ_BUDGET_MS = 45000;

/** Đọc deployment cố định cho lần mint; dữ liệu này phải lưu cùng claim trước gửi giao dịch. */
export function getDepositMintScope(): DepositMintScope {
  const chainId = Number(process.env.BLOCKCHAIN_CHAIN_ID);
  const tokenAddress = process.env.CHARITY_TOKEN_CONTRACT_ADDRESS?.trim() || '';
  if (!Number.isSafeInteger(chainId) || chainId <= 0 || !isAddress(tokenAddress) || tokenAddress === ZeroAddress) {
    throw new Error('Thiếu cấu hình mạng/token cho giao dịch nạp.');
  }
  return { chainId, tokenAddress: getAddress(tokenAddress) };
}

/** Chỉ chấp nhận đúng một sự kiện mint khớp mã nguồn, người nhận và số tiền. */
function matchingMint(logs: readonly { address: string; topics: readonly string[]; data: string }[], source: DepositMintReceiptSource) {
  const matches = logs.filter(log => log.address.toLowerCase() === source.tokenAddress.toLowerCase()).flatMap(log => {
    try { const event = events.parseLog({ topics: [...log.topics], data: log.data });
      return event?.name === 'MintedByBackend' && event.args.orderCode === source.orderCode ? [event] : []; }
    catch { return []; }
  });
  return matches.length === 1 && matches[0].args.amount === BigInt(source.amountVnd)
    && getAddress(matches[0].args.receiver as string) === getAddress(source.walletAddress);
}

/**
 * Tìm receipt đã xác nhận bằng cờ order đơn điệu của DcpCharityToken, không gửi lệnh mint.
 * Tìm nhị phân block đầu cờ true rồi đọc log đúng block; RPC thiếu lịch sử phải báo lỗi, không đoán.
 */
export async function findConfirmedDepositMint(source: DepositMintReceiptSource): Promise<{ transactionHash: string; confirmedAt: Date } | null> {
  const current = getDepositMintScope();
  const rpcUrl = process.env.BLOCKCHAIN_RPC_URL;
  if (!rpcUrl || current.chainId !== source.chainId || current.tokenAddress !== getAddress(source.tokenAddress)
    || !isAddress(source.walletAddress) || source.walletAddress === ZeroAddress
    || !Number.isSafeInteger(source.amountVnd) || source.amountVnd <= 0
    || !/^[1-9]\d*$/.test(source.orderCode) || !Number.isSafeInteger(Number(source.orderCode))) {
    throw new Error('Nguồn khôi phục receipt không khớp deployment hoặc tuple nạp.');
  }
  const provider = new JsonRpcProvider(rpcUrl);
  const deadline = Date.now() + READ_BUDGET_MS;
  try {
    if ((await provider.getNetwork()).chainId !== BigInt(source.chainId)) throw new Error('RPC nạp tiền ở sai mạng.');
    const head = await provider.getBlockNumber() - REQUIRED_CONFIRMATIONS + 1;
    if (!Number.isSafeInteger(head) || head < 0) throw new Error('Chưa đủ block xác nhận mint.');
    const anchor = await provider.getBlock(head);
    if (!anchor?.hash) throw new Error('Chưa đọc được block xác nhận mint.');
    const token = new Contract(source.tokenAddress, abi, provider);
    const code = await provider.getCode(source.tokenAddress, head);
    if (code === '0x' || await token.decimals({ blockTag: head }) !== 0n) throw new Error('Token nạp tiền không hợp lệ.');
    if (!await token.isProcessedOrderCode(id(source.orderCode), { blockTag: head })) return null;

    let low = 0; let high = head;
    while (low < high) {
      if (Date.now() >= deadline) throw new Error('Hết thời gian tìm receipt mint.');
      const middle = low + Math.floor((high - low) / 2);
      const historicalCode = await provider.getCode(source.tokenAddress, middle);
      if (historicalCode !== '0x' && historicalCode !== code) throw new Error('Mã token thay đổi trong lịch sử đối soát.');
      // Trước khi triển khai chưa thể mint; lỗi RPC không được chuyển thành false.
      const processed = historicalCode !== '0x' && await token.isProcessedOrderCode(id(source.orderCode), { blockTag: middle });
      if (processed) high = middle; else low = middle + 1;
    }
    const logs = await provider.getLogs({ address: source.tokenAddress, fromBlock: low, toBlock: low,
      topics: [events.getEvent('MintedByBackend')!.topicHash, zeroPadValue(source.walletAddress, 32)] });
    const candidates = logs.filter(log => matchingMint([log], source));
    if (candidates.length !== 1 || candidates[0].removed || candidates[0].blockNumber !== low) throw new Error('Không có sự kiện mint duy nhất khớp nguồn.');
    const receipt = await provider.getTransactionReceipt(candidates[0].transactionHash);
    const canonical = await provider.getBlock(low);
    if (!receipt || receipt.status !== 1 || receipt.blockNumber !== low || receipt.hash !== candidates[0].transactionHash
      || !canonical?.hash || canonical.hash !== receipt.blockHash || candidates[0].blockHash !== receipt.blockHash
      || !matchingMint(receipt.logs, source)) throw new Error('Receipt mint không khớp nguồn hoặc block canonical.');
    const finalAnchor = await provider.getBlock(head);
    const finalScope = getDepositMintScope();
    if (Date.now() >= deadline || finalAnchor?.hash !== anchor.hash || process.env.BLOCKCHAIN_RPC_URL !== rpcUrl
      || finalScope.chainId !== current.chainId || finalScope.tokenAddress !== current.tokenAddress) {
      throw new Error('Block hoặc cấu hình đổi trong lúc khôi phục receipt.');
    }
    return { transactionHash: receipt.hash, confirmedAt: new Date(canonical.timestamp * 1000) };
  } finally { provider.destroy(); }
}
