import { randomBytes, randomUUID } from 'node:crypto';
import { Contract, Interface, TypedDataEncoder, getAddress, id, isAddress, verifyTypedData, type TypedDataField } from 'ethers';
import { findUserById, type AuthUser } from '../models/authModel';
import { findProjectByProjectId } from '../models/projectModel';
import { findAuditorFieldReportByProjectId } from '../models/auditorFieldReportModel';
import { claimAuditorLedgerEntry, confirmCommitteeAuditorPenalty, findAuditorLedgerEntryByFieldReportAndType, type AuditorPenaltyLedgerEntry } from '../models/auditorPenaltyLedgerModel';
import { runMongoTransaction } from '../utils/mongoTransaction';
import { buildAuditorPenaltyReasonCode } from '../utils/auditorStakingReasonCode';
import { updateProjectIfStatus } from '../repositories/projectRepository';
import { rejectExecutorRequestAfterProjectClosure } from '../models/disbursementModel';
import { createExecutorProjectDecision, findExecutorProjectDecision, saveExecutorProjectSignature, findExecutorProjectSignature,
  consumeExecutorProjectSignature, findExecutorProjectSignatures, confirmExecutorProjectDecision,
  type ExecutorAuditorPenalty, type ExecutorProjectAction, type ExecutorProjectDecision, type ExecutorProjectSignature } from '../models/executorProjectDecisionModel';
import { getDisbursementExecutorContext } from './disbursementExecutorChain.service';
import { ApplicationError } from '../utils/applicationError';
import { ActiveProjectChallengeModel, type ActiveProjectChallenge } from '../models/activeProjectChallengeModel';
import { releaseAuditorOpenCase } from '../models/auditorStakeGuardModel';

export const EXECUTOR_PROJECT_CONTROL_ABI = [
  'event RequestStatusChanged(uint256 indexed requestId,uint8 previousStatus,uint8 newStatus,bytes32 reasonHash)',
  'function projectClosureSubjectId(uint256) pure returns (bytes32)',
  'function auditorSlashSubjectId(address,uint256,string) view returns (bytes32)',
  'function auditorStaking() view returns (address)',
  'function donationRanking() view returns (address)',
  'function closeProject(uint256,bytes32,(address signer,uint256 nonce,uint256 deadline,bytes signature)[])',
  'function slashAuditor(address,uint256,string,bytes32,(address signer,uint256 nonce,uint256 deadline,bytes signature)[])',
  'event ProjectClosedByCommittee(uint256 indexed projectId,bytes32 indexed reasonHash)',
  'event AuditorSlashedByCommittee(address indexed staker,uint256 amount,bytes32 indexed reasonCodeHash,bytes32 reasonHash)',
  'function projectFrozen(uint256) view returns (bool)',
  'function projectArbitrationSequence(uint256) view returns (uint64)',
  'function projectArbitrationSubjectId(uint256,bool,uint64) pure returns (bytes32)',
  'function evidenceClearSubjectId(uint256,uint256) pure returns (bytes32)',
  'function evidenceLockCount(uint256) view returns (uint256)',
  'function getEvidenceLock(uint256,uint256) view returns ((uint256 amount,uint64 deadline,bool cleared))',
  'function freezeProject(uint256,bytes32,(address signer,uint256 nonce,uint256 deadline,bytes signature)[])',
  'function unfreezeProject(uint256,bytes32,(address signer,uint256 nonce,uint256 deadline,bytes signature)[])',
  'function clearEvidenceLock(uint256,uint256,bytes32,(address signer,uint256 nonce,uint256 deadline,bytes signature)[])',
  'event ProjectFreezeUpdated(uint256 indexed projectId,bool indexed isFrozen,uint64 sequence,bytes32 reasonHash)',
  'event EvidenceLockCleared(uint256 indexed projectId,uint256 indexed lockId,bytes32 evidenceHash,bool requiredUnanimity)'
] as const;
const VOTE_TYPES: Record<string, TypedDataField[]> = { Vote: [
  { name: 'kind', type: 'uint8' }, { name: 'subjectId', type: 'bytes32' }, { name: 'approved', type: 'bool' },
  { name: 'reasonHash', type: 'bytes32' }, { name: 'committeeEpoch', type: 'uint64' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }
] };
const OPERATOR_ROLES = ['admin', 'regulatory', 'executive_chair', 'executive_member'];

