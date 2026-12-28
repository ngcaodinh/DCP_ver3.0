import { randomBytes, randomUUID } from 'node:crypto';
import { Contract, TypedDataEncoder, ZeroAddress, getAddress, id, verifyTypedData } from 'ethers';
import { z } from 'zod';
import { findUserById, findUsersByIds, type AuthUser } from '../models/authModel';
import { DaoTreasuryLedgerModel, TreasuryCorrectionModel, TreasuryCorrectionSignatureModel,
  type DaoTreasuryLedgerRecord, type TreasuryCorrectionRecord, type TreasuryCorrectionSignature } from '../models/daoTreasuryLedgerModel';
import { ApplicationError } from '../utils/applicationError';
import { getEmergencyChainContext, type EmergencyChainContext } from './emergencyChain.service';
import { getEmergencyGovernanceWallet } from './emergencyWorkflow.service';
import { readDaoTreasuryEvidence } from './daoTreasuryEvidence.service';
import { assertDaoTreasurySource, currentDaoTreasuryRevision, daoTreasuryRevisionHash, recordDaoTreasuryFunding } from './daoTreasuryLedger.service';

const SIGNATURE_LIFETIME_SECONDS = 3600;
const MAX_LEDGER_REVISIONS = 100;
const SIGNATURE_PAGE_SIZE = 25;
const SIGNATURE_VERIFY_CONCURRENCY = 5;
const SIGNATURE_SCAN_BUDGET_MS = 30000;
export const TREASURY_CORRECTION_TYPES = { TreasuryCorrection: [
  { name: 'correctionId', type: 'bytes32' }, { name: 'contentHash', type: 'bytes32' },
  { name: 'committeeEpoch', type: 'uint64' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }
] };

/** Cam kết toàn bộ nội dung bản sửa, không chỉ cam kết con số chênh lệch cuối cùng. */
export function treasuryCorrectionContentHash(record: Omit<TreasuryCorrectionRecord, 'contentHash' | 'createdAt' | 'createdBy'>): string {
  return id(JSON.stringify(['DCP:TREASURY:CORRECTION:V1', record.correctionId, record.fundingId, record.sourceKey,
    record.chainId, record.vaultAddress.toLowerCase(), record.treasuryAccountHash, record.beforeRevision, record.beforeHash,
    record.beforeAmountVnd, record.amountVnd, record.evidenceHash, record.reason]));
}

/** Kiểm tài khoản hiện hành, dùng chung cho đọc đơn và kiểm hàng loạt người ký. */
function assertTreasuryActor(user: AuthUser | null | undefined, operator = false): AuthUser {
  const roles = operator ? ['admin'] : ['admin', 'executive_chair', 'executive_member', 'regulatory'];
  if (!user || user.accountStatus !== 'ACTIVE' || user.isSybil || !roles.includes(user.role)) throw new ApplicationError('Không có quyền đối soát dự trữ.', 403, 'FORBIDDEN');
  return user;
}

/** Đọc tài khoản thật cho mọi thao tác, không tin vai trò đã cache trong JWT. */
async function treasuryActor(userId: string, operator = false): Promise<AuthUser> {
  return assertTreasuryActor(await findUserById(userId), operator);
}

/** Đọc toàn bộ ghế và epoch tại một block; năm chữ ký là năm ví khác nhau của một nhiệm kỳ. */
async function correctionRoster(context: EmergencyChainContext) {
  const blockTag = await context.provider.getBlockNumber();
  const [seats, epoch, paused] = await Promise.all([context.governance.getSeats({ blockTag }), context.governance.committeeEpoch({ blockTag }), context.governance.paused({ blockTag })]);
  const addresses = Array.from(seats[0] as string[], getAddress);
  const roles = Array.from(seats[1] as bigint[], Number);
  if (addresses.length !== 5 || roles.length !== 5 || new Set(addresses).size !== 5 || addresses.includes(ZeroAddress)
    || roles.filter(role => role === 1).length !== 1 || roles.filter(role => role === 2).length !== 4) throw new ApplicationError('Ủy ban chưa đủ năm ghế hợp lệ.', 409, 'SIGNING_UNAVAILABLE');
  return { addresses, roles, epoch: String(epoch), paused: Boolean(paused), blockTag };
}

