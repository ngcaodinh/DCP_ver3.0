import { randomUUID } from 'node:crypto';
import { id } from 'ethers';
import mongoose, { type ClientSession } from 'mongoose';
import { ApplicationError } from '../utils/applicationError';
import {
  OperatingFeeReservationLockModel,
  OperatingFeeReservationModel,
  type OperatingFeeReservationOwnerKind,
  type OperatingFeeReservationRecord
} from '../models/operatingFeeReservationModel';
import { OperatingFundingModel } from '../models/operatingFundingModel';
import { claimEmergencyPayout, findEmergencyExecution } from '../models/emergencyExecutionModel';
import { findDisbursementByRequestId } from '../models/disbursementModel';

interface ReservationOwnerInput {
  ownerKind: OperatingFeeReservationOwnerKind;
  ownerId: string;
  treasuryAccountHash: string;
  amountVnd: string;
  capEvidenceReference: string;
  capEvidenceHash: string;
}

export interface VerifiedOperatingFeeReservationInput {
  disbursementRequestId: string;
  organizationOwnerId: string;
  organizationTreasuryAccountHash: string;
  organizationAmountVnd: string;
  organizationCapEvidenceReference: string;
  organizationCapEvidenceHash: string;
  systemTreasuryAccountHash: string;
  systemAmountVnd: string;
  systemCapEvidenceReference: string;
  systemCapEvidenceHash: string;
}

export interface OperatingFeeReservationResult {
  disbursementRequestId: string;
  organizationReservationId: string;
  systemReservationId: string;
  organizationAmountVnd: string;
  systemAmountVnd: string;
  idempotent: boolean;
}

export interface OperatingFeeReservationSettlementInput {
  disbursementRequestId: string;
  organizationOwnerId: string;
  organizationTreasuryAccountHash: string;
  systemTreasuryAccountHash: string;
  settlementEvidenceId: string;
  organizationSettledVnd: string;
  systemSettledVnd: string;
}

export interface OperatingFeeReservationNetInput {
  disbursementRequestId: string;
  organizationOwnerId: string;
  organizationTreasuryAccountHash: string;
  organizationNetVnd: string;
  systemTreasuryAccountHash: string;
  systemNetVnd: string;
}

export interface OperatingFeeReservationReleaseInput {
  disbursementRequestId: string;
  releaseEvidenceReference: string;
  releaseEvidenceHash: string;
}

interface OwnerBalance {
  owner: ReservationOwnerInput;
  confirmedVnd: bigint;
  heldVnd: bigint;
  spentVnd: bigint;
}

/** Chạy CAS claim nội bộ cùng kiểm phí; callback chỉ ghi Mongo, không gọi provider/RPC vì có thể retry. */
export async function withOperatingFeeReservationClaim<T>(
  requestId: string,
  organizationOwnerId: string,
  claim: (session?: ClientSession) => Promise<T>
): Promise<T> {
  if (process.env.ENABLE_OPERATING_FEE_LEDGER !== 'true') return claim();
  readText(requestId, 'requestId');
  readText(organizationOwnerId, 'organizationOwnerId');
  const treasuryAccount = process.env.PAYOS_TREASURY_ACCOUNT_NUMBER?.trim();
  if (!treasuryAccount) throw new ApplicationError('Chưa cấu hình tài khoản nguồn phí.', 503, 'SIGNING_UNAVAILABLE');
  const accountHash = id(treasuryAccount);
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(async () => {
      // Cùng khóa với reserve/release/settle; retry transaction đọc lại trạng thái sau bên thắng.
      await acquireAccountLock(session, accountHash);
      const reservations = await OperatingFeeReservationModel.find({ disbursementRequestId: requestId })
        .session(session).lean<OperatingFeeReservationRecord[]>().exec();
      const organization = reservations.find(item => item.ownerKind === 'ORGANIZATION');
      const system = reservations.find(item => item.ownerKind === 'SYSTEM');
      if (reservations.length !== 2 || !organization || !system || organization.ownerId !== organizationOwnerId
        || system.ownerId !== 'SYSTEM' || organizationOwnerId === 'SYSTEM'
        || reservations.some(item => item.status !== 'HELD' || item.treasuryAccountHash !== accountHash
          || readVnd(item.reservedVnd, 'reservedVnd') < 0n || !item.capEvidenceReference || !item.capEvidenceHash)) {
        throw new ApplicationError('Giữ phí không khớp chủ tiền, tài khoản hoặc trạng thái HELD.', 409, 'OPERATING_FEE_RESERVATION_REQUIRED');
      }
      return claim(session);
    });
  } finally { await session.endSession(); }
}

