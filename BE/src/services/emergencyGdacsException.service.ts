import { randomBytes, randomUUID } from 'node:crypto';
import { Contract, TypedDataEncoder, ZeroAddress, getAddress, id, isAddress, verifyTypedData } from 'ethers';
import { findUserById, type AuthUser } from '../models/authModel';
import { findEmergencyDisbursementById, type EmergencyDisbursementRecord } from '../models/emergencyDisbursementModel';
import { findEmergencyVendorById } from '../models/emergencyVendorModel';
import { findEmergencyVndmsAttestationById } from '../models/emergencyVndmsAttestationModel';
import { findGeofenceByProjectId } from '../models/projectGeofenceModel';
import { findProjectByProjectId } from '../models/projectModel';
import { consumeEmergencyGdacsSignature, findEmergencyGdacsSignature, listEmergencyGdacsSignatures, saveEmergencyGdacsSignature, type EmergencyGdacsSignature } from '../models/emergencyGdacsSignatureModel';
import { ApplicationError } from '../utils/applicationError';
import { ensureCerfTimeCriticalWindow } from '../utils/cerfPolicy';
import { emergencyGdacsEvidenceCommitment, emergencyGeofenceCommitment, emergencyVendorCommitment } from '../utils/emergencyEvidenceCommitment';
import { getEmergencyChainContext, type EmergencyChainContext } from './emergencyChain.service';

export const EMERGENCY_GDACS_TYPES = { GdacsException: [
  { name: 'requestId', type: 'bytes32' }, { name: 'projectId', type: 'uint256' }, { name: 'amount', type: 'uint256' },
  { name: 'vendorRef', type: 'bytes32' }, { name: 'evidenceHash', type: 'bytes32' }, { name: 'committeeEpoch', type: 'uint64' },
  { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }
] };
const SIGNATURE_LIFETIME_SECONDS = 3600;

/** Không cho ngoại lệ dùng VNDMS tự xác nhận, vendor hoặc vùng dự án đã bị thay sau lúc lập hồ sơ. */
export async function assertEmergencyGdacsExceptionEvidence(record: EmergencyDisbursementRecord): Promise<void> {
  const evidence = record.gdacsException;
  if (!evidence || record.gdacsEvidence || evidence.outageObservedAt > new Date()
    || evidence.disasterFromAt > evidence.outageObservedAt || !/^[1-9]\d*$/.test(record.projectId)) throw new ApplicationError('Căn cứ ngoại lệ GDACS không hợp lệ.', 409, 'CONFLICT');
  const [project, geofence, vendor, attestation, regulatory] = await Promise.all([
    findProjectByProjectId(record.projectId), findGeofenceByProjectId(record.projectId), findEmergencyVendorById(record.vendorId),
    findEmergencyVndmsAttestationById(record.vndmsAttestationId), findUserById(record.vndmsAttachedBy)
  ]);
  if (!project || project.status !== 'ACTIVE' || project.organizationId !== record.createdBy || !geofence || !vendor || !vendor.isActive
    || emergencyGeofenceCommitment(geofence) !== evidence.geofenceHash || emergencyVendorCommitment(record.emergencyRequestId, vendor) !== evidence.vendorRef
    || !attestation || attestation.projectId !== record.projectId || attestation.attachedBy !== record.vndmsAttachedBy
    || attestation.publicationUrl !== record.vndmsPublicationUrl || attestation.evidenceCid !== record.vndmsEvidenceCid
    || !regulatory || regulatory.role !== 'regulatory' || regulatory.accountStatus !== 'ACTIVE' || regulatory.isSybil || regulatory.id === record.createdBy) {
    throw new ApplicationError('VNDMS, nhà cung cấp hoặc vùng dự án không còn khớp căn cứ ngoại lệ.', 409, 'CONFLICT');
  }
  ensureCerfTimeCriticalWindow(record.timeCriticalAt);
}