/** Kiểm tra actor hiện hành và dự án; tổ chức chỉ đọc hồ sơ của chính mình. */
export async function authorizeExecutorProjectDecision(userId: string, projectId: string, mutation = false): Promise<AuthUser> {
  const [user, project] = await Promise.all([findUserById(userId), findProjectByProjectId(projectId)]);
  if (!user || user.accountStatus !== 'ACTIVE' || user.isSybil) throw new ApplicationError('Tài khoản không đủ quyền quản trị dự án.', 403, 'FORBIDDEN');
  if (!project) throw new ApplicationError('Không tìm thấy dự án.', 404, 'NOT_FOUND');
  if (!OPERATOR_ROLES.includes(user.role) && (mutation || project.organizationId !== user.id)) throw new ApplicationError('Không có quyền với hồ sơ dự án.', 403, 'FORBIDDEN');
  return user;
}

/** Đọc trạng thái hiện tại cùng timestamp chain để chọn đúng ngưỡng 3/5 hoặc 5/5. */
async function readControlState(projectId: string, action: ExecutorProjectAction, lockId: string | null, penalty?: ExecutorAuditorPenalty | null) {
  const context = await getDisbursementExecutorContext();
  const control = new Contract(context.address, EXECUTOR_PROJECT_CONTROL_ABI, context.provider);
  const governance = new Contract(await context.contract.committeeGovernance(), ['function getSeats() view returns (address[5],uint8[5])', 'function committeeEpoch() view returns (uint64)', 'function paused() view returns (bool)'], context.provider);
  const [block, epoch, seats, paused, governancePaused] = await Promise.all([
    context.provider.getBlock('latest'), governance.committeeEpoch(), governance.getSeats(), context.contract.paused(), governance.paused()
  ]);
  if (!block || paused || governancePaused) throw new ApplicationError('Quản trị on-chain đang tạm dừng hoặc không đọc được block.', 409, 'CHAIN_PAUSED');
  let kind = 1;
  let sequence: string | null = null;
  let evidenceDeadline: number | null = null;
  let subjectId: string;
  if (action === 'CLOSE_PROJECT') {
    const ranking = new Contract(await control.donationRanking(), ['function disbursementExecutor() view returns (address)', 'function getProjectSnapshot(uint256) view returns ((bool exists,uint8 projectStatus,uint256 totalDonationAmount,uint256 donorCount,uint256 donationTransactionCount))'], context.provider);
    const [boundExecutor, project] = await Promise.all([ranking.disbursementExecutor(), ranking.getProjectSnapshot(projectId)]);
    if (getAddress(boundExecutor) !== context.address || !project.exists || ![1, 2].includes(Number(project.projectStatus))) throw new ApplicationError('Dự án không thể đóng hoặc chưa nối đúng Executor.', 409, 'INVALID_STATUS_TRANSITION');
    subjectId = String(await control.projectClosureSubjectId(projectId));
  } else if (action === 'SLASH_AUDITOR') {
    if (!penalty) throw new ApplicationError('Thiếu khoản phạt đã ghi sổ.', 409, 'CONFLICT');
    const staking = new Contract(await control.auditorStaking(), ['function disbursementExecutor() view returns (address)', 'function stakedBalance(address) view returns (uint256)'], context.provider);
    const [boundExecutor, balance] = await Promise.all([staking.disbursementExecutor(), staking.stakedBalance(penalty.staker)]);
    if (getAddress(boundExecutor) !== context.address || BigInt(balance) < BigInt(penalty.amount)) throw new ApplicationError('Kho cọc chưa nối đúng Executor hoặc cọc không đủ khoản phạt.', 409, 'INVALID_STATUS_TRANSITION');
    subjectId = String(await control.auditorSlashSubjectId(penalty.staker, penalty.amount, penalty.reasonCode));
  } else if (action === 'CLEAR_EVIDENCE') {
    if (lockId === null) throw new ApplicationError('Cần chỉ định khóa chứng từ.', 400, 'VALIDATION_ERROR');
    const count = BigInt(await control.evidenceLockCount(projectId));
    // Executor chỉ cho một khóa đang hoạt động; khóa chưa gỡ phải là khóa cuối của dự án.
    if (count === 0n || BigInt(lockId) !== count - 1n) throw new ApplicationError('Khóa chứng từ không còn là khóa hiện hành.', 409, 'INVALID_STATUS_TRANSITION');
    const lock = await control.getEvidenceLock(projectId, lockId);
    if (lock.cleared) throw new ApplicationError('Khóa chứng từ đã được gỡ.', 409, 'INVALID_STATUS_TRANSITION');
    evidenceDeadline = Number(lock.deadline);
    kind = Math.max(block.timestamp, Math.floor(Date.now() / 1000)) > evidenceDeadline ? 1 : 0;
    subjectId = String(await control.evidenceClearSubjectId(projectId, lockId));
  } else {
    if (action === 'UNFREEZE') {
      const ranking = new Contract(await control.donationRanking(), ['function getProjectSnapshot(uint256) view returns ((bool exists,uint8 projectStatus,uint256 totalDonationAmount,uint256 donorCount,uint256 donationTransactionCount))'], context.provider);
      if (Number((await ranking.getProjectSnapshot(projectId)).projectStatus) === 3) throw new ApplicationError('Dự án đã hủy vĩnh viễn, không thể gỡ đóng băng.', 409, 'INVALID_STATUS_TRANSITION');
    }
    const frozen = Boolean(await control.projectFrozen(projectId));
    if (frozen === (action === 'FREEZE')) throw new ApplicationError('Trạng thái đóng băng đã thay đổi.', 409, 'INVALID_STATUS_TRANSITION');
    sequence = (BigInt(await control.projectArbitrationSequence(projectId)) + 1n).toString();
    subjectId = String(await control.projectArbitrationSubjectId(projectId, action === 'FREEZE', sequence));
  }
  return { context, control, kind, sequence, evidenceDeadline, subjectId, epoch: String(epoch), addresses: Array.from(seats[0] as string[], getAddress), roles: Array.from(seats[1] as bigint[], Number) };
}