/** Regulatory bắt buộc ngoài cả năm ghế và có quyền on-chain tại block đang kiểm tra. */
async function correctionSignerRole(user: AuthUser, context: EmergencyChainContext, roster: Awaited<ReturnType<typeof correctionRoster>>): Promise<TreasuryCorrectionSignature['signerRole']> {
  const signer = getEmergencyGovernanceWallet(user);
  const index = roster.addresses.indexOf(signer);
  if (index >= 0 && roster.roles[index] === 1 && user.role === 'executive_chair') return 'CHAIR';
  if (index >= 0 && roster.roles[index] === 2 && user.role === 'executive_member') return 'MEMBER';
  if (index < 0 && user.role === 'regulatory' && await context.vault.hasRole(id('REGULATORY_APPROVER_ROLE'), signer, { blockTag: roster.blockTag })) return 'REGULATORY';
  throw new ApplicationError('Cần ví ghế hiện tại hoặc Regulatory độc lập.', 403, 'FORBIDDEN');
}

/** Đọc hồ sơ cùng chứng từ gốc; sáu chữ ký cũng không thể hợp thức hóa số tiền nhập tùy ý. */
async function correctionState(correctionId: string) {
  const record = await TreasuryCorrectionModel.findOne({ correctionId }).lean<TreasuryCorrectionRecord>().exec();
  if (!record) throw new ApplicationError('Không tìm thấy hồ sơ sửa đối soát.', 404, 'NOT_FOUND');
  const [ledger, evidence, context] = await Promise.all([
    DaoTreasuryLedgerModel.findOne({ fundingId: record.fundingId }).lean<DaoTreasuryLedgerRecord>().exec(),
    readDaoTreasuryEvidence(record.fundingId), getEmergencyChainContext()
  ]);
  if (!ledger) throw new ApplicationError('Không tìm thấy nguồn sổ DAO.', 409, 'CONFLICT');
  assertDaoTreasurySource(ledger, evidence);
  if (record.contentHash !== treasuryCorrectionContentHash(record) || record.chainId !== context.chainId
    || record.vaultAddress.toLowerCase() !== context.vaultAddress.toLowerCase() || record.sourceKey !== evidence.sourceKey
    || record.treasuryAccountHash !== evidence.treasuryAccountHash || record.amountVnd !== evidence.amountVnd || record.evidenceHash !== evidence.evidenceHash) {
    throw new ApplicationError('Nội dung hồ sơ không còn khớp chứng từ hoặc deployment.', 409, 'CONFLICT');
  }
  const current = currentDaoTreasuryRevision(ledger);
  const applied = ledger.revisions.find(item => item.correctionId === correctionId);
  const superseded = !applied && (current.revision !== record.beforeRevision || daoTreasuryRevisionHash(current) !== record.beforeHash);
  return { record, ledger, current, applied, superseded, context, roster: await correctionRoster(context) };
}

/** Không cấp thêm phiếu hoặc áp dụng lên nguồn đã đổi, kể cả số tiền tình cờ vẫn bằng nhau. */
function assertCorrectionOpen(state: Awaited<ReturnType<typeof correctionState>>): void {
  if (state.applied || state.superseded || state.roster.paused) throw new ApplicationError('Hồ sơ đã áp dụng, nguồn đã đổi hoặc Ủy ban đang tạm dừng.', 409, 'SIGNING_UNAVAILABLE');
}