/** Đọc snapshot quyền ở cùng block; mọi phiếu ngoại lệ cần một Chair và hai Member thuộc cùng nhiệm kỳ. */
async function readExceptionRoster(context: EmergencyChainContext, allowPaused = false) {
  const blockTag = await context.provider.getBlockNumber();
  const [seats, epoch, paused] = await Promise.all([context.governance.getSeats({ blockTag }), context.governance.committeeEpoch({ blockTag }), context.governance.paused({ blockTag })]);
  const addresses = Array.from(seats[0] as string[], getAddress);
  const roles = Array.from(seats[1] as bigint[], Number);
  if ((!allowPaused && paused) || addresses.length !== 5 || roles.length !== 5 || new Set(addresses).size !== 5 || addresses.includes(ZeroAddress)
    || roles.filter(role => role === 1).length !== 1 || roles.filter(role => role === 2).length !== 4) throw new ApplicationError('Ủy ban đang tạm dừng hoặc chưa đủ ghế để duyệt ngoại lệ.', 409, 'SIGNING_UNAVAILABLE');
  return { addresses, roles, epoch: String(epoch), paused: Boolean(paused) };
}

/** Xác định ví Chair/Member thật, không nhận role từ browser hoặc dùng ví dịch vụ thay thế. */
function exceptionSigner(user: AuthUser, roster: Awaited<ReturnType<typeof readExceptionRoster>>) {
  if (!isAddress(user.governanceWalletAddress || '')) throw new ApplicationError('Cần liên kết ví MetaMask quản trị.', 403, 'GOVERNANCE_WALLET_REQUIRED');
  const signer = getAddress(user.governanceWalletAddress!);
  const index = roster.addresses.indexOf(signer);
  if (index >= 0 && roster.roles[index] === 1 && user.role === 'executive_chair') return { signer, signerRole: 'CHAIR' as const };
  if (index >= 0 && roster.roles[index] === 2 && user.role === 'executive_member') return { signer, signerRole: 'MEMBER' as const };
  throw new ApplicationError('Chỉ Chair hoặc Member hiện tại được ký ngoại lệ GDACS.', 403, 'FORBIDDEN');
}

/** Đọc hồ sơ và tài khoản hiện hành trước khi cấp/nhận challenge, chặn hồ sơ đã đóng hoặc đã chi. */
async function getExceptionSigningContext(userId: string, emergencyRequestId: string) {
  const [user, record] = await Promise.all([findUserById(userId), findEmergencyDisbursementById(emergencyRequestId)]);
  if (!user || user.accountStatus !== 'ACTIVE' || user.isSybil || !['executive_chair', 'executive_member'].includes(user.role)) throw new ApplicationError('Không có quyền ký ngoại lệ GDACS.', 403, 'FORBIDDEN');
  if (!record) throw new ApplicationError('Không tìm thấy hồ sơ CERF.', 404, 'NOT_FOUND');
  if (!['PENDING_APPROVAL', 'APPROVED'].includes(record.status)) throw new ApplicationError('Hồ sơ không còn mở ngoại lệ.', 409, 'CONFLICT');
  await assertEmergencyGdacsExceptionEvidence(record);
  const context = await getEmergencyChainContext();
  const roster = await readExceptionRoster(context);
  return { user, record, context, roster, ...exceptionSigner(user, roster) };
}

/** Domain riêng dành cho ngoại lệ off-chain, không thể dùng thay chữ ký chi trên Vault. */
export function buildEmergencyGdacsTypedData(record: EmergencyGdacsSignature) {
  return { signingRequestId: record.signingRequestId, signer: record.signer,
    domain: { name: 'DcpCerfGdacsException', version: '1', chainId: record.chainId, verifyingContract: record.vaultAddress },
    types: EMERGENCY_GDACS_TYPES,
    value: { requestId: id(record.emergencyRequestId), projectId: record.projectId, amount: record.amount, vendorRef: record.vendorRef,
      evidenceHash: record.evidenceHash, committeeEpoch: record.committeeEpoch, nonce: record.nonce, deadline: record.deadline } };
}

