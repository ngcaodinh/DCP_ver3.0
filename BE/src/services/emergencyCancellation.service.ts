import { randomBytes, randomUUID } from 'node:crypto';
import { Contract, Interface, TypedDataEncoder, getAddress, id, verifyTypedData, type TypedDataField } from 'ethers';
import { findUserById } from '../models/authModel';
import { markEmergencyDisbursementCancelled } from '../models/emergencyDisbursementModel';
import { claimEmergencyCancellation, confirmEmergencyCancellationRecord, findEmergencyExecution, type EmergencyExecutionRecord } from '../models/emergencyExecutionModel';
import { consumeEmergencyCancellationSignature, findEmergencyCancellationSignature, findEmergencyCancellationSignatures, saveEmergencyCancellationSignature, type EmergencyCancellationSignatureRecord } from '../models/emergencyCancellationSignatureModel';
import { ApplicationError } from '../utils/applicationError';
import { EMERGENCY_VAULT_ABI, encodeEmergencyTransaction, ensureEmergencyOperatorRole, getEmergencyChainContext, getEmergencyReceipt, readEmergencyChainRequest } from './emergencyChain.service';
import { assertEmergencyChainBinding, getAuthorizedEmergencyRecord, getEmergencyGovernanceWallet } from './emergencyWorkflow.service';
import { getPayosTransferStatusByReferenceId } from './payosService';

const SIGNATURE_LIFETIME_SECONDS = 3600;
const SIGNER_ROLES = ['CHAIR', 'MEMBER', 'REGULATORY'] as const;
export const EMERGENCY_CANCELLATION_TYPES = { EmergencyCancellation: [
  { name: 'requestId', type: 'uint256' }, { name: 'projectId', type: 'uint256' },
  { name: 'amount', type: 'uint256' }, { name: 'vendorRef', type: 'bytes32' },
  { name: 'drawnMember', type: 'address' }, { name: 'committeeEpoch', type: 'uint64' },
  { name: 'reasonHash', type: 'bytes32' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }
] };
export const EMERGENCY_RECOVERY_TYPES = { EmergencyRecovery: [
  { name: 'requestId', type: 'uint256' }, { name: 'projectId', type: 'uint256' },
  { name: 'amount', type: 'uint256' }, { name: 'vendorRef', type: 'bytes32' },
  { name: 'drawnMember', type: 'address' }, { name: 'approvalCommitteeEpoch', type: 'uint64' },
  { name: 'recoveryCommitteeEpoch', type: 'uint64' }, { name: 'reasonHash', type: 'bytes32' },
  { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }
] };

/** Chặn mọi nhánh hủy sau claim, kể cả FAILED hoặc chưa tìm thấy transfer ở ngân hàng. */
function assertNeverDispatched(execution: EmergencyExecutionRecord): void {
  if (execution.payoutStartedAt || execution.payoutStatus !== 'NOT_STARTED' || execution.providerTransactionId || execution.finalizedTransactionHash) {
    throw new ApplicationError('Khoản chi đã được gửi hoặc đang đối soát; chưa có chứng cứ ngân hàng để hủy an toàn.', 409, 'CANCELLATION_UNAVAILABLE');
  }
}

/** Đọc đúng tuple và ba ví gốc từ receipt; không thay người ký bằng roster mới khi hủy. */
export async function getCancellationContext(userId: string, emergencyRequestId: string, allowCancelled = false) {
  const { user, record } = await getAuthorizedEmergencyRecord(userId, emergencyRequestId);
  const execution = await findEmergencyExecution(emergencyRequestId);
  if (!execution?.approvalTransactionHash) throw new ApplicationError('Hồ sơ chưa được duyệt trên chuỗi.', 409, 'APPROVAL_REQUIRED');
  assertNeverDispatched(execution);
  const context = await getEmergencyChainContext();
  const request = await readEmergencyChainRequest(context, execution.onChainRequestId);
  assertEmergencyChainBinding(context, execution, request, record);
  if (request.executed || (!allowCancelled && (!request.approved || request.expired || execution.cancelledTransactionHash))) throw new ApplicationError('Hồ sơ không còn mở hủy.', 409, 'CANCELLATION_UNAVAILABLE');
  const receipt = await getEmergencyReceipt(context, execution.approvalTransactionHash);
  const abi = new Interface(EMERGENCY_VAULT_ABI);
  const approved = receipt.logs.flatMap(log => {
    if (log.address.toLowerCase() !== context.vaultAddress.toLowerCase()) return [];
    try { const event = abi.parseLog(log); return event?.name === 'EmergencyApproved'
      && String(event.args.requestId) === execution.onChainRequestId && String(event.args.projectId) === record.projectId
      && BigInt(event.args.amount) === BigInt(record.amount) && String(event.args.vendorRef).toLowerCase() === execution.vendorRef.toLowerCase() ? [event] : []; }
    catch { return []; }
  });
  if (approved.length !== 1) throw new ApplicationError('Không có receipt duyệt khớp hồ sơ.', 409, 'CHAIN_BINDING_MISMATCH');
  const signers = [approved[0].args.chairSigner, approved[0].args.drawnMemberSigner, approved[0].args.regulatorySigner].map(value => getAddress(String(value)));
  if (new Set(signers).size !== 3 || signers[1] !== getAddress(request.drawnMember)) throw new ApplicationError('Ba ví phê duyệt không độc lập hoặc sai thành viên.', 409, 'CHAIN_BINDING_MISMATCH');
  return { user, record, execution, context, request, signers };
}