/** Ràng buộc hồ sơ với deployment, sequence và subject hiện hành; chain đổi thì phải tạo đề xuất mới. */
function assertDecisionState(decision: ExecutorProjectDecision, state: Awaited<ReturnType<typeof readControlState>>): void {
  if (decision.confirmedTransactionHash || decision.chainId !== state.context.chainId || decision.executorAddress.toLowerCase() !== state.context.address.toLowerCase()
    || decision.subjectId !== state.subjectId || decision.sequence !== state.sequence) throw new ApplicationError('Đề xuất không còn khớp trạng thái Executor.', 409, 'CHAIN_BINDING_MISMATCH');
}

/** Xác định ghế từ ví MetaMask quản trị, tuyệt đối không fallback sang Smart Account backend. */
function signerSeat(user: AuthUser, state: Awaited<ReturnType<typeof readControlState>>): { signer: string; seat: number } {
  if (!isAddress(user.governanceWalletAddress || '')) throw new ApplicationError('Cần liên kết ví MetaMask quản trị.', 403, 'GOVERNANCE_WALLET_REQUIRED');
  const signer = getAddress(user.governanceWalletAddress!);
  const index = state.addresses.indexOf(signer);
  const seat = state.roles[index];
  if (index < 0 || !((seat === 1 && user.role === 'executive_chair') || (seat === 2 && user.role === 'executive_member'))) throw new ApplicationError('Ví không thuộc ghế Ủy ban hiện hành.', 403, 'FORBIDDEN');
  return { signer, seat };
}

/** Dựng typed data chuẩn Vote của Executor; kind là Arbitration cho mọi phán quyết cần 5/5. */
export function buildExecutorProjectTypedData(decision: ExecutorProjectDecision, signature: ExecutorProjectSignature) {
  return { signingRequestId: signature.signingRequestId, signer: signature.signer,
    domain: { name: 'DisbursementExecutor', version: '1', chainId: decision.chainId, verifyingContract: decision.executorAddress }, types: VOTE_TYPES,
    value: { kind: signature.kind, subjectId: decision.subjectId, approved: true, reasonHash: decision.reasonHash, committeeEpoch: signature.committeeEpoch, nonce: signature.nonce, deadline: signature.deadline } };
}