/** Gắn giữ phí với claim CERF trong cùng transaction; khóa tài khoản loại trừ giải phóng đồng thời. */
export async function claimEmergencyPayoutWithOperatingFees(requestId: string, organizationOwnerId: string): Promise<boolean> {
  return withOperatingFeeReservationClaim(requestId, organizationOwnerId, session => claimEmergencyPayout(requestId, session));
}

const MAXIMUM_VND_AMOUNT = (1n << 256n) - 1n;
const BALANCE_PAGE_SIZE = 50;
const BALANCE_QUERY_TIMEOUT_MS = 5000;

/** Từ chối định danh rỗng hoặc bị biến đổi bởi khoảng trắng ở biên. */
function readText(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 200 || value.trim() !== value) {
    throw new ApplicationError(`${field} không hợp lệ.`, 400, 'VALIDATION_ERROR');
  }
  return value;
}

/** Đọc VNĐ nguyên chính tắc, giữ nguyên độ chính xác trong miền uint256. */
function readVnd(value: unknown, field: string): bigint {
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,77})$/.test(value)) {
    throw new ApplicationError(`${field} phải là VNĐ nguyên không âm.`, 400, 'VALIDATION_ERROR');
  }
  const amount = BigInt(value);
  if (amount > MAXIMUM_VND_AMOUNT) throw new ApplicationError(`${field} vượt miền hỗ trợ.`, 400, 'VALIDATION_ERROR');
  return amount;
}

/** Tách hai nguồn kinh phí, không gộp tiền của tổ chức vào phần hệ thống. */
function ownerInputs(input: VerifiedOperatingFeeReservationInput): ReservationOwnerInput[] {
  return [
    { ownerKind: 'ORGANIZATION', ownerId: input.organizationOwnerId, treasuryAccountHash: input.organizationTreasuryAccountHash,
      amountVnd: input.organizationAmountVnd, capEvidenceReference: input.organizationCapEvidenceReference, capEvidenceHash: input.organizationCapEvidenceHash },
    { ownerKind: 'SYSTEM', ownerId: 'SYSTEM', treasuryAccountHash: input.systemTreasuryAccountHash,
      amountVnd: input.systemAmountVnd, capEvidenceReference: input.systemCapEvidenceReference, capEvidenceHash: input.systemCapEvidenceHash }
  ];
}

/** Kiểm tra cấu trúc yêu cầu; bước này không xác thực chứng từ ngân hàng. */
function validateReservationInput(input: VerifiedOperatingFeeReservationInput): void {
  readText(input.disbursementRequestId, 'disbursementRequestId');
  for (const owner of ownerInputs(input)) {
    readText(owner.ownerId, 'ownerId'); readText(owner.treasuryAccountHash, 'treasuryAccountHash');
    readText(owner.capEvidenceReference, 'capEvidenceReference'); readText(owner.capEvidenceHash, 'capEvidenceHash');
    readVnd(owner.amountVnd, 'amountVnd');
  }
  if (input.organizationOwnerId === 'SYSTEM') throw new ApplicationError('Chủ tiền tổ chức không được dùng định danh SYSTEM.', 400, 'VALIDATION_ERROR');
  if (input.organizationCapEvidenceReference === input.systemCapEvidenceReference) {
    throw new ApplicationError('Evidence trần phí phải có định danh riêng cho từng owner.', 400, 'VALIDATION_ERROR');
  }
}

