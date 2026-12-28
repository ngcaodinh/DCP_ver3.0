import { Contract, Wallet } from 'ethers';
import { findDisbursementByRequestId, updateDisbursementByRequestIdWithCondition } from '../models/disbursementModel';
import { getDisbursementExecutorContext, readVerifiedExecutorRequest } from './disbursementExecutorChain.service';
import type { CommitteeDecisionSignatureSelection } from './committeeDecisionSignatureSelection.service';
import { ApplicationError } from '../utils/applicationError';

/** Relay nguyên văn chữ ký người thật vào Executor, rồi mới mở hàng đợi PayOS sau đủ confirmations. */
export async function relayExecutorDisbursementDecision(input: {
  requestId: string; approved: boolean; reasonHash: string; selection: CommitteeDecisionSignatureSelection;
  assertLeaseIsValid: () => Promise<void>; markRecorded: (transactionHash: string | null) => Promise<void>;
}): Promise<'RECORDED' | 'ALREADY_RECORDED' | 'WAITING_SIGNATURES' | 'NEEDS_RESIGN'> {
  const record = await findDisbursementByRequestId(input.requestId);
  if (!record) throw new ApplicationError('Không tìm thấy hồ sơ Executor.', 404, 'NOT_FOUND');
  const context = await getDisbursementExecutorContext();
  const expectedStatus = input.approved ? 2 : 5;

  /** Hoàn tất projection và enqueue idempotent; lỗi enqueue giữ candidate để cycle sau thử lại. */
  const projectDecision = async (hash: string | null, alreadyCompleted = false): Promise<void> => {
    await updateDisbursementByRequestIdWithCondition(record.requestId, { status: 'PENDING' }, { status: input.approved ? 'APPROVED' : 'REJECTED', transactionHash: hash });
    if (input.approved && !alreadyCompleted) {
      // Chỉ khởi tạo dependency thanh toán sau khi chain xác nhận quyết định; tránh vòng import service/worker.
      const { triggerPayosTransferForApprovedDisbursement } = await import('../workers/payosTransferWorker');
      await triggerPayosTransferForApprovedDisbursement(record.requestId);
    }
    if (alreadyCompleted) {
      // Chuỗi đã burn: chỉ đối soát GET và phục hồi Mongo, tuyệt đối không enqueue thêm lệnh chuyển.
      const { synchronizeDisbursementTransferStatusByReferenceId } = await import('./disbursementService');
      await synchronizeDisbursementTransferStatusByReferenceId(record.requestId, true);
      if ((await findDisbursementByRequestId(record.requestId))?.status !== 'COMPLETED') {
        throw new ApplicationError('Chưa phục hồi đủ bằng chứng ngân hàng cho khoản đã burn.', 409, 'PAYOUT_UNVERIFIED');
      }
    }
    await input.markRecorded(hash);
  };
  const chain = await readVerifiedExecutorRequest(record);
  if (chain.status === expectedStatus || (input.approved && chain.status === 4)) {
    await projectDecision(null, chain.status === 4);
    return 'ALREADY_RECORDED';
  }
  if (chain.status !== 1) throw new ApplicationError('Trạng thái Executor không khớp quyết định cần relay.', 409, 'INVALID_STATUS_TRANSITION');
  if (input.selection.status !== 'READY') return input.selection.status;
  const governance = new Contract(await context.contract.committeeGovernance(), ['function committeeEpoch() view returns (uint64)', 'function seatOf(address) view returns (uint8)'], context.provider);
  if ((await governance.committeeEpoch()).toString() !== input.selection.committeeEpoch) return 'NEEDS_RESIGN';
  const privateKey = process.env.COMMITTEE_GOVERNANCE_RELAYER_PRIVATE_KEY?.trim();
  if (!privateKey) throw new ApplicationError('Chưa cấu hình ví trả gas relayer.', 503, 'BLOCKCHAIN_UNAVAILABLE');
  const signer = new Wallet(privateKey, context.provider);
  if (Number(await governance.seatOf(signer.address)) !== 0) throw new ApplicationError('Ví relayer không được giữ ghế Ủy ban.', 503, 'FORBIDDEN');
  const writable = context.contract.connect(signer) as Contract;
  await input.assertLeaseIsValid();
  const transaction = input.approved
    ? await writable.approveViaCommittee(record.onChainRequestId, input.reasonHash, input.selection.signatures)
    : await writable.rejectViaCommittee(record.onChainRequestId, input.reasonHash, input.selection.signatures);
  const receipt = await transaction.wait(context.confirmations);
  if (!receipt || receipt.status !== 1) throw new ApplicationError('Giao dịch quyết định Executor chưa thành công.', 502, 'TRANSACTION_REVERTED');
  const confirmed = await readVerifiedExecutorRequest(record);
  if (confirmed.status !== expectedStatus) throw new ApplicationError('Quyết định Executor chưa đủ xác nhận.', 409, 'CHAIN_UNCONFIRMED');
  await projectDecision(transaction.hash);
  return 'RECORDED';
}