/** Chuẩn bị đề xuất từ khiếu nại ACTIVE; caller phải lưu cùng hồ sơ nguồn trong transaction. */
export async function prepareActiveChallengeFreezeDecision(input: Pick<ActiveProjectChallenge, 'challengeId' | 'projectId' | 'auditorUserId' | 'reason' | 'evidencePhotos'>, stakingAddress: string): Promise<ExecutorProjectDecision> {
  const state = await readControlState(input.projectId, 'FREEZE', null);
  const ranking = new Contract(await state.control.donationRanking(), ['function disbursementExecutor() view returns (address)', 'function getProjectSnapshot(uint256) view returns ((bool exists,uint8 projectStatus,uint256 totalDonationAmount,uint256 donorCount,uint256 donationTransactionCount))'], state.context.provider);
  const [project, boundExecutor, boundStaking] = await Promise.all([ranking.getProjectSnapshot(input.projectId), ranking.disbursementExecutor(), state.control.auditorStaking()]);
  if (!project.exists || Number(project.projectStatus) !== 1 || getAddress(boundExecutor) !== getAddress(state.context.address) || getAddress(boundStaking) !== getAddress(stakingAddress)) throw new ApplicationError('Dự án hoặc kho cọc không khớp deployment Executor đang cấu hình.', 409, 'CHAIN_BINDING_MISMATCH');
  const evidenceCids = [...new Set(input.evidencePhotos.map(photo => photo.cid))].sort();
  return { decisionId: input.challengeId, activeChallengeId: input.challengeId, projectId: input.projectId, action: 'FREEZE', reason: input.reason, evidenceCids,
    subjectId: state.subjectId, sequence: state.sequence, lockId: null, chainId: state.context.chainId, executorAddress: state.context.address,
    reasonHash: id(JSON.stringify(['DCP:ACTIVE:CHALLENGE:V1', input.challengeId, input.projectId, input.auditorUserId, input.reason, evidenceCids])),
    createdBy: input.auditorUserId, createdAt: new Date(), confirmedTransactionHash: null };
}

/** Tạo đề xuất với commitment của nội dung và CID để năm người luôn duyệt cùng một hồ sơ. */
export async function proposeExecutorProjectDecision(userId: string, input: { projectId: string; action: ExecutorProjectAction; lockId: string | null; reason: string; evidenceCids: string[]; penaltyFieldReportId?: string; penaltyAmountVnd?: number }): Promise<ExecutorProjectDecision> {
  await authorizeExecutorProjectDecision(userId, input.projectId, true);
  const evidenceCids = [...new Set(input.evidenceCids.map(cid => cid.trim()))].sort();
  if (!/^[1-9]\d*$/.test(input.projectId) || input.reason.trim().length < 30 || input.reason.length > 2000 || !evidenceCids.length || evidenceCids.length > 20
    || evidenceCids.some(cid => !/^[A-Za-z0-9]{20,256}$/.test(cid)) || (input.action !== 'CLEAR_EVIDENCE' && input.lockId !== null)
    || (input.action === 'CLEAR_EVIDENCE' && !/^\d+$/.test(input.lockId || ''))) throw new ApplicationError('Nội dung đề xuất không hợp lệ.', 400, 'VALIDATION_ERROR');
  let penalty: ExecutorAuditorPenalty | null = null;
  let newLedger: AuditorPenaltyLedgerEntry | null = null;
  if (input.action === 'SLASH_AUDITOR') {
    const report = await findAuditorFieldReportByProjectId(input.projectId);
    if (!report || report.reportId !== input.penaltyFieldReportId) throw new ApplicationError('Biên bản phạt không thuộc dự án.', 409, 'CONFLICT');
    const [existingLedger, auditor] = await Promise.all([findAuditorLedgerEntryByFieldReportAndType(report.reportId, 'PENALTY', null), findUserById(report.auditorUserId)]);
    if (input.penaltyAmountVnd !== undefined && (!Number.isSafeInteger(input.penaltyAmountVnd) || input.penaltyAmountVnd <= 0)) throw new ApplicationError('Số tiền phạt phải là số nguyên dương an toàn.', 400, 'VALIDATION_ERROR');
    if (!existingLedger && input.penaltyAmountVnd !== undefined) newLedger = {
      ledgerId: randomUUID(), auditorUserId: report.auditorUserId, fieldReportId: report.reportId, fieldCaseId: report.reportId,
      milestoneIndex: 0, entryType: 'PENALTY', amount: String(input.penaltyAmountVnd), reasonCode: buildAuditorPenaltyReasonCode(report.reportId, report.auditorUserId),
      status: 'PENDING', txHash: null, payableAt: null, createdAt: new Date()
    };
    const ledger = existingLedger || newLedger;
    if (existingLedger && input.penaltyAmountVnd !== undefined && existingLedger.amount !== String(input.penaltyAmountVnd)) throw new ApplicationError('Biên bản đã có khoản phạt khác; không được đổi số tiền của hồ sơ chờ duyệt.', 409, 'CONFLICT');
    if (!ledger || ledger.status !== 'PENDING' || ledger.auditorUserId !== report.auditorUserId || !/^[1-9]\d*$/.test(ledger.amount) || !isAddress(auditor?.walletAddress || '')) throw new ApplicationError('Chưa có khoản phạt chờ phán quyết hợp lệ.', 409, 'CONFLICT');
    penalty = { fieldReportId: report.reportId, auditorUserId: report.auditorUserId, staker: getAddress(auditor!.walletAddress!), amount: ledger.amount, reasonCode: ledger.reasonCode };
  } else if (input.penaltyFieldReportId || input.penaltyAmountVnd !== undefined) throw new ApplicationError('Chỉ phán quyết phạt cọc mới nhận biên bản phạt.', 400, 'VALIDATION_ERROR');
  const state = await readControlState(input.projectId, input.action, input.lockId, penalty);
  const activeChallenge = ['UNFREEZE', 'CLOSE_PROJECT'].includes(input.action)
    ? await ActiveProjectChallengeModel.findOne({ projectId: input.projectId, active: true }).lean<ActiveProjectChallenge>().exec() : null;
  const { penaltyFieldReportId: _fieldReportId, penaltyAmountVnd: _amount, ...proposal } = input;
  const record: ExecutorProjectDecision = { ...proposal, penalty, activeChallengeId: activeChallenge?.challengeId ?? null, reason: input.reason.trim(), evidenceCids, decisionId: randomUUID(),
    reasonHash: id(JSON.stringify(['DCP:EXECUTOR:PROJECT:V1', input.projectId, input.action, input.reason.trim(), evidenceCids, penalty, activeChallenge?.challengeId ?? null])),
    subjectId: state.subjectId, sequence: state.sequence, chainId: state.context.chainId, executorAddress: state.context.address,
    createdBy: userId, createdAt: new Date(), confirmedTransactionHash: null };
  if (!newLedger) return createExecutorProjectDecision(record);
  const ledgerToCreate = newLedger;
  return runMongoTransaction(async session => {
    if (!await claimAuditorLedgerEntry(ledgerToCreate, session)) throw new ApplicationError('Biên bản vừa có khoản phạt mới; tải lại để duyệt đúng hồ sơ.', 409, 'CONFLICT');
    return createExecutorProjectDecision(record, session);
  }, true);
}