/** Chỉ cho retry khi toàn bộ nội dung giữ chỗ vẫn trùng với bản đầu. */
function contextMatches(record: OperatingFeeReservationRecord, owner: ReservationOwnerInput, requestId: string): boolean {
  return record.disbursementRequestId === requestId && record.ownerKind === owner.ownerKind && record.ownerId === owner.ownerId
    && record.treasuryAccountHash === owner.treasuryAccountHash && record.reservedVnd === owner.amountVnd
    && record.capEvidenceReference === owner.capEvidenceReference && record.capEvidenceHash === owner.capEvidenceHash;
}

/** Khởi tạo khóa trước transaction để hai tài khoản mới không tranh upsert trong snapshot. */
async function ensureAccountLock(accountHash: string): Promise<void> {
  try {
    await OperatingFeeReservationLockModel.updateOne(
      { scopeKey: accountHash },
      { $setOnInsert: { scopeKey: accountHash, treasuryAccountHash: accountHash, revision: 0, updatedAt: new Date() } },
      { upsert: true, runValidators: true }
    ).exec();
  } catch (error) {
    // Chỉ bỏ qua xung đột tạo đúng khóa đã được tiến trình khác lưu thành công.
    if (!(error instanceof mongoose.mongo.MongoServerError) || error.code !== 11000
      || !await OperatingFeeReservationLockModel.exists({ scopeKey: accountHash, treasuryAccountHash: accountHash })) throw error;
  }
}

/** Mọi chuyển trạng thái cùng tài khoản phải ghi khóa này để Mongo retry khi tranh chấp. */
async function acquireAccountLock(session: ClientSession, accountHash: string): Promise<void> {
  const updated = await OperatingFeeReservationLockModel.updateOne(
    { scopeKey: accountHash, treasuryAccountHash: accountHash },
    { $inc: { revision: 1 }, $set: { updatedAt: new Date() } },
    { runValidators: true, session }
  ).exec();
  if (updated.matchedCount !== 1) throw new ApplicationError('Chưa có khóa tài khoản kinh phí.', 409, 'CONFLICT');
}

/** Cộng theo trang trong cùng snapshot; khoản đã chi không trở thành tiền khả dụng khi hết HELD. */
async function readBalance(
  session: ClientSession,
  scope: { treasuryAccountHash: string; ownerKind?: OperatingFeeReservationOwnerKind; ownerId?: string }
): Promise<{ confirmedVnd: bigint; heldVnd: bigint; spentVnd: bigint }> {
  let confirmedVnd = 0n;
  let afterId: mongoose.Types.ObjectId | undefined;
  // Session transaction không hỗ trợ truy vấn song song; trang sau phụ thuộc cursor trang trước.
  while (true) {
    const funding = await OperatingFundingModel.find({ ...scope, bankConfirmedAt: { $ne: null }, ...(afterId ? { _id: { $gt: afterId } } : {}) })
      .select('_id amountVnd').sort({ _id: 1 }).limit(BALANCE_PAGE_SIZE).session(session)
      .lean<Array<{ _id: mongoose.Types.ObjectId; amountVnd: number }>>().maxTimeMS(BALANCE_QUERY_TIMEOUT_MS).exec();
    for (const item of funding) {
      if (!Number.isSafeInteger(item.amountVnd) || item.amountVnd < 0) throw new ApplicationError('Nguồn kinh phí có số tiền không an toàn.', 409, 'CONFLICT');
      confirmedVnd += BigInt(item.amountVnd);
    }
    if (funding.length < BALANCE_PAGE_SIZE) break;
    afterId = funding[funding.length - 1]._id;
  }
  let heldVnd = 0n;
  let spentVnd = 0n;
  afterId = undefined;
  while (true) {
    const reservations = await OperatingFeeReservationModel.find({ ...scope, status: { $in: ['HELD', 'SETTLED'] }, ...(afterId ? { _id: { $gt: afterId } } : {}) })
      .select('_id status reservedVnd settledVnd').sort({ _id: 1 }).limit(BALANCE_PAGE_SIZE).session(session)
      .lean<Array<{ _id: mongoose.Types.ObjectId; status: 'HELD' | 'SETTLED'; reservedVnd: string; settledVnd: string }>>()
      .maxTimeMS(BALANCE_QUERY_TIMEOUT_MS).exec();
    for (const item of reservations) {
      if (item.status === 'HELD') heldVnd += readVnd(item.reservedVnd, 'reservedVnd');
      else spentVnd += readVnd(item.settledVnd, 'settledVnd');
    }
    if (reservations.length < BALANCE_PAGE_SIZE) break;
    afterId = reservations[reservations.length - 1]._id;
  }
  return { confirmedVnd, heldVnd, spentVnd };
}