/** Tạo bản sửa từ chứng từ server; không nhận amount/evidence/quorum do trình duyệt tự khai. */
export async function createTreasuryCorrection(userId: string, input: { correctionId: string; fundingId: string; reason: string }): Promise<{ correctionId: string }> {
  await treasuryActor(userId, true);
  const parsed = z.object({ correctionId: z.string().uuid(), fundingId: z.string().uuid(), reason: z.string().trim().min(20).max(1000) }).strict().safeParse(input);
  if (!parsed.success) throw new ApplicationError('Hồ sơ sửa cần mã hợp lệ và lý do từ 20–1000 ký tự.', 400, 'VALIDATION_ERROR');
  const { correctionId, fundingId, reason } = parsed.data;
  const existing = await TreasuryCorrectionModel.findOne({ correctionId }).lean<TreasuryCorrectionRecord>().exec();
  if (existing) {
    if (existing.createdBy !== userId || existing.fundingId !== fundingId || existing.reason !== reason) throw new ApplicationError('Mã hồ sơ đã có nội dung khác.', 409, 'CONFLICT');
    return { correctionId };
  }
  const [evidence, context] = await Promise.all([readDaoTreasuryEvidence(fundingId), getEmergencyChainContext()]);
  if (evidence.chainId !== context.chainId || evidence.vaultAddress.toLowerCase() !== context.vaultAddress.toLowerCase()) throw new ApplicationError('Nguồn không thuộc deployment hiện tại.', 409, 'CONFLICT');
  const ledger = await DaoTreasuryLedgerModel.findOne({ fundingId }).lean<DaoTreasuryLedgerRecord>().exec();
  if (!ledger) {
    await recordDaoTreasuryFunding(fundingId);
    throw new ApplicationError('Đã bổ sung tự động từ chứng từ hợp lệ; không cần hồ sơ sửa.', 409, 'NO_CORRECTION_REQUIRED');
  }
  assertDaoTreasurySource(ledger, evidence);
  const current = currentDaoTreasuryRevision(ledger);
  if (current.amountVnd === evidence.amountVnd && current.evidenceHash === evidence.evidenceHash) throw new ApplicationError('Sổ đã khớp chứng từ, không có số liệu cần sửa.', 409, 'NO_CORRECTION_REQUIRED');
  if (ledger.revisions.length >= MAX_LEDGER_REVISIONS) throw new ApplicationError('Nguồn có quá nhiều lần sửa; cần kiểm tra sự cố dữ liệu.', 409, 'CONFLICT');
  const body = { ...evidence, correctionId, beforeRevision: current.revision, beforeHash: daoTreasuryRevisionHash(current), beforeAmountVnd: current.amountVnd, reason };
  try {
    await TreasuryCorrectionModel.create({ ...body, contentHash: treasuryCorrectionContentHash(body), createdBy: userId, createdAt: new Date() });
  } catch (error) {
    if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 11000) throw error;
    const saved = await TreasuryCorrectionModel.findOne({ correctionId }).lean<TreasuryCorrectionRecord>().exec();
    if (!saved || saved.createdBy !== userId || saved.contentHash !== treasuryCorrectionContentHash(body)) throw new ApplicationError('Mã hồ sơ vừa được dùng cho nội dung khác.', 409, 'CONFLICT');
  }
  return { correctionId };
}

/** Domain đối soát riêng, không thể tái sử dụng phiếu thành lệnh chi hoặc recovery Vault. */
export function buildTreasuryCorrectionTypedData(record: TreasuryCorrectionSignature) {
  return { signingRequestId: record.signingRequestId, signer: record.signer,
    domain: { name: 'DcpTreasuryCorrection', version: '1', chainId: record.chainId, verifyingContract: record.vaultAddress },
    types: TREASURY_CORRECTION_TYPES, value: { correctionId: id(record.correctionId), contentHash: record.contentHash,
      committeeEpoch: record.committeeEpoch, nonce: record.nonce, deadline: record.deadline } };
}