/** Đọc đề xuất và kiểm quyền lại trước mỗi bước để token cũ không giữ quyền ký. */
async function getAuthorizedDecision(userId: string, decisionId: string) {
  const decision = await findExecutorProjectDecision(decisionId);
  if (!decision) throw new ApplicationError('Không tìm thấy đề xuất.', 404, 'NOT_FOUND');
  const user = await authorizeExecutorProjectDecision(userId, decision.projectId, true);
  return { decision, user };
}

/** Phát challenge gắn epoch, ngưỡng hiện tại và deadline tối đa một giờ. */
export async function prepareExecutorProjectSignature(userId: string, decisionId: string): Promise<ReturnType<typeof buildExecutorProjectTypedData>> {
  const { user, decision } = await getAuthorizedDecision(userId, decisionId);
  const state = await readControlState(decision.projectId, decision.action, decision.lockId, decision.penalty);
  assertDecisionState(decision, state);
  const { signer, seat } = signerSeat(user, state);
  const now = Math.floor(Date.now() / 1000);
  const deadline = state.kind === 0 ? Math.min(now + 3600, state.evidenceDeadline!) : now + 3600;
  if (deadline <= now) throw new ApplicationError('Khóa vừa hết hạn; tải lại để ký theo ngưỡng 5/5.', 409, 'SIGNING_UNAVAILABLE');
  const challenge: ExecutorProjectSignature = { signingRequestId: randomUUID(), decisionId, userId, signer, seat, kind: state.kind,
    committeeEpoch: state.epoch, nonce: BigInt(`0x${randomBytes(32).toString('hex')}`).toString(), deadline: String(deadline), expiresAt: new Date(deadline * 1000), signature: null };
  await saveExecutorProjectSignature(challenge);
  return buildExecutorProjectTypedData(decision, challenge);
}

/** Xác minh chữ ký tự quản EOA hoặc ERC-1271 trên cùng digest canonical. */
async function verifyProjectSignature(decision: ExecutorProjectDecision, challenge: ExecutorProjectSignature, signature: string, state: Awaited<ReturnType<typeof readControlState>>): Promise<boolean> {
  const payload = buildExecutorProjectTypedData(decision, challenge);
  try { if (getAddress(verifyTypedData(payload.domain, payload.types, payload.value, signature)) === challenge.signer) return true; } catch { /* Thử ERC-1271 cho contract wallet tự quản. */ }
  try {
    const wallet = new Contract(challenge.signer, ['function isValidSignature(bytes32,bytes) view returns (bytes4)'], state.context.provider);
    return String(await wallet.isValidSignature(TypedDataEncoder.hash(payload.domain, payload.types, payload.value), signature)).toLowerCase() === '0x1626ba7e';
  } catch { return false; }
}