/** Trả lỗi nghiệp vụ khi nguồn còn lại không đủ giữ chỗ mới. */
function insufficientFunds(): ApplicationError {
  return new ApplicationError('Kinh phí phí đã xác nhận không đủ; không được gửi lệnh chuyển tiền.', 409, 'INSUFFICIENT_OPERATING_FUNDS');
}

/** Đọc cặp giữ chỗ của một yêu cầu trong snapshot hiện tại. */
async function readExistingReservations(session: ClientSession, input: VerifiedOperatingFeeReservationInput): Promise<OperatingFeeReservationRecord[]> {
  return OperatingFeeReservationModel.find({ disbursementRequestId: input.disbursementRequestId }).session(session).lean<OperatingFeeReservationRecord[]>().exec();
}

/** Giữ chỗ theo tài khoản; caller phải xác minh cap/chủ tiền, hàm chưa gắn với intent dispatch. */
export async function reserveVerifiedOperatingFeeSources(input: VerifiedOperatingFeeReservationInput): Promise<OperatingFeeReservationResult> {
  validateReservationInput(input);
  const owners = ownerInputs(input);
  const accountHashes = [...new Set(owners.map(owner => owner.treasuryAccountHash))].sort();
  await Promise.all(accountHashes.map(ensureAccountLock));
  const session = await mongoose.startSession();
  let result: OperatingFeeReservationResult | undefined;
  try {
    await session.withTransaction(async () => {
      for (const accountHash of accountHashes) await acquireAccountLock(session, accountHash);
      const existing = await readExistingReservations(session, input);
      if (existing.length > 0) {
        if (existing.length !== owners.length || owners.some(owner => {
          const record = existing.find(item => item.ownerKind === owner.ownerKind);
          return !record || record.status !== 'HELD' || !contextMatches(record, owner, input.disbursementRequestId);
        })) throw new ApplicationError('Reservation đã có nội dung hoặc trạng thái khác.', 409, 'CONFLICT');
        result = { disbursementRequestId: input.disbursementRequestId, organizationReservationId: existing.find(item => item.ownerKind === 'ORGANIZATION')!.reservationId,
          systemReservationId: existing.find(item => item.ownerKind === 'SYSTEM')!.reservationId, organizationAmountVnd: input.organizationAmountVnd, systemAmountVnd: input.systemAmountVnd, idempotent: true };
        return;
      }
      // Mongo session không hỗ trợ thao tác song song trong cùng transaction.
      const balances: OwnerBalance[] = [];
      for (const owner of owners) balances.push({ owner, ...await readBalance(session, {
        ownerKind: owner.ownerKind, ownerId: owner.ownerId, treasuryAccountHash: owner.treasuryAccountHash
      }) });
      const accountTotals = new Map<string, { confirmedVnd: bigint; heldVnd: bigint; spentVnd: bigint }>();
      for (const accountHash of accountHashes) accountTotals.set(accountHash, await readBalance(session, { treasuryAccountHash: accountHash }));
      const requestedByAccount = new Map<string, bigint>();
      for (const owner of owners) {
        const balance = balances.find(item => item.owner.ownerKind === owner.ownerKind)!;
        const requested = readVnd(owner.amountVnd, 'amountVnd');
        if (requested > balance.confirmedVnd - balance.heldVnd - balance.spentVnd) throw insufficientFunds();
        requestedByAccount.set(owner.treasuryAccountHash, (requestedByAccount.get(owner.treasuryAccountHash) || 0n) + requested);
      }
      for (const [accountHash, requested] of requestedByAccount) {
        const total = accountTotals.get(accountHash)!;
        if (requested > total.confirmedVnd - total.heldVnd - total.spentVnd) throw insufficientFunds();
      }
      const now = new Date();
      const records: OperatingFeeReservationRecord[] = owners.map(owner => ({
        reservationId: randomUUID(), disbursementRequestId: input.disbursementRequestId, ownerKind: owner.ownerKind, ownerId: owner.ownerId,
        treasuryAccountHash: owner.treasuryAccountHash, reservedVnd: owner.amountVnd, settledVnd: '0', status: 'HELD',
        capEvidenceReference: owner.capEvidenceReference, capEvidenceHash: owner.capEvidenceHash, settlementEvidenceId: null,
        releaseEvidenceReference: null, releaseEvidenceHash: null, createdAt: now, updatedAt: now
      }));
      await OperatingFeeReservationModel.insertMany(records, { session, ordered: true });
      result = { disbursementRequestId: input.disbursementRequestId, organizationReservationId: records[0].reservationId, systemReservationId: records[1].reservationId,
        organizationAmountVnd: input.organizationAmountVnd, systemAmountVnd: input.systemAmountVnd, idempotent: false };
    });
    if (!result) throw new ApplicationError('Không tạo được reservation phí.', 500, 'INTERNAL_ERROR');
    return result;
  } finally { await session.endSession(); }
}

