import { randomBytes, randomUUID } from 'node:crypto';
import { Interface, ZeroAddress, getAddress, id } from 'ethers';
import { findUserById, type AuthUser } from '../models/authModel';
import { requestEmergencyCancellationRecovery, type EmergencyExecutionRecord } from '../models/emergencyExecutionModel';
import { consumeEmergencyCancellationSignature, findEmergencyCancellationSignature, findEmergencyCancellationSignatures, saveEmergencyCancellationSignature, type EmergencyCancellationSignatureRecord } from '../models/emergencyCancellationSignatureModel';
import { ApplicationError } from '../utils/applicationError';
import { EMERGENCY_VAULT_ABI, encodeEmergencyTransaction, ensureEmergencyOperatorRole, getEmergencyReceipt, type EmergencyChainContext, type EmergencyTransactionPayload } from './emergencyChain.service';
import { assertCancellationHeld, buildEmergencyCancellationTypedData, confirmEmergencyCancellation, getCancellationContext, verifyCancellationSignature } from './emergencyCancellation.service';
import { getEmergencyGovernanceWallet } from './emergencyWorkflow.service';
import { getPayosTransferStatusByReferenceId } from './payosService';

const RECOVERY_SIGNATURE_LIFETIME_SECONDS = 3600;

/** Đọc năm ghế, epoch và pause tại cùng block để không ghép roster từ hai nhiệm kỳ. */
async function readRecoveryRoster(context: EmergencyChainContext) {
  const blockTag = await context.provider.getBlockNumber();
  const [seats, epoch, paused] = await Promise.all([
    context.governance.getSeats({ blockTag }), context.governance.committeeEpoch({ blockTag }), context.governance.paused({ blockTag })
  ]);
  const addresses = Array.from(seats[0] as string[], getAddress);
  const roles = Array.from(seats[1] as bigint[], Number);
  if (addresses.length !== 5 || roles.length !== 5 || new Set(addresses).size !== 5 || addresses.includes(ZeroAddress)
    || roles.filter(role => role === 1).length !== 1 || roles.filter(role => role === 2).length !== 4) throw new ApplicationError('Ủy ban chưa đủ năm ghế hợp lệ.', 409, 'SIGNING_UNAVAILABLE');
  return { addresses, roles, epoch: String(epoch), paused: Boolean(paused), blockTag };
}

/** Xác định ghế hiện hành hoặc Regulatory ở ngoài cả năm ghế tại cùng snapshot quyền. */
async function recoverySignerRole(user: AuthUser, context: EmergencyChainContext, roster: Awaited<ReturnType<typeof readRecoveryRoster>>): Promise<'CHAIR' | 'MEMBER' | 'REGULATORY'> {
  const signer = getEmergencyGovernanceWallet(user);
  const index = roster.addresses.indexOf(signer);
  if (index >= 0 && roster.roles[index] === 1 && user.role === 'executive_chair') return 'CHAIR';
  if (index >= 0 && roster.roles[index] === 2 && user.role === 'executive_member') return 'MEMBER';
  if (index === -1 && user.role === 'regulatory' && await context.vault.hasRole(id('REGULATORY_APPROVER_ROLE'), signer, { blockTag: roster.blockTag })) return 'REGULATORY';
  throw new ApplicationError('Ví phải thuộc Ủy ban hiện tại hoặc Regulatory độc lập.', 403, 'FORBIDDEN');
}

/** Chuyển sang recovery dưới khóa hủy đã giữ; không đổi lý do và không mở nhánh sau dispatch. */
export async function startEmergencyRecovery(userId: string, emergencyRequestId: string): Promise<void> {
  const { user, context, execution } = await getCancellationContext(userId, emergencyRequestId);
  if (user.role !== 'admin') throw new ApplicationError('Chỉ vận hành được mở recovery.', 403, 'FORBIDDEN');
  await ensureEmergencyOperatorRole(context, getEmergencyGovernanceWallet(user), 'FINALIZER_ROLE');
  if (!execution.cancellation) throw new ApplicationError('Cần giữ khoản chi và ghi lý do hủy trước.', 409, 'CANCELLATION_UNAVAILABLE');
  if (!execution.cancellation.recoveryRequestedAt && !await requestEmergencyCancellationRecovery(emergencyRequestId, execution.cancellation.reasonHash)) throw new ApplicationError('Trạng thái khoản chi đã đổi. Hãy tải lại.', 409, 'CANCELLATION_UNAVAILABLE');
  await assertCancellationHeld(emergencyRequestId, execution.cancellation.reasonHash, true);
}