/** Kiểm trạng thái lưu mới nhất sau RPC, giữ khóa hủy ngay cả khi provider chưa phản hồi. */
export async function assertCancellationHeld(emergencyRequestId: string, reasonHash: string, recovery = false): Promise<void> {
  const latest = await findEmergencyExecution(emergencyRequestId);
  if (!latest || latest.cancellation?.reasonHash !== reasonHash || latest.cancelledTransactionHash
    || Boolean(latest.cancellation?.recoveryRequestedAt) !== recovery) throw new ApplicationError('Ý định hủy không còn hợp lệ hoặc đã chuyển sang recovery.', 409, 'CANCELLATION_UNAVAILABLE');
  assertNeverDispatched(latest);
}

/** Khóa trước dispatch; RPC hoặc chữ ký hết hạn không mở lại worker trong lúc chờ hủy. */
export async function startEmergencyCancellation(userId: string, emergencyRequestId: string, reason: string): Promise<void> {
  if (reason !== reason.trim() || reason.length < 20 || reason.length > 1000) throw new ApplicationError('Lý do hủy cần từ 20 đến 1.000 ký tự.', 400, 'VALIDATION_ERROR');
  const { user, execution, context } = await getCancellationContext(userId, emergencyRequestId);
  if (user.role !== 'admin') throw new ApplicationError('Chỉ quản trị vận hành được mở yêu cầu hủy.', 403, 'FORBIDDEN');
  await ensureEmergencyOperatorRole(context, getEmergencyGovernanceWallet(user), 'FINALIZER_ROLE');
  const reasonHash = id(JSON.stringify(['DCP:CERF:CANCELLATION:V1', emergencyRequestId, execution.chainId, execution.vaultAddress.toLowerCase(), execution.onChainRequestId, reason]));
  if (execution.cancellation) {
    if (execution.cancellation.reasonHash !== reasonHash) throw new ApplicationError('Lý do hủy đã cố định; không thể thay đổi.', 409, 'CONFLICT');
  } else if (!await claimEmergencyCancellation(emergencyRequestId, { reason, reasonHash, requestedBy: userId, requestedAt: new Date() })) {
    throw new ApplicationError('Worker đã nhận khoản chi hoặc yêu cầu hủy khác đã mở. Hãy tải lại hồ sơ.', 409, 'CANCELLATION_UNAVAILABLE');
  }
  await assertCancellationHeld(emergencyRequestId, reasonHash);
}

/** Dựng EIP-712 theo loại challenge trong collection riêng, giữ cả epoch duyệt cũ và epoch recovery hiện tại. */
export function buildEmergencyCancellationTypedData(record: EmergencyCancellationSignatureRecord) {
  const recovery = record.recoveryCommitteeEpoch !== undefined;
  const epochs: Record<string, string> = recovery
    ? { approvalCommitteeEpoch: record.committeeEpoch, recoveryCommitteeEpoch: record.recoveryCommitteeEpoch! }
    : { committeeEpoch: record.committeeEpoch };
  return { signingRequestId: record.signingRequestId, signer: record.signer,
    domain: { name: 'EmergencyReserveVault', version: '1', chainId: record.chainId, verifyingContract: record.vaultAddress },
    types: (recovery ? EMERGENCY_RECOVERY_TYPES : EMERGENCY_CANCELLATION_TYPES) as Record<string, TypedDataField[]>,
    value: { requestId: record.requestId, projectId: record.projectId, amount: record.amount, vendorRef: record.vendorRef,
      drawnMember: record.drawnMember, ...epochs, reasonHash: record.reasonHash, nonce: record.nonce, deadline: record.deadline } };
}