/** Chốt đúng chủ tiền/tài khoản trong transaction của caller; không tự xác minh proof ngân hàng. */
export async function settleOperatingFeeReservationsInSession(
  session: ClientSession,
  input: OperatingFeeReservationSettlementInput
): Promise<void> {
  if (!session.inTransaction()) throw new ApplicationError('Chốt phí phải nằm trong transaction đang mở.', 409, 'ATOMIC_EVIDENCE_REQUIRED');
  readText(input.disbursementRequestId, 'disbursementRequestId'); readText(input.settlementEvidenceId, 'settlementEvidenceId');
  readText(input.organizationOwnerId, 'organizationOwnerId');
  readText(input.organizationTreasuryAccountHash, 'organizationTreasuryAccountHash');
  readText(input.systemTreasuryAccountHash, 'systemTreasuryAccountHash');
  if (input.organizationOwnerId === 'SYSTEM') throw new ApplicationError('Chủ tiền tổ chức không được dùng định danh SYSTEM.', 400, 'VALIDATION_ERROR');
  const organizationSettled = readVnd(input.organizationSettledVnd, 'organizationSettledVnd');
  const systemSettled = readVnd(input.systemSettledVnd, 'systemSettledVnd');
  const reservations = await OperatingFeeReservationModel.find({ disbursementRequestId: input.disbursementRequestId }).session(session).lean<OperatingFeeReservationRecord[]>().exec();
  const organization = reservations.find(item => item.ownerKind === 'ORGANIZATION');
  const system = reservations.find(item => item.ownerKind === 'SYSTEM');
  if (reservations.length !== 2 || !organization || !system) throw new ApplicationError('Reservation phí chưa đầy đủ.', 409, 'CONFLICT');
  if (organization.ownerId !== input.organizationOwnerId || system.ownerId !== 'SYSTEM'
    || organization.treasuryAccountHash !== input.organizationTreasuryAccountHash
    || system.treasuryAccountHash !== input.systemTreasuryAccountHash) {
    throw new ApplicationError('Reservation không khớp chủ tiền hoặc tài khoản của sổ phí.', 409, 'CONFLICT');
  }
  // Cùng thứ tự khóa với reserve/release để mọi biến động số dư được tuần tự hóa.
  for (const accountHash of [...new Set(reservations.map(item => item.treasuryAccountHash))].sort()) await acquireAccountLock(session, accountHash);
  const settledByOwner = new Map<OperatingFeeReservationOwnerKind, bigint>([['ORGANIZATION', organizationSettled], ['SYSTEM', systemSettled]]);
  for (const reservation of reservations) {
    const settled = settledByOwner.get(reservation.ownerKind);
    if (settled === undefined) throw new ApplicationError('Reservation có owner không hợp lệ.', 409, 'CONFLICT');
    if (settled > readVnd(reservation.reservedVnd, 'reservedVnd')) throw new ApplicationError('Phí thực vượt số đã giữ chỗ.', 409, 'CONFLICT');
    if (reservation.status === 'SETTLED') {
      if (reservation.settlementEvidenceId !== input.settlementEvidenceId || reservation.settledVnd !== settled.toString()) throw new ApplicationError('Reservation đã chốt bằng evidence khác.', 409, 'CONFLICT');
      continue;
    }
    if (reservation.status !== 'HELD') throw new ApplicationError('Reservation không còn ở trạng thái HELD.', 409, 'CONFLICT');
    const updated = await OperatingFeeReservationModel.updateOne(
      { reservationId: reservation.reservationId, status: 'HELD' },
      { $set: { status: 'SETTLED', settledVnd: settled.toString(), settlementEvidenceId: input.settlementEvidenceId, updatedAt: new Date() } },
      { session }
    ).exec();
    if (updated.modifiedCount !== 1) throw new ApplicationError('Reservation vừa thay đổi; cần đối soát lại.', 409, 'CONFLICT');
  }
}

