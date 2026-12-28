import { Interface, ZeroAddress, getAddress, id, isAddress } from 'ethers';
import { findUserById, type AuthUser } from '../models/authModel';
import { findEmergencyDisbursementById, type EmergencyDisbursementRecord } from '../models/emergencyDisbursementModel';
import { bindEmergencyExecution, findEmergencyExecution, updateEmergencyExecution, type EmergencyExecutionRecord } from '../models/emergencyExecutionModel';
import { findEmergencyVendorById } from '../models/emergencyVendorModel';
import { ApplicationError } from '../utils/applicationError';
import { emergencyVendorCommitment } from '../utils/emergencyEvidenceCommitment';
import { ensureEmergencyDisasterEligibility } from './emergencyDisbursement.service';
import { ensureCerfTimeCriticalWindow } from '../utils/cerfPolicy';
import { EMERGENCY_VAULT_ABI, encodeEmergencyTransaction, ensureEmergencyBudget, ensureEmergencyChainUnpaused, ensureEmergencyOperatorRole, getEmergencyChainContext, getEmergencyReceipt, readEmergencyChainRequest, type EmergencyChainContext, type EmergencyChainRequest, type EmergencyTransactionPayload } from './emergencyChain.service';

const REVIEW_ROLES = ['admin', 'executive_chair', 'executive_member', 'regulatory'];

/** Kiểm ownership hoặc vai giám sát hiện tại, không tin role cũ trong JWT để mở hồ sơ nhạy cảm. */
export async function getAuthorizedEmergencyRecord(userId: string, emergencyRequestId: string): Promise<{ user: AuthUser; record: EmergencyDisbursementRecord }> {
  const [user, record] = await Promise.all([findUserById(userId), findEmergencyDisbursementById(emergencyRequestId)]);
  if (!user || user.accountStatus !== 'ACTIVE' || user.isSybil) throw new ApplicationError('Phiên người dùng không còn hiệu lực.', 403, 'FORBIDDEN');
  if (!record) throw new ApplicationError('Không tìm thấy hồ sơ CERF.', 404, 'NOT_FOUND');
  if (record.createdBy !== userId && !REVIEW_ROLES.includes(user.role)) throw new ApplicationError('Không có quyền xem hồ sơ CERF.', 403, 'FORBIDDEN');
  return { user, record };
}

/** Bắt buộc dùng ví MetaMask tự quản đã liên kết; không fallback sang ví thông minh từ Google. */
export function getEmergencyGovernanceWallet(user: AuthUser): string {
  if (!user.governanceWalletAddress || !isAddress(user.governanceWalletAddress)) throw new ApplicationError('Cần đăng nhập bằng ví MetaMask quản trị đã liên kết.', 403, 'GOVERNANCE_WALLET_REQUIRED');
  return getAddress(user.governanceWalletAddress);
}

/** Commitment gắn tài khoản whitelist với hồ sơ để không đổi người nhận sau khi ba người đã ký. */
export async function computeEmergencyVendorReference(record: EmergencyDisbursementRecord): Promise<string> {
  const vendor = await findEmergencyVendorById(record.vendorId);
  if (!vendor) throw new ApplicationError('Không tìm thấy nhà cung cấp.', 409, 'VENDOR_NOT_FOUND');
  return emergencyVendorCommitment(record.emergencyRequestId, vendor);
}

/** Đối chiếu toàn bộ tuple đã ký với hồ sơ và chain đang cấu hình trước khi hiển thị hoặc chi tiền. */
export function assertEmergencyChainBinding(context: EmergencyChainContext, execution: EmergencyExecutionRecord, request: EmergencyChainRequest, record: EmergencyDisbursementRecord): void {
  if (context.chainId !== execution.chainId || context.vaultAddress.toLowerCase() !== execution.vaultAddress.toLowerCase() || !request.exists || request.projectId.toString() !== record.projectId || request.amount !== BigInt(record.amount) || request.vendorRef.toLowerCase() !== execution.vendorRef.toLowerCase()) {
    throw new ApplicationError('Hồ sơ CERF không khớp request trên blockchain.', 409, 'CHAIN_BINDING_MISMATCH');
  }
}