/** Kiểm EOA hoặc ERC-1271 ở cùng block quyền, không tin cờ xác nhận từ browser. */
async function verifyCorrectionSignature(record: TreasuryCorrectionSignature, signature: string, context: EmergencyChainContext, blockTag: number): Promise<boolean> {
  const payload = buildTreasuryCorrectionTypedData(record);
  try { if (getAddress(verifyTypedData(payload.domain, payload.types, payload.value, signature)) === record.signer) return true; }
  catch { /* Ví hợp đồng được kiểm ở bước sau. */ }
  try {
    const wallet = new Contract(record.signer, ['function isValidSignature(bytes32,bytes) view returns (bytes4)'], context.provider);
    return String(await wallet.isValidSignature(TypedDataEncoder.hash(payload.domain, payload.types, payload.value), signature, { blockTag })).toLowerCase() === '0x1626ba7e';
  } catch { return false; }
}

/** Challenge cần cùng nội dung, deployment, epoch và chưa hết hạn ở cả hai trường thời gian. */
function matchesCorrection(challenge: TreasuryCorrectionSignature, state: Awaited<ReturnType<typeof correctionState>>): boolean {
  return challenge.correctionId === state.record.correctionId && challenge.contentHash === state.record.contentHash
    && challenge.chainId === state.context.chainId && challenge.vaultAddress.toLowerCase() === state.context.vaultAddress.toLowerCase()
    && challenge.committeeEpoch === state.roster.epoch && challenge.expiresAt.getTime() > Date.now()
    && BigInt(challenge.deadline) > BigInt(Math.floor(Date.now() / 1000));
}

/** Cấp một challenge hiện hành cho mỗi ví; nonce và hạn một giờ được server quyết định. */
export async function prepareTreasuryCorrectionSignature(userId: string, correctionId: string): Promise<ReturnType<typeof buildTreasuryCorrectionTypedData>> {
  const user = await treasuryActor(userId);
  const state = await correctionState(correctionId);
  assertCorrectionOpen(state);
  const signerRole = await correctionSignerRole(user, state.context, state.roster);
  const deadline = Math.floor(Date.now() / 1000) + SIGNATURE_LIFETIME_SECONDS;
  const challenge: TreasuryCorrectionSignature = { signingRequestId: randomUUID(), correctionId, userId,
    signer: getEmergencyGovernanceWallet(user), signerRole, chainId: state.context.chainId, vaultAddress: state.context.vaultAddress,
    contentHash: state.record.contentHash, committeeEpoch: state.roster.epoch, nonce: BigInt(`0x${randomBytes(32).toString('hex')}`).toString(),
    deadline: String(deadline), expiresAt: new Date(deadline * 1000), signature: null };
  await TreasuryCorrectionSignatureModel.findOneAndUpdate({ correctionId, signer: challenge.signer }, { $set: challenge }, { upsert: true, runValidators: true }).exec();
  return buildTreasuryCorrectionTypedData(challenge);
}

/** Kiểm lại toàn bộ nguồn và người ký sau RPC trước consume một lần, chống đổi ví/epoch giữa chừng. */
export async function submitTreasuryCorrectionSignature(userId: string, correctionId: string, signingRequestId: string, signature: string): Promise<void> {
  if (!/^0x(?:[a-fA-F0-9]{2}){1,8192}$/.test(signature)) throw new ApplicationError('Chữ ký không hợp lệ.', 400, 'VALIDATION_ERROR');
  const state = await correctionState(correctionId);
  assertCorrectionOpen(state);
  const challenge = await TreasuryCorrectionSignatureModel.findOne({ signingRequestId, correctionId }).lean<TreasuryCorrectionSignature>().exec();
  const user = await treasuryActor(userId);
  if (!challenge || challenge.signature || challenge.userId !== userId || challenge.signer !== getEmergencyGovernanceWallet(user)
    || challenge.signerRole !== await correctionSignerRole(user, state.context, state.roster) || !matchesCorrection(challenge, state)) throw new ApplicationError('Challenge không khớp hồ sơ hoặc đã dùng.', 409, 'SIGNING_REQUEST_INVALID');
  if (!await verifyCorrectionSignature(challenge, signature, state.context, state.roster.blockTag)) throw new ApplicationError('Chữ ký không hợp lệ.', 403, 'INVALID_SIGNATURE');
  const latest = await correctionState(correctionId);
  assertCorrectionOpen(latest);
  const currentUser = await treasuryActor(userId);
  if (!matchesCorrection(challenge, latest) || getEmergencyGovernanceWallet(currentUser) !== challenge.signer
    || await correctionSignerRole(currentUser, latest.context, latest.roster) !== challenge.signerRole) throw new ApplicationError('Quyền hoặc nội dung đã thay đổi; cần ký lại.', 409, 'SIGNING_REQUEST_INVALID');
  const result = await TreasuryCorrectionSignatureModel.updateOne({ signingRequestId, signature: null, expiresAt: { $gt: new Date() } }, { $set: { signature } }).exec();
  if (result.modifiedCount !== 1) throw new ApplicationError('Challenge đã dùng hoặc hết hạn.', 409, 'SIGNING_REQUEST_INVALID');
}

