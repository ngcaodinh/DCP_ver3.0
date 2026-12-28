import { randomBytes, randomUUID } from 'node:crypto';
import { Contract, TypedDataEncoder, getAddress, verifyTypedData, type TypedDataField } from 'ethers';
import { findUserById } from '../models/authModel';
import { findEmergencyExecution } from '../models/emergencyExecutionModel';
import { consumeEmergencySignature, findEmergencySignatures, findEmergencySigningRequest, saveEmergencySigningRequest, type EmergencySignatureRecord } from '../models/emergencySignatureModel';
import { ApplicationError } from '../utils/applicationError';
import { ensureCerfTimeCriticalWindow } from '../utils/cerfPolicy';
import { encodeEmergencyTransaction, getEmergencyChainContext, readEmergencyChainRequest, type EmergencyTransactionPayload } from './emergencyChain.service';
import { assertEmergencyChainBinding, getAuthorizedEmergencyRecord, getEmergencyGovernanceWallet, resolveEmergencySignerRole } from './emergencyWorkflow.service';
import { ensureEmergencyGdacsQuorum } from './emergencyGdacsException.service';

export const EMERGENCY_APPROVAL_TYPES: Record<string, TypedDataField[]> = {
  EmergencyApproval: [
    { name: 'requestId', type: 'uint256' }, { name: 'projectId', type: 'uint256' },
    { name: 'amount', type: 'uint256' }, { name: 'vendorRef', type: 'bytes32' },
    { name: 'drawnMember', type: 'address' }, { name: 'committeeEpoch', type: 'uint64' },
    { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }
  ]
};

/** Dựng domain và dữ liệu EIP-712 canonical từ challenge lưu tại server. */
export function buildEmergencyTypedData(record: EmergencySignatureRecord) {
  return {
    signingRequestId: record.signingRequestId, signer: record.signer,
    domain: { name: 'EmergencyReserveVault', version: '1', chainId: record.chainId, verifyingContract: record.vaultAddress },
    types: EMERGENCY_APPROVAL_TYPES,
    value: { requestId: record.requestId, projectId: record.projectId, amount: record.amount, vendorRef: record.vendorRef,
      drawnMember: record.drawnMember, committeeEpoch: record.committeeEpoch, nonce: record.nonce, deadline: record.deadline }
  };
}

/** Cấp nonce ngẫu nhiên và deadline không vượt cửa sổ phản hồi của đúng người được bốc. */
export async function prepareEmergencySignature(userId: string, emergencyRequestId: string): Promise<ReturnType<typeof buildEmergencyTypedData>> {
  const { user, record } = await getAuthorizedEmergencyRecord(userId, emergencyRequestId);
  ensureCerfTimeCriticalWindow(record.timeCriticalAt);
  if (record.gdacsException) await ensureEmergencyGdacsQuorum(record);
  const execution = await findEmergencyExecution(emergencyRequestId);
  if (!execution) throw new ApplicationError('Hồ sơ chưa có request on-chain.', 409, 'CONFLICT');
  const context = await getEmergencyChainContext();
  const request = await readEmergencyChainRequest(context, execution.onChainRequestId);
  assertEmergencyChainBinding(context, execution, request, record);
  const signerRole = await resolveEmergencySignerRole(context, request, user);
  const deadline = Math.min(Number(request.memberResponseDeadline), Math.floor(record.timeCriticalAt.getTime() / 1000), Math.floor(Date.now() / 1000) + 3600);
  // Ký dùng giây nguyên; không lưu challenge đã hết hạn sau khi chờ RPC hoặc làm tròn mốc cứu sinh.
  ensureCerfTimeCriticalWindow(record.timeCriticalAt);
  if (deadline <= Math.floor(Date.now() / 1000)) throw new ApplicationError('Cửa sổ ký CERF đã đóng.', 409, 'SIGNING_UNAVAILABLE');
  const signingRecord: EmergencySignatureRecord = {
    signingRequestId: randomUUID(), emergencyRequestId, userId, signer: getEmergencyGovernanceWallet(user), signerRole,
    chainId: context.chainId, vaultAddress: context.vaultAddress, requestId: execution.onChainRequestId,
    projectId: record.projectId, amount: String(record.amount), vendorRef: execution.vendorRef,
    drawnMember: request.drawnMember, committeeEpoch: request.committeeEpoch.toString(),
    nonce: BigInt(`0x${randomBytes(32).toString('hex')}`).toString(), deadline: String(deadline), expiresAt: new Date(deadline * 1000), signature: null
  };
  await saveEmergencySigningRequest(signingRecord);
  return buildEmergencyTypedData(signingRecord);
}

/** Kiểm chữ ký ví thật; cho phép ERC-1271 khi ví tự quản là contract wallet. */
export async function verifyEmergencyWalletSignature(record: EmergencySignatureRecord, signature: string, provider: import('ethers').JsonRpcProvider): Promise<boolean> {
  const payload = buildEmergencyTypedData(record);
  try {
    if (getAddress(verifyTypedData(payload.domain, payload.types, payload.value, signature)) === getAddress(record.signer)) return true;
  } catch { /* Chữ ký contract wallet phải được kiểm bằng ERC-1271 ở bước sau. */ }
  try {
    const wallet = new Contract(record.signer, ['function isValidSignature(bytes32,bytes) view returns (bytes4)'], provider);
    return String(await wallet.isValidSignature(TypedDataEncoder.hash(payload.domain, payload.types, payload.value), signature)).toLowerCase() === '0x1626ba7e';
  } catch { return false; }
}