/** Dựng giao dịch tạo request cho ví vận hành được cấp role; chưa thay đổi trạng thái tiền trong database. */
export async function prepareEmergencyCreation(userId: string, emergencyRequestId: string): Promise<EmergencyTransactionPayload> {
  const { user, record } = await getAuthorizedEmergencyRecord(userId, emergencyRequestId);
  if (user.role !== 'admin') throw new ApplicationError('Chỉ quản trị vận hành được đưa hồ sơ lên Vault.', 403, 'FORBIDDEN');
  if (await findEmergencyExecution(emergencyRequestId)) throw new ApplicationError('Hồ sơ đã có request on-chain.', 409, 'CONFLICT');
  ensureCerfTimeCriticalWindow(record.timeCriticalAt);
  await ensureEmergencyDisasterEligibility(record);
  const context = await getEmergencyChainContext();
  await ensureEmergencyOperatorRole(context, getEmergencyGovernanceWallet(user), 'REQUEST_CREATOR_ROLE');
  await ensureEmergencyBudget(record.projectId, record.amount);
  const vendorRef = await computeEmergencyVendorReference(record);
  // RPC và đọc vendor có thể hoàn tất sau mốc cứu sinh; không cấp calldata mới khi cửa sổ đã đóng.
  ensureCerfTimeCriticalWindow(record.timeCriticalAt);
  return encodeEmergencyTransaction(context, 'createEmergencyRequest', [record.projectId, record.amount, vendorRef]);
}

/** Gắn receipt tạo/duyệt/chốt vào hồ sơ sau khi xác minh đúng event và đủ xác nhận. */
export async function confirmEmergencyTransaction(userId: string, emergencyRequestId: string, transactionHash: string, stage: 'CREATE' | 'APPROVE' | 'FINALIZE' | 'DRAW' | 'RESCHEDULE' | 'EXPIRE'): Promise<void> {
  const { record } = await getAuthorizedEmergencyRecord(userId, emergencyRequestId);
  const context = await getEmergencyChainContext();
  const receipt = await getEmergencyReceipt(context, transactionHash);
  if (stage === 'DRAW' || stage === 'RESCHEDULE' || stage === 'EXPIRE') {
    const execution = await findEmergencyExecution(emergencyRequestId);
    if (!execution) throw new ApplicationError('Cần xác nhận request tạo trước.', 409, 'CONFLICT');
    assertEmergencyChainBinding(context, execution, await readEmergencyChainRequest(context, execution.onChainRequestId), record);
    const expectedName = { DRAW: 'MemberDrawn', RESCHEDULE: 'DrawRescheduled', EXPIRE: 'EmergencyRequestExpired' }[stage];
    const abi = new Interface(EMERGENCY_VAULT_ABI);
    const matched = receipt.logs.some(log => {
      if (log.address.toLowerCase() !== context.vaultAddress.toLowerCase()) return false;
      try { const event = abi.parseLog(log); return event?.name === expectedName && String(event.args.requestId) === execution.onChainRequestId; }
      catch { return false; }
    });
    if (!matched) throw new ApplicationError('Receipt không có bước bốc/hết hạn đúng hồ sơ.', 409, 'CHAIN_BINDING_MISMATCH');
    return;
  }
  const vendorRef = await computeEmergencyVendorReference(record);
  const eventName = stage === 'CREATE' ? 'EmergencyRequestCreated' : stage === 'APPROVE' ? 'EmergencyApproved' : 'EmergencyFinalized';
  const abi = new Interface(EMERGENCY_VAULT_ABI);
  const event = receipt.logs.filter(log => log.address.toLowerCase() === context.vaultAddress.toLowerCase()).map(log => {
    try { return abi.parseLog(log); } catch { return null; }
  }).find(log => log?.name === eventName && String(log.args.projectId) === record.projectId && BigInt(log.args.amount) === BigInt(record.amount) && String(log.args.vendorRef).toLowerCase() === vendorRef.toLowerCase());
  if (!event) throw new ApplicationError('Không có event khớp hồ sơ CERF trong giao dịch.', 409, 'CHAIN_BINDING_MISMATCH');
  if (stage === 'CREATE') {
    const bound = await bindEmergencyExecution({ emergencyRequestId, chainId: context.chainId, vaultAddress: context.vaultAddress.toLowerCase(), onChainRequestId: String(event.args.requestId), vendorRef, creationTransactionHash: transactionHash });
    if (bound.onChainRequestId !== String(event.args.requestId) || bound.chainId !== context.chainId || bound.vaultAddress !== context.vaultAddress.toLowerCase()) throw new ApplicationError('Hồ sơ đã liên kết với request khác.', 409, 'CONFLICT');
    return;
  }
  const execution = await findEmergencyExecution(emergencyRequestId);
  if (!execution || execution.onChainRequestId !== String(event.args.requestId)) throw new ApplicationError('Cần xác nhận request tạo trước.', 409, 'CONFLICT');
  assertEmergencyChainBinding(context, execution, await readEmergencyChainRequest(context, execution.onChainRequestId), record);
  // Finalize phải được worker đối soát PayOS và chứng từ trước khi ghi PAID; endpoint không tin tx hash làm bằng chứng ngân hàng.
  if (stage === 'APPROVE') await updateEmergencyExecution(emergencyRequestId, { approvalTransactionHash: transactionHash });
}

