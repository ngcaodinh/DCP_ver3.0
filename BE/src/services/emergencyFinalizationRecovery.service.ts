import { Interface } from 'ethers';
import type { EmergencyExecutionRecord } from '../models/emergencyExecutionModel';
import { ApplicationError } from '../utils/applicationError';
import { EMERGENCY_VAULT_ABI, getEmergencyReceipt, type EmergencyChainContext } from './emergencyChain.service';

/** Tìm block đầu executed bằng state lịch sử; không quét logs toàn chain và không gửi lại giao dịch. */
export async function findEmergencyFinalizationHash(context: EmergencyChainContext, execution: EmergencyExecutionRecord): Promise<string | null> {
  const confirmedBlock = await context.provider.getBlockNumber() - context.confirmations + 1;
  if (confirmedBlock < 0) throw new ApplicationError('Chain chưa đủ xác nhận.', 409, 'CHAIN_UNCONFIRMED');
  const anchor = await context.provider.getBlock(confirmedBlock);
  if (!anchor?.hash) throw new ApplicationError('Thiếu block đối soát.', 503, 'BLOCKCHAIN_UNAVAILABLE');
  const request = await context.vault.getRequest(execution.onChainRequestId, { blockTag: confirmedBlock });
  if (!request.executed) return null;
  const creation = await getEmergencyReceipt(context, execution.creationTransactionHash);
  let low = creation.blockNumber;
  let high = confirmedBlock;
  if (low > high) throw new ApplicationError('Receipt tạo chưa nằm trong mốc đối soát.', 409, 'CHAIN_UNCONFIRMED');
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    const state = await context.vault.getRequest(execution.onChainRequestId, { blockTag: middle });
    if (state.executed) high = middle;
    else low = middle + 1;
  }
  const abi = new Interface(EMERGENCY_VAULT_ABI);
  const logs = await context.provider.getLogs({ address: context.vaultAddress, fromBlock: low, toBlock: low,
    topics: abi.encodeFilterTopics('EmergencyFinalized', [execution.onChainRequestId]) });
  if ((await context.provider.getBlock(confirmedBlock))?.hash !== anchor.hash) {
    throw new ApplicationError('Chain đổi trong lúc phục hồi; sẽ đọc lại.', 409, 'CHAIN_UNCONFIRMED');
  }
  if (logs.length !== 1 || logs[0].removed) throw new ApplicationError('Thiếu event finalize duy nhất tại block đã xác nhận.', 409, 'CHAIN_UNCONFIRMED');
  // Caller tiếp tục kiểm toàn bộ tuple, mã ngân hàng và EvidenceLock trong receipt trước khi ghi PAID.
  return logs[0].transactionHash;
}