/** Đọc trạng thái recovery và kiểm pause riêng Governance; Vault/Executor pause không cản khôi phục. */
async function getRecoveryContext(userId: string, emergencyRequestId: string) {
  const state = await getCancellationContext(userId, emergencyRequestId);
  if (!state.execution.cancellation?.recoveryRequestedAt) throw new ApplicationError('Chưa mở recovery cho hồ sơ.', 409, 'CANCELLATION_UNAVAILABLE');
  const roster = await readRecoveryRoster(state.context);
  if (roster.paused) throw new ApplicationError('Ủy ban đang tạm dừng recovery.', 409, 'CHAIN_PAUSED');
  return { ...state, roster };
}

/** Kiểm lại quyền ở cuối RPC để đổi epoch hoặc pause giữa chừng không cấp calldata/challenge lỗi thời. */
async function assertRecoveryStillCurrent(state: Awaited<ReturnType<typeof getRecoveryContext>>): Promise<void> {
  const current = await readRecoveryRoster(state.context);
  if (current.paused || current.epoch !== state.roster.epoch || current.addresses.join(',') !== state.roster.addresses.join(',')
    || current.roles.join(',') !== state.roster.roles.join(',')) throw new ApplicationError('Ủy ban đã thay đổi hoặc tạm dừng. Cần tải lại và ký lại.', 409, 'SIGNING_REQUEST_INVALID');
  await assertCancellationHeld(state.execution.emergencyRequestId, state.execution.cancellation!.reasonHash, true);
}

/** Cấp challenge riêng cho đủ năm ghế và Regulatory; không dùng deadline cứu sinh đã hết để chặn recovery. */
export async function prepareEmergencyRecoverySignature(userId: string, emergencyRequestId: string): Promise<ReturnType<typeof buildEmergencyCancellationTypedData>> {
  const state = await getRecoveryContext(userId, emergencyRequestId);
  const { user, record, request, context, execution, roster } = state;
  const signerRole = await recoverySignerRole(user, context, roster);
  await assertRecoveryStillCurrent(state);
  const deadline = Math.floor(Date.now() / 1000) + RECOVERY_SIGNATURE_LIFETIME_SECONDS;
  const challenge: EmergencyCancellationSignatureRecord = {
    signingRequestId: randomUUID(), emergencyRequestId, userId, signer: getEmergencyGovernanceWallet(user), signerRole,
    chainId: context.chainId, vaultAddress: context.vaultAddress, requestId: execution.onChainRequestId,
    projectId: record.projectId, amount: String(record.amount), vendorRef: execution.vendorRef, drawnMember: request.drawnMember,
    committeeEpoch: request.committeeEpoch.toString(), recoveryCommitteeEpoch: roster.epoch, reasonHash: execution.cancellation!.reasonHash,
    nonce: BigInt(`0x${randomBytes(32).toString('hex')}`).toString(), deadline: String(deadline), expiresAt: new Date(deadline * 1000), signature: null
  };
  await saveEmergencyCancellationSignature(challenge, true);
  return buildEmergencyCancellationTypedData(challenge);
}

