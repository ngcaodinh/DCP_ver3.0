import { Interface, getAddress, isAddress } from 'ethers';
import type { CommitteeVoteSignaturePayload } from '../utils/committeeGovernanceSigner';
import type { ProjectAction, ProjectDecision, ProjectDecisionDetail, ProjectTransaction } from './projectControlApi';

const VOTE_FIELDS = [['kind', 'uint8'], ['subjectId', 'bytes32'], ['approved', 'bool'], ['reasonHash', 'bytes32'], ['committeeEpoch', 'uint64'], ['nonce', 'uint256'], ['deadline', 'uint256']] as const;
const SIGNATURE_TUPLE = '(address signer,uint256 nonce,uint256 deadline,bytes signature)[]';
const TRANSACTION_ABI = new Interface([
  `function freezeProject(uint256,bytes32,${SIGNATURE_TUPLE})`, `function unfreezeProject(uint256,bytes32,${SIGNATURE_TUPLE})`,
  `function closeProject(uint256,bytes32,${SIGNATURE_TUPLE})`, `function clearEvidenceLock(uint256,uint256,bytes32,${SIGNATURE_TUPLE})`,
  `function slashAuditor(address,uint256,string,bytes32,${SIGNATURE_TUPLE})`
]);
const METHODS: Record<ProjectAction, string> = { FREEZE: 'freezeProject', UNFREEZE: 'unfreezeProject', CLOSE_PROJECT: 'closeProject', CLEAR_EVIDENCE: 'clearEvidenceLock', SLASH_AUDITOR: 'slashAuditor' };

/** Kiểm deployment đã hiển thị trước mọi lời gọi mở ví. */
function assertDeployment(chainId: number, address: string, decision: ProjectDecision): void {
  if (!Number.isSafeInteger(chainId) || chainId <= 0 || chainId !== decision.chainId || !isAddress(address)
    || !isAddress(decision.executorAddress) || getAddress(address) !== getAddress(decision.executorAddress)) throw new Error('Payload không khớp mạng hoặc hợp đồng của đề xuất.');
}

/** Kiểm số nguyên EIP-712 bằng chuỗi để không làm tròn nonce hoặc epoch lớn. */
function isUint(value: unknown, bits: number): boolean {
  return typeof value === 'string' && /^\d+$/.test(value) && value.length <= 78 && BigInt(value) < 2n ** BigInt(bits);
}

/** Ràng buộc phiếu với hồ sơ/quorum đang xem, không ký schema hoặc domain tùy ý từ response. */
export function assertProjectDecisionSignaturePayload(payload: CommitteeVoteSignaturePayload, detail: ProjectDecisionDetail): void {
  const { decision, requiredSignatures, actionable } = detail;
  assertDeployment(payload.domain.chainId, payload.domain.verifyingContract, decision);
  const fields = payload.types.Vote;
  const expectedKind = decision.action === 'CLEAR_EVIDENCE' && requiredSignatures === 3 ? 0 : 1;
  if (!actionable || decision.confirmedTransactionHash || ![3, 5].includes(requiredSignatures ?? 0)
    || (decision.action !== 'CLEAR_EVIDENCE' && requiredSignatures !== 5)
    || payload.domain.name !== 'DisbursementExecutor' || payload.domain.version !== '1' || Object.keys(payload.domain).length !== 4
    || !payload.signer || !isAddress(payload.signer) || !payload.signingRequestId
    || Object.keys(payload.types).length !== 1 || fields?.length !== VOTE_FIELDS.length
    || VOTE_FIELDS.some(([name, type], index) => fields[index].name !== name || fields[index].type !== type)
    || Object.keys(payload.value).length !== VOTE_FIELDS.length || payload.value.kind !== expectedKind || payload.value.approved !== true
    || !/^0x[\da-fA-F]{64}$/.test(payload.value.reasonHash) || payload.value.reasonHash.toLowerCase() !== decision.reasonHash.toLowerCase()
    || !/^0x[\da-fA-F]{64}$/.test(payload.value.subjectId) || payload.value.subjectId.toLowerCase() !== decision.subjectId.toLowerCase()) {
    throw new Error('Payload ký không khớp hồ sơ đang xem.');
  }
  const now = Math.floor(Date.now() / 1000);
  if (!isUint(payload.value.committeeEpoch, 64) || !isUint(payload.value.nonce, 256) || !isUint(payload.value.deadline, 256)
    || BigInt(payload.value.deadline) <= BigInt(now) || BigInt(payload.value.deadline) > BigInt(now + 3600)) throw new Error('Nonce, epoch hoặc hạn ký của đề xuất không hợp lệ.');
}

/** Giải mã calldata và đối chiếu đầy đủ hành động/đối tượng trước khi người dùng trả gas. */
export function assertProjectDecisionTransactionPayload(payload: ProjectTransaction, decision: ProjectDecision): void {
  assertDeployment(payload.chainId, payload.to, decision);
  if (payload.value !== '0' || decision.confirmedTransactionHash) throw new Error('Đề xuất đã xác nhận hoặc giao dịch yêu cầu gửi native token.');
  let transaction;
  try { transaction = TRANSACTION_ABI.parseTransaction({ data: payload.data }); }
  catch { throw new Error('Dữ liệu giao dịch quyết định không hợp lệ.'); }
  if (!transaction || transaction.name !== METHODS[decision.action]) throw new Error('Giao dịch không khớp thao tác của đề xuất.');
  const args = transaction.args;
  const matches = decision.action === 'SLASH_AUDITOR'
    ? Boolean(decision.penalty && getAddress(args[0]) === getAddress(decision.penalty.staker) && String(args[1]) === decision.penalty.amount
      && args[2] === decision.penalty.reasonCode && String(args[3]).toLowerCase() === decision.reasonHash.toLowerCase())
    : String(args[0]) === decision.projectId && (decision.action === 'CLEAR_EVIDENCE'
      ? decision.lockId !== null && String(args[1]) === decision.lockId && String(args[2]).toLowerCase() === decision.reasonHash.toLowerCase()
      : String(args[1]).toLowerCase() === decision.reasonHash.toLowerCase());
  if (!matches) throw new Error('Giao dịch không khớp dự án, chứng từ hoặc khoản phạt đang xem.');
  if (TRANSACTION_ABI.encodeFunctionData(transaction.fragment, args).toLowerCase() !== payload.data.toLowerCase()) throw new Error('Dữ liệu giao dịch có phần dư hoặc mã hóa không chuẩn.');
}