/** Cấp nonce mới, hạn tối đa một giờ và không vượt mốc cứu sinh. */
export async function prepareEmergencyGdacsSignature(userId: string, emergencyRequestId: string) {
  const state = await getExceptionSigningContext(userId, emergencyRequestId);
  const { context, roster, record, signer, signerRole } = state;
  const deadline = Math.min(Math.floor(Date.now() / 1000) + SIGNATURE_LIFETIME_SECONDS, Math.floor(record.timeCriticalAt.getTime() / 1000));
  if (deadline <= Math.floor(Date.now() / 1000)) throw new ApplicationError('Cửa sổ ngoại lệ đã đóng.', 409, 'SIGNING_UNAVAILABLE');
  const challenge: EmergencyGdacsSignature = { signingRequestId: randomUUID(), emergencyRequestId, userId, signer, signerRole,
    chainId: context.chainId, vaultAddress: context.vaultAddress, projectId: record.projectId, amount: String(record.amount),
    vendorRef: record.gdacsException!.vendorRef, evidenceHash: emergencyGdacsEvidenceCommitment(record), committeeEpoch: roster.epoch,
    nonce: BigInt(`0x${randomBytes(32).toString('hex')}`).toString(), deadline: String(deadline), expiresAt: new Date(deadline * 1000), signature: null };
  await saveEmergencyGdacsSignature(challenge);
  return buildEmergencyGdacsTypedData(challenge);
}

/** Kiểm chữ ký EOA/1271 trên đúng payload ngoại lệ lưu tại server. */
async function verifyExceptionSignature(record: EmergencyGdacsSignature, signature: string, context: EmergencyChainContext): Promise<boolean> {
  const payload = buildEmergencyGdacsTypedData(record);
  try { if (getAddress(verifyTypedData(payload.domain, payload.types, payload.value, signature)) === record.signer) return true; }
  catch { /* ERC-1271 được kiểm bằng provider ở bước tiếp theo. */ }
  try {
    const wallet = new Contract(record.signer, ['function isValidSignature(bytes32,bytes) view returns (bytes4)'], context.provider);
    return String(await wallet.isValidSignature(TypedDataEncoder.hash(payload.domain, payload.types, payload.value), signature)).toLowerCase() === '0x1626ba7e';
  } catch { return false; }
}

/** So challenge với nội dung bất biến và quyền hiện tại; không tin chữ ký từng hợp lệ ở nhiệm kỳ khác. */
function matchesException(challenge: EmergencyGdacsSignature, record: EmergencyDisbursementRecord, context: EmergencyChainContext, epoch: string): boolean {
  return challenge.emergencyRequestId === record.emergencyRequestId && challenge.chainId === context.chainId
    && challenge.vaultAddress.toLowerCase() === context.vaultAddress.toLowerCase() && challenge.projectId === record.projectId
    && challenge.amount === String(record.amount) && challenge.vendorRef === record.gdacsException?.vendorRef
    && challenge.evidenceHash === emergencyGdacsEvidenceCommitment(record) && challenge.committeeEpoch === epoch
    && challenge.expiresAt.getTime() > Date.now() && BigInt(challenge.deadline) > BigInt(Math.floor(Date.now() / 1000));
}