/** Xác minh lại actor, roster, chain và tuple trước khi CAS lưu chữ ký, chặn phát lại/chuyển payload sang hồ sơ khác. */
export async function submitEmergencySignature(userId: string, emergencyRequestId: string, signingRequestId: string, signature: string): Promise<void> {
  const { user, record } = await getAuthorizedEmergencyRecord(userId, emergencyRequestId);
  ensureCerfTimeCriticalWindow(record.timeCriticalAt);
  if (record.gdacsException) await ensureEmergencyGdacsQuorum(record);
  const challenge = await findEmergencySigningRequest(signingRequestId);
  if (!challenge || challenge.userId !== userId || challenge.emergencyRequestId !== emergencyRequestId || challenge.signature || challenge.expiresAt <= new Date()) throw new ApplicationError('Yêu cầu ký đã hết hạn, đã dùng hoặc không thuộc người dùng.', 409, 'SIGNING_REQUEST_INVALID');
  const context = await getEmergencyChainContext();
  const execution = await findEmergencyExecution(emergencyRequestId);
  if (!execution) throw new ApplicationError('Thiếu liên kết blockchain.', 409, 'CONFLICT');
  const request = await readEmergencyChainRequest(context, execution.onChainRequestId);
  assertEmergencyChainBinding(context, execution, request, record);
  const role = await resolveEmergencySignerRole(context, request, user);
  if (challenge.chainId !== context.chainId || challenge.vaultAddress.toLowerCase() !== context.vaultAddress.toLowerCase() || challenge.requestId !== execution.onChainRequestId || challenge.committeeEpoch !== request.committeeEpoch.toString() || challenge.drawnMember.toLowerCase() !== request.drawnMember.toLowerCase() || role !== challenge.signerRole || getEmergencyGovernanceWallet(user) !== challenge.signer) throw new ApplicationError('Roster hoặc ví đã đổi; cần ký lại.', 409, 'SIGNING_REQUEST_INVALID');
  if (!await verifyEmergencyWalletSignature(challenge, signature, context.provider)) throw new ApplicationError('Chữ ký không thuộc ví đã liên kết.', 403, 'INVALID_SIGNATURE');
  ensureCerfTimeCriticalWindow(record.timeCriticalAt);
  if (!await consumeEmergencySignature(signingRequestId, signature)) throw new ApplicationError('Yêu cầu ký đã được dùng.', 409, 'SIGNING_REQUEST_INVALID');
}

/** Gom đúng ba vai, kiểm lại ví và epoch trước khi trả calldata để bất kỳ ví nào trả gas relay. */
export async function prepareEmergencyApproval(userId: string, emergencyRequestId: string): Promise<EmergencyTransactionPayload> {
  const { record } = await getAuthorizedEmergencyRecord(userId, emergencyRequestId);
  ensureCerfTimeCriticalWindow(record.timeCriticalAt);
  if (record.gdacsException) await ensureEmergencyGdacsQuorum(record);
  const execution = await findEmergencyExecution(emergencyRequestId);
  if (!execution) throw new ApplicationError('Thiếu liên kết blockchain.', 409, 'CONFLICT');
  const context = await getEmergencyChainContext();
  const request = await readEmergencyChainRequest(context, execution.onChainRequestId);
  assertEmergencyChainBinding(context, execution, request, record);
  const signatures = await findEmergencySignatures(emergencyRequestId);
  const valid = signatures.filter(item => item.chainId === context.chainId && item.vaultAddress.toLowerCase() === context.vaultAddress.toLowerCase() && item.requestId === execution.onChainRequestId && item.committeeEpoch === request.committeeEpoch.toString() && item.drawnMember.toLowerCase() === request.drawnMember.toLowerCase());
  const selected = ['CHAIR', 'MEMBER', 'REGULATORY'].map(role => valid.find(item => item.signerRole === role));
  if (selected.some(item => !item) || new Set(selected.map(item => item?.signer.toLowerCase())).size !== 3) throw new ApplicationError('Chưa đủ ba chữ ký độc lập còn hiệu lực.', 409, 'SIGNATURES_REQUIRED');
  const complete = selected as EmergencySignatureRecord[];
  await Promise.all(complete.map(async item => {
    const signerUser = await findUserById(item.userId);
    if (!signerUser || signerUser.accountStatus !== 'ACTIVE' || signerUser.isSybil || getEmergencyGovernanceWallet(signerUser) !== item.signer || await resolveEmergencySignerRole(context, request, signerUser) !== item.signerRole) throw new ApplicationError('Người ký đã thay đổi quyền hoặc ví.', 409, 'SIGNING_REQUEST_INVALID');
  }));
  // Không trả giao dịch relay đã lỗi thời sau các lượt kiểm quyền và RPC song song.
  ensureCerfTimeCriticalWindow(record.timeCriticalAt);
  if (complete.some(item => item.expiresAt.getTime() <= Date.now() || BigInt(item.deadline) <= BigInt(Math.floor(Date.now() / 1000)))) throw new ApplicationError('Chữ ký đã hết hạn; cần ký lại trước khi gửi duyệt.', 409, 'SIGNING_REQUEST_INVALID');
  return encodeEmergencyTransaction(context, 'approveEmergency', [execution.onChainRequestId, ...complete.map(item => ({ signer: item.signer, nonce: item.nonce, deadline: item.deadline, signature: item.signature }))]);
}