/** Kiểm một trang bằng tài khoản hiện hành và tối đa năm tác vụ RPC đồng thời. */
async function validateCorrectionSignaturePage(state: Awaited<ReturnType<typeof correctionState>>, candidates: TreasuryCorrectionSignature[]): Promise<TreasuryCorrectionSignature[]> {
  const users = new Map((await findUsersByIds([...new Set(candidates.map(item => item.userId))])).map(user => [user.id, user]));
  const valid: TreasuryCorrectionSignature[] = [];
  for (let offset = 0; offset < candidates.length; offset += SIGNATURE_VERIFY_CONCURRENCY) {
    // Giới hạn fan-out qua từng lô, tránh mở hàng chục RPC ERC-1271/role cùng lúc.
    const batch = await Promise.all(candidates.slice(offset, offset + SIGNATURE_VERIFY_CONCURRENCY).map(async item => {
      if (!matchesCorrection(item, state)) return null;
      try {
        const user = assertTreasuryActor(users.get(item.userId));
        if (getEmergencyGovernanceWallet(user) !== item.signer || await correctionSignerRole(user, state.context, state.roster) !== item.signerRole) return null;
        return await verifyCorrectionSignature(item, item.signature!, state.context, state.roster.blockTag) ? item : null;
      } catch (error) {
        if (error instanceof ApplicationError && error.statusCode === 403) return null;
        throw error;
      }
    }));
    valid.push(...batch.filter((item): item is TreasuryCorrectionSignature => item !== null));
  }
  return valid;
}

/** Đọc keyset đến đủ quorum hoặc hết phiếu; phiếu cũ không được che khuất năm ghế hiện hành. */
async function validCorrectionSignatures(state: Awaited<ReturnType<typeof correctionState>>): Promise<TreasuryCorrectionSignature[]> {
  const valid: TreasuryCorrectionSignature[] = [];
  const deadline = Date.now() + SIGNATURE_SCAN_BUDGET_MS;
  let cursor: string | undefined;
  while (true) {
    if (Date.now() >= deadline) throw new ApplicationError('Chưa kiểm tra xong chữ ký, vui lòng thử lại.', 503, 'SIGNING_UNAVAILABLE');
    const candidates = await TreasuryCorrectionSignatureModel.find({ correctionId: state.record.correctionId, committeeEpoch: state.roster.epoch,
      signature: { $ne: null }, expiresAt: { $gt: new Date() }, ...(cursor ? { signer: { $gt: cursor } } : {}),
      $or: [{ signer: { $in: state.roster.addresses } }, { signerRole: 'REGULATORY' }] })
      .select('-_id -__v').sort({ signer: 1 }).limit(SIGNATURE_PAGE_SIZE).maxTimeMS(5000).lean<TreasuryCorrectionSignature[]>().exec();
    if (!candidates.length) break;
    const page = await validateCorrectionSignaturePage(state, candidates);
    if (Date.now() >= deadline) throw new ApplicationError('Chưa kiểm tra xong chữ ký, vui lòng thử lại.', 503, 'SIGNING_UNAVAILABLE');
    const current = valid.filter(item => matchesCorrection(item, state));
    valid.splice(0, valid.length, ...current);
    for (const item of page) {
      if (!matchesCorrection(item, state)) continue;
      // Chỉ giữ một Regulatory hợp lệ cùng tối đa năm ghế, không tích lũy mọi phiếu vào bộ nhớ.
      if (item.signerRole !== 'REGULATORY' || !valid.some(signature => signature.signerRole === 'REGULATORY')) valid.push(item);
    }
    if (state.roster.addresses.every(address => valid.some(item => item.signer === address))
      && valid.some(item => item.signerRole === 'REGULATORY')) break;
    if (candidates.length < SIGNATURE_PAGE_SIZE) break;
    cursor = candidates[candidates.length - 1].signer;
  }
  if (Date.now() >= deadline) throw new ApplicationError('Chưa kiểm tra xong chữ ký, vui lòng thử lại.', 503, 'SIGNING_UNAVAILABLE');
  // Giữ thứ tự ghế ổn định cho DTO và lịch sử, không phụ thuộc thứ tự keyset của Mongo.
  return valid.filter(item => matchesCorrection(item, state)).sort((left, right) =>
    (left.signerRole === 'REGULATORY' ? 5 : state.roster.addresses.indexOf(left.signer))
    - (right.signerRole === 'REGULATORY' ? 5 : state.roster.addresses.indexOf(right.signer)));
}