/** Chốt giữ chỗ trong transaction riêng cho các luồng không có sổ evidence đi kèm. */
export async function settleOperatingFeeReservations(input: OperatingFeeReservationSettlementInput): Promise<void> {
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => settleOperatingFeeReservationsInSession(session, input));
  } finally { await session.endSession(); }
}

/** Đồng bộ phí ròng sau hoàn vào reservation đã SETTLED trong transaction evidence. */
export async function syncOperatingFeeReservationNetInSession(
  session: ClientSession,
  input: OperatingFeeReservationNetInput
): Promise<void> {
  if (!session.inTransaction()) throw new ApplicationError('Đồng bộ hoàn phí phải nằm trong transaction đang mở.', 409, 'ATOMIC_EVIDENCE_REQUIRED');
  readText(input.disbursementRequestId, 'disbursementRequestId');
  readText(input.organizationOwnerId, 'organizationOwnerId');
  readText(input.organizationTreasuryAccountHash, 'organizationTreasuryAccountHash');
  readText(input.systemTreasuryAccountHash, 'systemTreasuryAccountHash');
  const organizationNet = readVnd(input.organizationNetVnd, 'organizationNetVnd');
  const systemNet = readVnd(input.systemNetVnd, 'systemNetVnd');
  if (input.organizationOwnerId === 'SYSTEM') throw new ApplicationError('Chủ tiền tổ chức không được dùng định danh SYSTEM.', 400, 'VALIDATION_ERROR');
  const reservations = await OperatingFeeReservationModel.find({ disbursementRequestId: input.disbursementRequestId }).session(session).lean<OperatingFeeReservationRecord[]>().exec();
  const organization = reservations.find(item => item.ownerKind === 'ORGANIZATION');
  const system = reservations.find(item => item.ownerKind === 'SYSTEM');
  if (reservations.length !== 2 || !organization || !system) throw new ApplicationError('Reservation phí chưa đầy đủ.', 409, 'CONFLICT');
  if (organization.ownerId !== input.organizationOwnerId || system.ownerId !== 'SYSTEM'
    || organization.treasuryAccountHash !== input.organizationTreasuryAccountHash
    || system.treasuryAccountHash !== input.systemTreasuryAccountHash) {
    throw new ApplicationError('Reservation không khớp chủ tiền hoặc tài khoản của sổ phí.', 409, 'CONFLICT');
  }
  const netByOwner = new Map<OperatingFeeReservationOwnerKind, bigint>([['ORGANIZATION', organizationNet], ['SYSTEM', systemNet]]);
  for (const reservation of [organization, system]) {
    if (reservation.status !== 'SETTLED') throw new ApplicationError('Chỉ được hoàn phí cho reservation đã chốt.', 409, 'CONFLICT');
    const current = readVnd(reservation.settledVnd, 'settledVnd');
    const next = netByOwner.get(reservation.ownerKind)!;
    if (next > current) throw new ApplicationError('Phí ròng sau hoàn không được lớn hơn phí đã chốt.', 409, 'CONFLICT');
  }
  for (const accountHash of [...new Set(reservations.map(item => item.treasuryAccountHash))].sort()) await acquireAccountLock(session, accountHash);
  for (const reservation of [organization, system]) {
    const next = netByOwner.get(reservation.ownerKind)!.toString();
    if (reservation.settledVnd === next) continue;
    const updated = await OperatingFeeReservationModel.updateOne(
      { reservationId: reservation.reservationId, status: 'SETTLED', settledVnd: reservation.settledVnd },
      { $set: { settledVnd: next, updatedAt: new Date() } },
      { session }
    ).exec();
    if (updated.modifiedCount !== 1) throw new ApplicationError('Reservation hoàn phí vừa thay đổi; cần thử lại.', 409, 'CONFLICT');
  }
}