/** So khớp challenge với toàn bộ dữ liệu hiện tại; không dùng hạn cứu sinh để chặn hủy nghĩa vụ cũ. */
function assertCancellationChallenge(challenge: EmergencyCancellationSignatureRecord, state: Awaited<ReturnType<typeof getCancellationContext>>): void {
  const { execution, record, context, request, signers, user } = state;
  const roleIndex = SIGNER_ROLES.indexOf(challenge.signerRole);
  if (challenge.emergencyRequestId !== execution.emergencyRequestId || challenge.userId !== user.id
    || challenge.chainId !== context.chainId || challenge.vaultAddress.toLowerCase() !== context.vaultAddress.toLowerCase()
    || challenge.requestId !== execution.onChainRequestId || challenge.projectId !== record.projectId || challenge.amount !== String(record.amount)
    || challenge.vendorRef.toLowerCase() !== execution.vendorRef.toLowerCase() || challenge.drawnMember.toLowerCase() !== request.drawnMember.toLowerCase()
    || challenge.committeeEpoch !== request.committeeEpoch.toString() || challenge.reasonHash !== execution.cancellation?.reasonHash
    || roleIndex < 0 || challenge.signer !== signers[roleIndex] || getEmergencyGovernanceWallet(user) !== challenge.signer
    || challenge.expiresAt.getTime() <= Date.now() || BigInt(challenge.deadline) <= BigInt(Math.floor(Date.now() / 1000))) {
    throw new ApplicationError('Chữ ký hủy đã hết hạn hoặc không khớp hồ sơ/ví.', 409, 'SIGNING_REQUEST_INVALID');
  }
}

/** Chỉ ba ví đã duyệt nhận challenge hủy mới; không yêu cầu họ vẫn giữ ghế on-chain cũ. */
export async function prepareEmergencyCancellationSignature(userId: string, emergencyRequestId: string) {
  const state = await getCancellationContext(userId, emergencyRequestId);
  const { user, record, execution, context, request, signers } = state;
  if (!execution.cancellation) throw new ApplicationError('Chưa mở yêu cầu hủy.', 409, 'CANCELLATION_UNAVAILABLE');
  const signer = getEmergencyGovernanceWallet(user);
  const index = signers.indexOf(signer);
  if (index < 0) throw new ApplicationError('Chỉ ví đã duyệt khoản chi được ký hủy.', 403, 'FORBIDDEN');
  const deadline = Math.floor(Date.now() / 1000) + SIGNATURE_LIFETIME_SECONDS;
  const challenge: EmergencyCancellationSignatureRecord = {
    signingRequestId: randomUUID(), emergencyRequestId, userId, signer, signerRole: SIGNER_ROLES[index],
    chainId: context.chainId, vaultAddress: context.vaultAddress, requestId: execution.onChainRequestId,
    projectId: record.projectId, amount: String(record.amount), vendorRef: execution.vendorRef, drawnMember: request.drawnMember,
    committeeEpoch: request.committeeEpoch.toString(), reasonHash: execution.cancellation.reasonHash,
    nonce: BigInt(`0x${randomBytes(32).toString('hex')}`).toString(), deadline: String(deadline), expiresAt: new Date(deadline * 1000), signature: null
  };
  await assertCancellationHeld(emergencyRequestId, challenge.reasonHash);
  await saveEmergencyCancellationSignature(challenge);
  return buildEmergencyCancellationTypedData(challenge);
}

/** Xác minh chữ ký EOA hoặc ERC-1271 trên payload hủy; chữ ký approval không thể dùng lại. */
export async function verifyCancellationSignature(challenge: EmergencyCancellationSignatureRecord, signature: string, provider: import('ethers').JsonRpcProvider): Promise<boolean> {
  const payload = buildEmergencyCancellationTypedData(challenge);
  try { if (getAddress(verifyTypedData(payload.domain, payload.types, payload.value, signature)) === challenge.signer) return true; }
  catch { /* Ví hợp đồng được kiểm bằng ERC-1271 bên dưới. */ }
  try {
    const wallet = new Contract(challenge.signer, ['function isValidSignature(bytes32,bytes) view returns (bytes4)'], provider);
    return String(await wallet.isValidSignature(TypedDataEncoder.hash(payload.domain, payload.types, payload.value), signature)).toLowerCase() === '0x1626ba7e';
  } catch { return false; }
}

/** Xác minh chủ challenge, payload và chữ ký rồi CAS tiêu thụ sau lần đọc khóa mới nhất. */
export async function submitEmergencyCancellationSignature(userId: string, emergencyRequestId: string, signingRequestId: string, signature: string): Promise<void> {
  const state = await getCancellationContext(userId, emergencyRequestId);
  const challenge = await findEmergencyCancellationSignature(signingRequestId);
  if (!challenge || challenge.signature) throw new ApplicationError('Challenge hủy không tồn tại hoặc đã dùng.', 409, 'SIGNING_REQUEST_INVALID');
  assertCancellationChallenge(challenge, state);
  if (!await verifyCancellationSignature(challenge, signature, state.context.provider)) throw new ApplicationError('Chữ ký hủy không hợp lệ.', 403, 'INVALID_SIGNATURE');
  await assertCancellationHeld(emergencyRequestId, challenge.reasonHash);
  if (!await consumeEmergencyCancellationSignature(signingRequestId, signature)) throw new ApplicationError('Challenge hủy đã dùng hoặc hết hạn.', 409, 'SIGNING_REQUEST_INVALID');
}