/** Kiểm chủ challenge, tuple, chữ ký rồi đọc lại epoch trước consume chống phát lại. */
export async function submitEmergencyGdacsSignature(userId: string, emergencyRequestId: string, signingRequestId: string, signature: string): Promise<void> {
  const state = await getExceptionSigningContext(userId, emergencyRequestId);
  const challenge = await findEmergencyGdacsSignature(signingRequestId);
  if (!challenge || challenge.signature || challenge.userId !== userId || challenge.signer !== state.signer || challenge.signerRole !== state.signerRole
    || !matchesException(challenge, state.record, state.context, state.roster.epoch)) throw new ApplicationError('Challenge ngoại lệ đã hết hạn hoặc không thuộc hồ sơ/ví.', 409, 'SIGNING_REQUEST_INVALID');
  if (!await verifyExceptionSignature(challenge, signature, state.context)) throw new ApplicationError('Chữ ký ngoại lệ không hợp lệ.', 403, 'INVALID_SIGNATURE');
  if ((await readExceptionRoster(state.context)).epoch !== state.roster.epoch) throw new ApplicationError('Ủy ban đã đổi nhiệm kỳ; cần ký lại ngoại lệ.', 409, 'SIGNING_REQUEST_INVALID');
  ensureCerfTimeCriticalWindow(state.record.timeCriticalAt);
  if (!await consumeEmergencyGdacsSignature(signingRequestId, signature)) throw new ApplicationError('Challenge ngoại lệ đã dùng hoặc hết hạn.', 409, 'SIGNING_REQUEST_INVALID');
}

/** Cùng tập phiếu hợp lệ cho tiến độ và cổng chi, không đếm ví/tài khoản bị thu hồi chỉ vì đã từng ký. */
async function verifiedExceptionSignatures(record: EmergencyDisbursementRecord, context: EmergencyChainContext, roster: Awaited<ReturnType<typeof readExceptionRoster>>): Promise<EmergencyGdacsSignature[]> {
  const signatures = (await listEmergencyGdacsSignatures(record.emergencyRequestId, roster.epoch)).filter(item => matchesException(item, record, context, roster.epoch));
  const valid = await Promise.all(signatures.map(async item => {
    const user = await findUserById(item.userId);
    if (!user || user.accountStatus !== 'ACTIVE' || user.isSybil) return null;
    try { const current = exceptionSigner(user, roster); if (current.signer !== item.signer || current.signerRole !== item.signerRole) return null; }
    catch { return null; }
    return await verifyExceptionSignature(item, item.signature!, context) ? item : null;
  }));
  return valid.filter((item): item is EmergencyGdacsSignature => item !== null && item.expiresAt.getTime() > Date.now());
}

/** Trả tiến độ của đúng epoch, quyền và chữ ký hiện hành; vẫn cho đọc khi Ủy ban pause. */
export async function getEmergencyGdacsProgress(record: EmergencyDisbursementRecord, context: EmergencyChainContext) {
  const roster = await readExceptionRoster(context, true);
  const valid = await verifiedExceptionSignatures(record, context, roster);
  return { committeeEpoch: roster.epoch, evidenceHash: emergencyGdacsEvidenceCommitment(record), paused: roster.paused,
    chairSigned: valid.some(item => item.signerRole === 'CHAIR'), memberSigners: valid.filter(item => item.signerRole === 'MEMBER').map(item => item.signer) };
}

/** Cưỡng chế Chair + ít nhất hai Member bằng chữ ký thật trước tạo request hoặc dispatch; mọi cổng CERF khác vẫn áp dụng. */
export async function ensureEmergencyGdacsQuorum(record: EmergencyDisbursementRecord): Promise<void> {
  await assertEmergencyGdacsExceptionEvidence(record);
  const context = await getEmergencyChainContext();
  const roster = await readExceptionRoster(context);
  const accepted = await verifiedExceptionSignatures(record, context, roster);
  if (!accepted.some(item => item.signerRole === 'CHAIR') || new Set(accepted.filter(item => item.signerRole === 'MEMBER').map(item => item.signer)).size < 2) {
    throw new ApplicationError('Ngoại lệ GDACS cần Chair và ít nhất hai Member hiện tại ký riêng.', 409, 'SIGNATURES_REQUIRED');
  }
  if ((await readExceptionRoster(context)).epoch !== roster.epoch || accepted.some(item => item.expiresAt.getTime() <= Date.now())) throw new ApplicationError('Ngoại lệ đã hết hạn hoặc Ủy ban đổi nhiệm kỳ.', 409, 'SIGNING_REQUEST_INVALID');
  ensureCerfTimeCriticalWindow(record.timeCriticalAt);
}