/** Giải phóng nội bộ; caller phải xác minh chưa chuyển/không thể thành công muộn, không gọi vì timeout. */
export async function releaseOperatingFeeReservations(input: OperatingFeeReservationReleaseInput): Promise<void> {
  readText(input.disbursementRequestId, 'disbursementRequestId'); readText(input.releaseEvidenceReference, 'releaseEvidenceReference'); readText(input.releaseEvidenceHash, 'releaseEvidenceHash');
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const reservations = await OperatingFeeReservationModel.find({ disbursementRequestId: input.disbursementRequestId }).session(session).lean<OperatingFeeReservationRecord[]>().exec();
      if (reservations.length !== 2) throw new ApplicationError('Reservation phí chưa đầy đủ.', 409, 'CONFLICT');
      // Không cho reserve quan sát số dư giữa hai lần giải phóng của cùng yêu cầu.
      for (const accountHash of [...new Set(reservations.map(item => item.treasuryAccountHash))].sort()) await acquireAccountLock(session, accountHash);
      const execution = await findEmergencyExecution(input.disbursementRequestId, session);
      if (execution && (execution.payoutStartedAt || execution.payoutStatus !== 'NOT_STARTED' || execution.providerTransactionId || execution.finalizedTransactionHash)) {
        throw new ApplicationError('CERF đã bắt đầu chi; phải giữ phí để đối soát, không được giải phóng.', 409, 'CONFLICT');
      }
      const normal = await findDisbursementByRequestId(input.disbursementRequestId, session);
      if (normal && (normal.payosTransferAttemptCount > 0 || normal.payosTransferId || normal.finalizeTransactionHash
        || normal.finalizeSubmittedTransactionHash || normal.status === 'COMPLETED'
        || normal.payosTransferStatus)) {
        throw new ApplicationError('Khoản chi thường đã bắt đầu; phải giữ phí để đối soát, không được giải phóng.', 409, 'CONFLICT');
      }
      for (const reservation of reservations) {
        if (reservation.status === 'RELEASED') {
          if (reservation.releaseEvidenceReference !== input.releaseEvidenceReference || reservation.releaseEvidenceHash !== input.releaseEvidenceHash) throw new ApplicationError('Reservation đã giải phóng bằng evidence khác.', 409, 'CONFLICT');
          continue;
        }
        if (reservation.status !== 'HELD') throw new ApplicationError('Không được giải phóng reservation đã chốt.', 409, 'CONFLICT');
        const updated = await OperatingFeeReservationModel.updateOne(
          { reservationId: reservation.reservationId, status: 'HELD' },
          { $set: { status: 'RELEASED', releaseEvidenceReference: input.releaseEvidenceReference, releaseEvidenceHash: input.releaseEvidenceHash, updatedAt: new Date() } },
          { session }
        ).exec();
        if (updated.modifiedCount !== 1) throw new ApplicationError('Reservation vừa thay đổi; cần đối soát lại.', 409, 'CONFLICT');
      }
    });
  } finally { await session.endSession(); }
}