/** Giữ đúng năm ghế và một Regulatory, không cho sáu chữ ký bất kỳ thay thế ngưỡng quản trị. */
function correctionQuorum(state: Awaited<ReturnType<typeof correctionState>>, signatures: TreasuryCorrectionSignature[]): TreasuryCorrectionSignature[] {
  const committee = state.roster.addresses.map(address => signatures.find(item => item.signer === address && item.signerRole !== 'REGULATORY'));
  const regulatory = signatures.find(item => item.signerRole === 'REGULATORY' && !state.roster.addresses.includes(item.signer));
  if (committee.some(item => !item) || !regulatory) throw new ApplicationError('Cần đủ 5/5 Ủy ban và một Regulatory độc lập.', 409, 'SIGNATURES_REQUIRED');
  const complete = [...committee, regulatory] as TreasuryCorrectionSignature[];
  if (new Set(complete.map(item => item.signer)).size !== 6 || new Set(complete.map(item => item.userId)).size !== 6) throw new ApplicationError('Cần sáu người ký với sáu ví độc lập.', 409, 'SIGNATURES_REQUIRED');
  return complete;
}

/** Áp dụng bằng một CAS trên sổ, lưu sáu bản ký cùng revision mới; không sửa/xóa bản trước hoặc phát giao dịch tiền. */
export async function applyTreasuryCorrection(userId: string, correctionId: string): Promise<void> {
  await treasuryActor(userId, true);
  const state = await correctionState(correctionId);
  if (state.applied) return;
  assertCorrectionOpen(state);
  correctionQuorum(state, await validCorrectionSignatures(state));
  // RPC xác minh có thể kéo dài: đọc lại nguồn, quyền và chữ ký trước CAS cuối cùng.
  const latest = await correctionState(correctionId);
  if (latest.applied) return;
  assertCorrectionOpen(latest);
  await treasuryActor(userId, true);
  const signatures = correctionQuorum(latest, await validCorrectionSignatures(latest));
  const finalRoster = await correctionRoster(latest.context);
  if (finalRoster.paused || finalRoster.epoch !== latest.roster.epoch || finalRoster.addresses.join(',') !== latest.roster.addresses.join(',')
    || finalRoster.roles.join(',') !== latest.roster.roles.join(',') || latest.roster.epoch !== state.roster.epoch
    || signatures.some(item => !matchesCorrection(item, latest))) throw new ApplicationError('Nhiệm kỳ hoặc chữ ký đã đổi; cần ký lại.', 409, 'SIGNING_REQUEST_INVALID');
  const finalUsers = new Map((await findUsersByIds(signatures.map(item => item.userId))).map(user => [user.id, user]));
  await Promise.all(signatures.map(async item => {
    const user = assertTreasuryActor(finalUsers.get(item.userId));
    if (getEmergencyGovernanceWallet(user) !== item.signer || await correctionSignerRole(user, latest.context, finalRoster) !== item.signerRole) throw new ApplicationError('Người ký vừa thay đổi quyền hoặc ví.', 409, 'SIGNING_REQUEST_INVALID');
  }));
  if (signatures.some(item => !matchesCorrection(item, latest))) throw new ApplicationError('Chữ ký vừa hết hạn; cần ký lại.', 409, 'SIGNING_REQUEST_INVALID');
  const revision = { revision: latest.ledger.revision + 1, amountVnd: latest.record.amountVnd, evidenceHash: latest.record.evidenceHash,
    recordedAt: new Date(), correctionId, reason: latest.record.reason, signatures };
  const result = await DaoTreasuryLedgerModel.updateOne({ fundingId: latest.record.fundingId, sourceKey: latest.record.sourceKey,
    revision: latest.record.beforeRevision, revisions: latest.ledger.revisions }, { $inc: { revision: 1 }, $push: { revisions: revision } }, { runValidators: true }).exec();
  if (result.modifiedCount !== 1) {
    const saved = await DaoTreasuryLedgerModel.findOne({ fundingId: latest.record.fundingId }).lean<DaoTreasuryLedgerRecord>().exec();
    if (!saved?.revisions.some(item => item.correctionId === correctionId)) throw new ApplicationError('Nguồn vừa được sửa bởi hồ sơ khác; hãy tải lại.', 409, 'CONFLICT');
  }
}