/** Nộp chữ ký một lần, kiểm epoch/ngưỡng/ví lại để chữ ký 3/5 không đi qua thời hạn 14 ngày. */
export async function submitExecutorProjectSignature(userId: string, decisionId: string, signingRequestId: string, signature: string): Promise<void> {
  const { user, decision } = await getAuthorizedDecision(userId, decisionId);
  const challenge = await findExecutorProjectSignature(signingRequestId);
  if (!challenge || challenge.decisionId !== decisionId || challenge.userId !== userId || challenge.signature || challenge.expiresAt <= new Date()) throw new ApplicationError('Challenge không hợp lệ hoặc đã dùng.', 409, 'SIGNING_REQUEST_INVALID');
  const state = await readControlState(decision.projectId, decision.action, decision.lockId, decision.penalty);
  assertDecisionState(decision, state);
  const { signer, seat } = signerSeat(user, state);
  if (signer !== challenge.signer || seat !== challenge.seat || state.kind !== challenge.kind || state.epoch !== challenge.committeeEpoch) throw new ApplicationError('Ghế hoặc ngưỡng đã đổi; cần ký lại.', 409, 'SIGNING_REQUEST_INVALID');
  if (!await verifyProjectSignature(decision, challenge, signature, state)) throw new ApplicationError('Chữ ký không thuộc ví ghế Ủy ban.', 403, 'INVALID_SIGNATURE');
  if (!await consumeExecutorProjectSignature(signingRequestId, signature)) throw new ApplicationError('Challenge đã được dùng.', 409, 'SIGNING_REQUEST_INVALID');
}

/** Chọn đúng quorum, bỏ chữ ký ghế cũ và trả calldata chỉ sau khi tất cả chữ ký được kiểm lại. */
export async function prepareExecutorProjectTransaction(userId: string, decisionId: string): Promise<{ to: string; chainId: number; value: '0'; data: string }> {
  const { decision } = await getAuthorizedDecision(userId, decisionId);
  const state = await readControlState(decision.projectId, decision.action, decision.lockId, decision.penalty);
  assertDecisionState(decision, state);
  const signatures = await findExecutorProjectSignatures(decisionId, { signers: state.addresses, committeeEpoch: state.epoch, kind: state.kind });
  const candidates = signatures.filter(item => item.kind === state.kind && item.committeeEpoch === state.epoch && state.addresses.includes(item.signer));
  const checked = await Promise.all(candidates.map(async item => {
    const user = await findUserById(item.userId);
    if (!user || user.accountStatus !== 'ACTIVE' || user.isSybil) return null;
    try { const currentSeat = signerSeat(user, state); if (currentSeat.signer !== item.signer || currentSeat.seat !== item.seat || !item.signature || !await verifyProjectSignature(decision, item, item.signature, state)) return null; }
    catch { return null; }
    return item;
  }));
  const valid = checked.filter((item): item is ExecutorProjectSignature => item !== null);
  const chairs = valid.filter(item => item.seat === 1);
  const members = valid.filter(item => item.seat === 2);
  const requiredMembers = state.kind === 1 ? 4 : 2;
  const selected = [...chairs.slice(0, 1), ...members.slice(0, requiredMembers)];
  if (chairs.length !== 1 || members.length < requiredMembers || new Set(selected.map(item => item.signer)).size !== requiredMembers + 1
    || new Set(selected.map(item => item.userId)).size !== requiredMembers + 1) throw new ApplicationError(`Cần Chủ tịch và ${requiredMembers} Ủy viên độc lập cùng ký.`, 409, 'SIGNATURES_REQUIRED');
  const tuples = selected.map(item => ({ signer: item.signer, nonce: item.nonce, deadline: item.deadline, signature: item.signature }));
  const method = { CLEAR_EVIDENCE: 'clearEvidenceLock', FREEZE: 'freezeProject', UNFREEZE: 'unfreezeProject', CLOSE_PROJECT: 'closeProject', SLASH_AUDITOR: 'slashAuditor' }[decision.action];
  const args = decision.action === 'SLASH_AUDITOR' ? [decision.penalty!.staker, decision.penalty!.amount, decision.penalty!.reasonCode, decision.reasonHash, tuples]
    : decision.action === 'CLEAR_EVIDENCE' ? [decision.projectId, decision.lockId, decision.reasonHash, tuples] : [decision.projectId, decision.reasonHash, tuples];
  return { to: state.context.address, chainId: state.context.chainId, value: '0', data: new Interface(EXECUTOR_PROJECT_CONTROL_ABI).encodeFunctionData(method, args) };
}

