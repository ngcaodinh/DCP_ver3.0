import { Interface } from 'ethers';
import { DisbursementCreationIntentMongoModel, markDisbursementCreationIntentConfirmed, markDisbursementCreationIntentError, type DisbursementCreationIntent } from '../models/disbursementCreationIntentModel';
import { findDisbursementRequestProjectionCheckpoint, saveDisbursementRequestProjectionCheckpoint } from '../models/disbursementRequestProjectionCheckpointModel';
import { DISBURSEMENT_EXECUTOR_ABI, getDisbursementExecutorContext, parseExecutorCreationReceipt } from './disbursementExecutorChain.service';
import { materializeDisbursementCreationIntent } from './disbursementService';
import { getLogger } from '../config/logger';

/** Phục hồi request Executor từ receipt hoặc event xác nhận, tuyệt đối không gửi lại giao dịch tạo. */
export async function recoverExecutorDisbursementRequests(): Promise<void> {
  const context = await getDisbursementExecutorContext();
  const scope = { chainId: context.chainId.toString(), contractAddress: context.address.toLowerCase() };
  const intentScope = { 'payload.chainId': context.chainId, 'payload.executorAddress': scope.contractAddress };
  const confirmedBlock = await context.provider.getBlockNumber() - context.confirmations + 1;
  if (confirmedBlock < 0) return;

  /** Ghi xác nhận và materialize idempotent từ intent đã khóa biên bản/chứng cứ. */
  const recover = async (intent: DisbursementCreationIntent, hash: string): Promise<void> => {
    const receipt = await context.provider.getTransactionReceipt(hash);
    if (!receipt || receipt.blockNumber > confirmedBlock) return;
    const event = await parseExecutorCreationReceipt(receipt, intent.payload);
    await markDisbursementCreationIntentConfirmed(intent.intentId, event.onChainRequestId, hash);
    await materializeDisbursementCreationIntent({ ...intent, transactionHash: hash, onChainRequestId: event.onChainRequestId, status: 'CONFIRMED' }, event);
  };
  const intents = await DisbursementCreationIntentMongoModel.find({ ...intentScope, status: { $ne: 'MATERIALIZED' }, transactionHash: { $ne: null } }).sort({ updatedAt: 1 }).limit(25).lean<DisbursementCreationIntent[]>().exec();
  for (const intent of intents) {
    try { await recover(intent, intent.transactionHash!); }
    catch { await markDisbursementCreationIntentError(intent.intentId, 'Chưa thể đối soát request Executor; giữ intent để retry.'); }
  }
  const deploymentBlock = Number(process.env.DISBURSEMENT_EXECUTOR_DEPLOYMENT_BLOCK);
  if (!process.env.DISBURSEMENT_EXECUTOR_DEPLOYMENT_BLOCK || !Number.isSafeInteger(deploymentBlock) || deploymentBlock < 0) return;
  const checkpoint = await findDisbursementRequestProjectionCheckpoint(scope);
  const fromBlock = checkpoint?.lastProcessedBlock ?? deploymentBlock;
  if (fromBlock > confirmedBlock) return;
  const toBlock = Math.min(confirmedBlock, fromBlock + 1999);
  const abi = new Interface(DISBURSEMENT_EXECUTOR_ABI);
  const eventFragment = abi.getEvent('RequestCreated');
  if (!eventFragment) throw new Error('Thiếu event RequestCreated trong ABI Executor.');
  const events = await context.provider.getLogs({ address: context.address, fromBlock, toBlock, topics: [eventFragment.topicHash] });
  for (const event of events) {
    if (checkpoint && event.blockNumber === checkpoint.lastProcessedBlock && event.index <= checkpoint.lastProcessedLogIndex) continue;
    const parsed = abi.parseLog(event);
    if (!parsed) continue;
    const intent = await DisbursementCreationIntentMongoModel.findOne({ ...intentScope, 'payload.evidenceCid': String(parsed.args.evidenceCid) }).lean<DisbursementCreationIntent>().exec();
    if (intent) {
      try { await recover(intent, event.transactionHash); }
      catch {
        await markDisbursementCreationIntentError(intent.intentId, 'Event Executor đang chờ materialize.');
        // Không tiến checkpoint qua event lỗi: intent PREPARED không có hash vẫn phải được thử lại.
        throw new Error('Không thể materialize event Executor đã xác nhận.');
      }
    } else getLogger().error('Event Executor chưa có intent để đối soát.', { transactionHash: event.transactionHash });
    await saveDisbursementRequestProjectionCheckpoint(scope, event.blockNumber, event.index);
  }
  await saveDisbursementRequestProjectionCheckpoint(scope, toBlock, Number.MAX_SAFE_INTEGER);
}