/** Trả bản trước/sau và chứng từ dạng hash, không trả payload ngân hàng hoặc chữ ký riêng tư. */
export async function getTreasuryCorrection(userId: string, correctionId: string) {
  await treasuryActor(userId);
  const state = await correctionState(correctionId);
  const valid = state.applied ? state.applied.signatures : await validCorrectionSignatures(state);
  const { createdBy: _createdBy, ...record } = state.record;
  // DTO liệt kê tường minh để Mongoose _id hoặc trường bổ sung không lọt ra API.
  return { correctionId: record.correctionId, fundingId: record.fundingId, sourceKey: record.sourceKey,
    chainId: record.chainId, vaultAddress: record.vaultAddress, treasuryAccountHash: record.treasuryAccountHash,
    beforeRevision: record.beforeRevision, beforeHash: record.beforeHash, beforeAmountVnd: record.beforeAmountVnd,
    amountVnd: record.amountVnd, evidenceHash: record.evidenceHash, reason: record.reason, contentHash: record.contentHash, createdAt: record.createdAt,
    status: state.applied ? 'APPLIED' as const : state.superseded ? 'SUPERSEDED' as const : 'PENDING' as const,
    committeeEpoch: state.applied?.signatures[0]?.committeeEpoch ?? state.roster.epoch, paused: state.roster.paused,
    committeeSigners: valid.filter(item => item.signerRole !== 'REGULATORY').map(item => item.signer),
    regulatorySigned: valid.some(item => item.signerRole === 'REGULATORY') };
}

/** Phân trang danh sách nhẹ; chỉ detail mới thực hiện RPC kiểm đủ sáu phiếu. */
export async function listTreasuryCorrections(userId: string, page: number) {
  await treasuryActor(userId);
  if (!Number.isSafeInteger(page) || page < 1 || page > 10000) throw new ApplicationError('Trang không hợp lệ.', 400, 'VALIDATION_ERROR');
  const records = await TreasuryCorrectionModel.find({}).select('correctionId fundingId amountVnd createdAt -_id').sort({ createdAt: -1, correctionId: 1 }).skip((page - 1) * 25).limit(25).lean().exec();
  return { items: records, page };
}