/** Dựng giao dịch bốc/gia hạn/hết hạn; contract tự cưỡng chế cửa sổ block và số lần thử. */
export async function prepareEmergencyDraw(userId: string, emergencyRequestId: string, action: 'DRAW' | 'RESCHEDULE' | 'EXPIRE'): Promise<EmergencyTransactionPayload> {
  const { record } = await getAuthorizedEmergencyRecord(userId, emergencyRequestId);
  const execution = await findEmergencyExecution(emergencyRequestId);
  if (!execution) throw new ApplicationError('Hồ sơ chưa được đưa lên Vault.', 409, 'CONFLICT');
  const context = await getEmergencyChainContext();
  assertEmergencyChainBinding(context, execution, await readEmergencyChainRequest(context, execution.onChainRequestId), record);
  const method = action === 'DRAW' ? 'drawMember' : action === 'RESCHEDULE' ? 'rescheduleDraw' : 'expireEmergencyRequest';
  return encodeEmergencyTransaction(context, method, [execution.onChainRequestId]);
}

/** Xác định đúng một vai ký từ ghế hiện tại và role regulatory độc lập ở Vault. */
export async function resolveEmergencySignerRole(context: EmergencyChainContext, request: EmergencyChainRequest, user: AuthUser): Promise<'CHAIR' | 'MEMBER' | 'REGULATORY'> {
  await ensureEmergencyChainUnpaused(context);
  const wallet = getEmergencyGovernanceWallet(user);
  const [seats, epoch, regulatory] = await Promise.all([context.governance.getSeats(), context.governance.committeeEpoch() as Promise<bigint>, context.vault.hasRole(id('REGULATORY_APPROVER_ROLE'), wallet) as Promise<boolean>]);
  if (epoch !== request.committeeEpoch || request.drawnMember === ZeroAddress || request.approved || request.executed || request.expired || BigInt(Math.floor(Date.now() / 1000)) >= request.memberResponseDeadline) throw new ApplicationError('Request cần bốc lại hoặc không còn mở ký.', 409, 'SIGNING_UNAVAILABLE');
  const addresses = Array.from(seats[0] as string[], address => address.toLowerCase());
  const index = addresses.indexOf(wallet.toLowerCase());
  if (user.role === 'executive_chair' && index >= 0 && BigInt(seats[1][index]) === 1n) return 'CHAIR';
  if (user.role === 'executive_member' && index >= 0 && BigInt(seats[1][index]) === 2n && wallet.toLowerCase() === request.drawnMember.toLowerCase()) return 'MEMBER';
  if (user.role === 'regulatory' && index === -1 && regulatory) return 'REGULATORY';
  throw new ApplicationError('Ví này không thuộc ba người được phép ký hồ sơ.', 403, 'FORBIDDEN');
}