/** Xác nhận bằng event đúng deployment/nội dung; không dựa vào trạng thái do trình duyệt gửi. */
export async function confirmExecutorProjectTransaction(userId: string, decisionId: string, transactionHash: string): Promise<void> {
  const { decision } = await getAuthorizedDecision(userId, decisionId);
  const context = await getDisbursementExecutorContext();
  if (decision.chainId !== context.chainId || decision.executorAddress.toLowerCase() !== context.address.toLowerCase()) throw new ApplicationError('Sai deployment của quyết định.', 409, 'CHAIN_BINDING_MISMATCH');
  const receipt = await context.provider.getTransactionReceipt(transactionHash);
  if (!receipt || receipt.status !== 1 || receipt.to?.toLowerCase() !== context.address.toLowerCase()) throw new ApplicationError('Giao dịch chưa đủ xác nhận.', 409, 'CHAIN_UNCONFIRMED');
  const abi = new Interface(EXECUTOR_PROJECT_CONTROL_ABI);
  const valid = receipt.logs.some(log => {
    if (log.address.toLowerCase() !== context.address.toLowerCase()) return false;
    try {
      const event = abi.parseLog(log);
      if (!event) return false;
      if (decision.action === 'SLASH_AUDITOR') return event.name === 'AuditorSlashedByCommittee' && !!decision.penalty
        && getAddress(event.args.staker) === decision.penalty.staker && String(event.args.amount) === decision.penalty.amount
        && event.args.reasonCodeHash === id(decision.penalty.reasonCode) && event.args.reasonHash === decision.reasonHash;
      if (String(event.args.projectId) !== decision.projectId) return false;
      if (decision.action === 'CLOSE_PROJECT') return event.name === 'ProjectClosedByCommittee' && event.args.reasonHash === decision.reasonHash;
      return decision.action === 'CLEAR_EVIDENCE'
        ? event.name === 'EvidenceLockCleared' && String(event.args.lockId) === decision.lockId && event.args.evidenceHash === decision.reasonHash
        : event.name === 'ProjectFreezeUpdated' && Boolean(event.args.isFrozen) === (decision.action === 'FREEZE') && String(event.args.sequence) === decision.sequence && event.args.reasonHash === decision.reasonHash;
    } catch { return false; }
  });
  if (!valid) throw new ApplicationError('Receipt không có quyết định khớp đề xuất.', 409, 'CHAIN_BINDING_MISMATCH');
  if (await receipt.confirmations() < context.confirmations) {
    // Chỉ receipt khớp commitment mới được hiển thị đang chờ block; không hạ trạng thái đã chốt.
    if (decision.action === 'FREEZE' && decision.activeChallengeId) await ActiveProjectChallengeModel.updateOne({
      challengeId: decision.activeChallengeId, freezeDecisionId: decisionId, active: true, status: 'AWAITING_SIGNATURES'
    }, { $set: { status: 'AWAITING_CONFIRMATIONS' } }).exec();
    throw new ApplicationError('Giao dịch chưa đủ xác nhận.', 409, 'CHAIN_UNCONFIRMED');
  }
  if (decision.confirmedTransactionHash) {
    if (decision.confirmedTransactionHash.toLowerCase() !== transactionHash.toLowerCase()) throw new ApplicationError('Quyết định đã xác nhận bằng hash khác.', 409, 'CONFLICT');
    return;
  }
  // Đồng bộ idempotent trước khi khóa hash: retry sau lỗi DB vẫn kiểm receipt rồi hoàn tất projection.
  if (decision.action === 'FREEZE' && decision.activeChallengeId) {
    const source = { challengeId: decision.activeChallengeId, freezeDecisionId: decisionId, projectId: decision.projectId };
    // Receipt cũ đến sau phán quyết gỡ băng chỉ bổ sung dấu vết, không mở lại vụ đã giải quyết.
    const result = await ActiveProjectChallengeModel.updateOne(source, { $set: { freezeTransactionHash: transactionHash } }).exec();
    if (result.matchedCount !== 1) throw new ApplicationError('Khiếu nại gốc đã đổi trạng thái; cần đối soát.', 409, 'CONFLICT');
    await ActiveProjectChallengeModel.updateOne({ ...source, active: true }, { $set: { status: 'FROZEN' } }).exec();
  }
  if (decision.action === 'SLASH_AUDITOR' && decision.penalty) {
    const { fieldReportId, auditorUserId, amount, reasonCode } = decision.penalty;
    if (!await confirmCommitteeAuditorPenalty({ fieldReportId, auditorUserId, amount, reasonCode }, transactionHash)) {
      throw new ApplicationError('Sổ phạt không khớp phán quyết đã thực thi; cần đối soát trước khi xác nhận.', 409, 'CONFLICT');
    }
  }
  if (decision.action === 'CLOSE_PROJECT') {
    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== context.address.toLowerCase()) continue;
      let event;
      try { event = abi.parseLog(log); } catch { continue; }
      if (event?.name !== 'RequestStatusChanged' || Number(event.args.previousStatus) !== 1 || Number(event.args.newStatus) !== 5 || event.args.reasonHash !== decision.reasonHash) continue;
      const requestId = Number(event.args.requestId);
      if (!Number.isSafeInteger(requestId)) throw new ApplicationError('Mã request vượt miền lưu trữ backend.', 409, 'CONFLICT');
      await rejectExecutorRequestAfterProjectClosure({ projectId: decision.projectId, chainId: context.chainId, executorAddress: context.address.toLowerCase(), onChainRequestId: requestId });
    }
    const project = await findProjectByProjectId(decision.projectId);
    if (project && project.status !== 'CLOSED') {
      const updated = await updateProjectIfStatus(project.projectId, project.status, { status: 'CLOSED', closureState: 'SYNCED', closureClaimedAt: null, closureNextAttemptAt: null, closureLastError: null, updatedAt: new Date() });
      if (!updated) throw new ApplicationError('Dự án vừa thay đổi, thử xác nhận lại cùng hash.', 409, 'CONFLICT');
    }
  }
  if (decision.action === 'CLOSE_PROJECT' || (decision.activeChallengeId && decision.action === 'UNFREEZE')) {
    await runMongoTransaction(async session => {
      // Hủy là vĩnh viễn: đóng cả vụ mở sau lúc lập đề xuất hủy. Gỡ băng chỉ xử đúng vụ đã được ký.
      const challenge = await ActiveProjectChallengeModel.findOneAndUpdate({ projectId: decision.projectId, active: true,
        ...(decision.action === 'UNFREEZE' ? { challengeId: decision.activeChallengeId } : {}) },
        { $set: { active: false, status: 'RESOLVED', resolutionTransactionHash: transactionHash } }, { session, returnDocument: 'before' }).lean<ActiveProjectChallenge>().exec();
      if (challenge) await releaseAuditorOpenCase(challenge.auditorUserId, `ACTIVE_PROJECT_CHALLENGE:${challenge.challengeId}`, session);
    }, true);
  }
  await confirmExecutorProjectDecision(decisionId, transactionHash);
}