/** Chỉ cấp calldata hủy khi giữ khóa trước dispatch và đủ ba chữ ký gốc, không suy diễn FAILED là an toàn. */
export async function prepareEmergencyCancellation(userId: string, emergencyRequestId: string) {
  const state = await getCancellationContext(userId, emergencyRequestId);
  const { user, execution, context, signers } = state;
  if (user.role !== 'admin') throw new ApplicationError('Chỉ vận hành được gửi giao dịch hủy.', 403, 'FORBIDDEN');
  await ensureEmergencyOperatorRole(context, getEmergencyGovernanceWallet(user), 'FINALIZER_ROLE');
  if (!execution.cancellation) throw new ApplicationError('Chưa giữ khóa hủy.', 409, 'CANCELLATION_UNAVAILABLE');
  const signatures = await findEmergencyCancellationSignatures(emergencyRequestId);
  const selected = signers.map(signer => signatures.find(item => item.signer === signer));
  if (selected.some(item => !item)) throw new ApplicationError('Cần đủ ba chữ ký hủy còn hạn.', 409, 'SIGNATURES_REQUIRED');
  const complete = selected as EmergencyCancellationSignatureRecord[];
  await Promise.all(complete.map(async challenge => {
    const signerUser = await findUserById(challenge.userId);
    if (!signerUser || signerUser.accountStatus !== 'ACTIVE' || signerUser.isSybil) throw new ApplicationError('Tài khoản người ký không còn hợp lệ.', 409, 'SIGNING_REQUEST_INVALID');
    assertCancellationChallenge(challenge, { ...state, user: signerUser });
    if (!await verifyCancellationSignature(challenge, challenge.signature!, context.provider)) throw new ApplicationError('Chữ ký hủy không còn hợp lệ.', 409, 'SIGNING_REQUEST_INVALID');
  }));
  // GET chỉ phát hiện bất thường; điều kiện an toàn là khóa CAS trước dispatch, không phải not-found.
  const bank = await getPayosTransferStatusByReferenceId(`CERF-${emergencyRequestId}`);
  if (bank.found) throw new ApplicationError('Ngân hàng đã có lệnh chi; phải đối soát trước khi hủy.', 409, 'CANCELLATION_UNAVAILABLE');
  await assertCancellationHeld(emergencyRequestId, execution.cancellation.reasonHash);
  if (complete.some(item => item.expiresAt.getTime() <= Date.now())) throw new ApplicationError('Chữ ký hủy đã hết hạn.', 409, 'SIGNING_REQUEST_INVALID');
  return encodeEmergencyTransaction(context, 'cancelApprovedEmergency', [execution.onChainRequestId, execution.cancellation.reasonHash,
    ...complete.map(item => ({ signer: item.signer, nonce: item.nonce, deadline: item.deadline, signature: item.signature }))]);
}

/** Chỉ đóng hồ sơ sau event đúng lý do và trạng thái đã hủy tại chain đủ xác nhận. */
export async function confirmEmergencyCancellation(userId: string, emergencyRequestId: string, transactionHash: string): Promise<void> {
  const { execution, context, request } = await getCancellationContext(userId, emergencyRequestId, true);
  if (!execution.cancellation || !request.expired || request.approved) throw new ApplicationError('Chưa xác nhận hủy trên chuỗi.', 409, 'CHAIN_UNCONFIRMED');
  const receipt = await getEmergencyReceipt(context, transactionHash);
  const abi = new Interface(EMERGENCY_VAULT_ABI);
  const matches = receipt.logs.some(log => {
    if (log.address.toLowerCase() !== context.vaultAddress.toLowerCase()) return false;
    try { const event = abi.parseLog(log); return event?.name === 'EmergencyCancelled' && String(event.args.requestId) === execution.onChainRequestId
      && BigInt(event.args.projectId) === request.projectId && String(event.args.vendorRef).toLowerCase() === execution.vendorRef.toLowerCase()
      && String(event.args.reasonHash) === execution.cancellation?.reasonHash; } catch { return false; }
  });
  if (!matches) throw new ApplicationError('Receipt hủy không khớp hồ sơ và lý do.', 409, 'CHAIN_BINDING_MISMATCH');
  if (!await confirmEmergencyCancellationRecord(emergencyRequestId, execution.cancellation.reasonHash, transactionHash)) throw new ApplicationError('Trạng thái đối soát đã đổi; chưa thể đóng hồ sơ.', 409, 'CANCELLATION_UNAVAILABLE');
  await markEmergencyDisbursementCancelled(emergencyRequestId);
}