/** So toàn bộ challenge với request cũ và roster recovery mới; loại phiếu từ nhiệm kỳ hoặc ví khác. */
async function assertRecoveryChallenge(challenge: EmergencyCancellationSignatureRecord, state: Awaited<ReturnType<typeof getRecoveryContext>>, user: AuthUser): Promise<void> {
  const { execution, record, request, context, roster } = state;
  if (challenge.emergencyRequestId !== execution.emergencyRequestId || challenge.userId !== user.id
    || challenge.signer !== getEmergencyGovernanceWallet(user) || challenge.chainId !== context.chainId
    || challenge.vaultAddress.toLowerCase() !== context.vaultAddress.toLowerCase() || challenge.requestId !== execution.onChainRequestId
    || challenge.projectId !== record.projectId || challenge.amount !== String(record.amount) || challenge.vendorRef !== execution.vendorRef
    || challenge.drawnMember.toLowerCase() !== request.drawnMember.toLowerCase() || challenge.committeeEpoch !== request.committeeEpoch.toString()
    || challenge.recoveryCommitteeEpoch !== roster.epoch || challenge.reasonHash !== execution.cancellation?.reasonHash
    || challenge.expiresAt.getTime() <= Date.now() || BigInt(challenge.deadline) <= BigInt(Math.floor(Date.now() / 1000))
    || await recoverySignerRole(user, context, roster) !== challenge.signerRole) throw new ApplicationError('Chữ ký recovery không khớp hồ sơ, quyền hoặc nhiệm kỳ.', 409, 'SIGNING_REQUEST_INVALID');
}

/** Xác minh chữ ký recovery thật rồi consume riêng, không nhận chữ ký cancellation thay thế. */
export async function submitEmergencyRecoverySignature(userId: string, emergencyRequestId: string, signingRequestId: string, signature: string): Promise<void> {
  const state = await getRecoveryContext(userId, emergencyRequestId);
  const challenge = await findEmergencyCancellationSignature(signingRequestId, true);
  if (!challenge || challenge.signature) throw new ApplicationError('Challenge recovery không tồn tại hoặc đã dùng.', 409, 'SIGNING_REQUEST_INVALID');
  await assertRecoveryChallenge(challenge, state, state.user);
  if (!await verifyCancellationSignature(challenge, signature, state.context.provider)) throw new ApplicationError('Chữ ký recovery không hợp lệ.', 403, 'INVALID_SIGNATURE');
  await assertRecoveryStillCurrent(state);
  if (!await consumeEmergencyCancellationSignature(signingRequestId, signature, true)) throw new ApplicationError('Challenge recovery hết hạn hoặc đã dùng.', 409, 'SIGNING_REQUEST_INVALID');
}

/** Chỉ cấp giao dịch recovery đủ năm ví hiện tại và một Regulatory độc lập, sau đối soát cùng reference. */
export async function prepareEmergencyRecovery(userId: string, emergencyRequestId: string): Promise<EmergencyTransactionPayload> {
  const state = await getRecoveryContext(userId, emergencyRequestId);
  const { user, context, execution, roster } = state;
  if (user.role !== 'admin') throw new ApplicationError('Chỉ vận hành được gửi recovery.', 403, 'FORBIDDEN');
  await ensureEmergencyOperatorRole(context, getEmergencyGovernanceWallet(user), 'FINALIZER_ROLE');
  const signatures = (await findEmergencyCancellationSignatures(emergencyRequestId, true, roster.epoch)).filter(item => item.reasonHash === execution.cancellation!.reasonHash);
  const committee = roster.addresses.map(address => signatures.find(item => item.signer === address && item.signerRole !== 'REGULATORY'));
  let regulatory: EmergencyCancellationSignatureRecord | undefined;
  for (const candidate of signatures.filter(item => item.signerRole === 'REGULATORY' && !roster.addresses.includes(item.signer))) {
    // Regulatory cũ bị thu hồi quyền không được che mất chữ ký của Regulatory mới hợp lệ.
    if (await context.vault.hasRole(id('REGULATORY_APPROVER_ROLE'), candidate.signer, { blockTag: roster.blockTag })) { regulatory = candidate; break; }
  }
  if (committee.some(item => !item) || !regulatory) throw new ApplicationError('Cần đủ 5/5 Ủy ban và một Regulatory độc lập ký recovery.', 409, 'SIGNATURES_REQUIRED');
  const complete = [...committee, regulatory] as EmergencyCancellationSignatureRecord[];
  if (new Set(complete.map(item => item.signer)).size !== 6) throw new ApplicationError('Các ví recovery phải độc lập.', 409, 'SIGNATURES_REQUIRED');
  await Promise.all(complete.map(async challenge => {
    const signer = await findUserById(challenge.userId);
    if (!signer || signer.accountStatus !== 'ACTIVE' || signer.isSybil) throw new ApplicationError('Tài khoản ký recovery không còn hợp lệ.', 409, 'SIGNING_REQUEST_INVALID');
    await assertRecoveryChallenge(challenge, state, signer);
    if (!await verifyCancellationSignature(challenge, challenge.signature!, context.provider)) throw new ApplicationError('Chữ ký recovery không còn hợp lệ.', 409, 'SIGNING_REQUEST_INVALID');
  }));
  const bank = await getPayosTransferStatusByReferenceId(`CERF-${emergencyRequestId}`);
  if (bank.found) throw new ApplicationError('Ngân hàng đã có lệnh chi; chưa thể recovery.', 409, 'CANCELLATION_UNAVAILABLE');
  await assertRecoveryStillCurrent(state);
  if (!await context.vault.hasRole(id('REGULATORY_APPROVER_ROLE'), regulatory.signer)) throw new ApplicationError('Regulatory đã bị thu hồi quyền; cần ký lại.', 409, 'SIGNING_REQUEST_INVALID');
  if (complete.some(item => item.expiresAt.getTime() <= Date.now())) throw new ApplicationError('Chữ ký recovery đã hết hạn.', 409, 'SIGNING_REQUEST_INVALID');
  const encoded = complete.map(item => ({ signer: item.signer, nonce: item.nonce, deadline: item.deadline, signature: item.signature }));
  return encodeEmergencyTransaction(context, 'recoverApprovedEmergency', [execution.onChainRequestId, execution.cancellation!.reasonHash, encoded.slice(0, 5), encoded[5]]);
}