/** Trả nội dung cần duyệt và tiến độ chữ ký, không tiết lộ signature/nonce cho người xem. */
export async function getExecutorProjectDecisionDetail(userId: string, decisionId: string) {
  const decision = await findExecutorProjectDecision(decisionId);
  if (!decision) throw new ApplicationError('Không tìm thấy đề xuất.', 404, 'NOT_FOUND');
  const user = await authorizeExecutorProjectDecision(userId, decision.projectId);
  if (decision.confirmedTransactionHash) return { decision, requiredSignatures: null, signatures: [], actionable: false, role: user.role };
  let state: Awaited<ReturnType<typeof readControlState>>;
  try {
    state = await readControlState(decision.projectId, decision.action, decision.lockId, decision.penalty);
    assertDecisionState(decision, state);
  } catch (error) {
    // Giữ hồ sơ đọc được khi giao dịch đã chạy nhưng trình duyệt chưa gửi hash xác nhận.
    if (error instanceof ApplicationError && ['INVALID_STATUS_TRANSITION', 'CHAIN_BINDING_MISMATCH', 'CHAIN_PAUSED'].includes(error.errorCode)) {
      return { decision, requiredSignatures: null, signatures: [], actionable: false, unavailableReason: error.message, role: user.role };
    }
    throw error;
  }
  const signatures = (await findExecutorProjectSignatures(decisionId, { signers: state.addresses, committeeEpoch: state.epoch, kind: state.kind })).filter(item => item.kind === state.kind && item.committeeEpoch === state.epoch && state.addresses.includes(item.signer))
    .map(item => ({ signer: item.signer, seat: item.seat }));
  return { decision, requiredSignatures: state.kind === 1 ? 5 : 3, signatures, actionable: true, role: user.role };
}