/** Kiểm event recovery rồi dùng cùng bước đóng của cancellation; event hủy thường không giả làm recovery được. */
export async function confirmEmergencyRecovery(userId: string, emergencyRequestId: string, transactionHash: string): Promise<void> {
  const { context, execution, request } = await getCancellationContext(userId, emergencyRequestId, true);
  if (!execution.cancellation?.recoveryRequestedAt) throw new ApplicationError('Hồ sơ chưa mở recovery.', 409, 'CANCELLATION_UNAVAILABLE');
  const receipt = await getEmergencyReceipt(context, transactionHash);
  const abi = new Interface(EMERGENCY_VAULT_ABI);
  const recovered = receipt.logs.some(log => {
    if (log.address.toLowerCase() !== context.vaultAddress.toLowerCase()) return false;
    try { const event = abi.parseLog(log); return event?.name === 'EmergencyRecovered' && String(event.args.requestId) === execution.onChainRequestId
      && BigInt(event.args.projectId) === request.projectId && String(event.args.vendorRef).toLowerCase() === execution.vendorRef.toLowerCase()
      && String(event.args.reasonHash) === execution.cancellation?.reasonHash; } catch { return false; }
  });
  if (!recovered) throw new ApplicationError('Receipt chưa có recovery khớp hồ sơ.', 409, 'CHAIN_BINDING_MISMATCH');
  await confirmEmergencyCancellation(userId, emergencyRequestId, transactionHash);
}

/** Trả tiến độ của đúng nhiệm kỳ hiện tại; không đếm bốn Member thành một vai đã đủ phiếu. */
export async function getEmergencyRecoveryProgress(context: EmergencyChainContext, execution: EmergencyExecutionRecord) {
  const roster = await readRecoveryRoster(context);
  const signatures = (await findEmergencyCancellationSignatures(execution.emergencyRequestId, true, roster.epoch)).filter(item => item.chainId === context.chainId && item.vaultAddress.toLowerCase() === context.vaultAddress.toLowerCase()
    && item.requestId === execution.onChainRequestId && item.reasonHash === execution.cancellation?.reasonHash);
  const signedCommittee = new Set(signatures.filter(item => item.signerRole !== 'REGULATORY' && roster.addresses.includes(item.signer)).map(item => item.signer));
  const committeeSigners = roster.addresses.filter(address => signedCommittee.has(address));
  let regulatorySigned = false;
  for (const candidate of signatures.filter(item => item.signerRole === 'REGULATORY' && !roster.addresses.includes(item.signer))) {
    if (await context.vault.hasRole(id('REGULATORY_APPROVER_ROLE'), candidate.signer, { blockTag: roster.blockTag })) { regulatorySigned = true; break; }
  }
  return { committeeEpoch: roster.epoch, committeeSigners, regulatorySigned, paused: roster.paused };
}
