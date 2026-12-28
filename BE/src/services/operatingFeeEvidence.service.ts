import mongoose, { type ClientSession } from 'mongoose';
import { ApplicationError } from '../utils/applicationError';
import { assertOperatingFeeRequestBinding, verifyOperatingFeeRequestBinding } from './operatingFeeRequestBinding.service';
import { settleOperatingFeeReservationsInSession, syncOperatingFeeReservationNetInSession } from './operatingFeeReservation.service';
import {
  allocateDisbursementTransferFee,
  allocateDisbursementTransferFeeRefund
} from '../utils/disbursementTransferFee';
import {
  OperatingFeeEvidenceModel,
  OperatingFeeLedgerAccountModel,
  OperatingFeeLedgerEntryModel,
  type OperatingFeeEvidenceEvent,
  type OperatingFeeEvidenceRecord,
  type OperatingFeeLedgerAccountRecord,
  type OperatingFeeLedgerEntryRecord,
  type OperatingFeeOwnerKind
} from '../models/operatingFeeEvidenceModel';

export interface VerifiedOperatingFeeEvidenceInput {
  evidenceId: string;
  disbursementRequestId: string;
  providerTransferId: string;
  sourceReference: string;
  event: OperatingFeeEvidenceEvent;
  approvedAmountVnd: string;
  actualFeeVnd: string;
  refundVnd: string;
  evidenceHash: string;
  occurredAt: Date;
  proof: { data: Record<string, unknown>; signature: string };
  organizationOwnerId: string;
  organizationTreasuryAccountHash: string;
  systemTreasuryAccountHash: string;
}

export interface OperatingFeeLedgerWriteResult {
  evidenceId: string;
  event: OperatingFeeEvidenceEvent;
  organizationAmountVnd: string;
  systemAmountVnd: string;
  direction: 'DEBIT' | 'CREDIT';
  organizationNetVnd: string;
  systemNetVnd: string;
  idempotent: boolean;
}

interface OwnerContext {
  ownerKind: OperatingFeeOwnerKind;
  ownerId: string;
  treasuryAccountHash: string;
}

function readCanonicalText(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 200 || value.trim() !== value) {
    throw new ApplicationError(`${field} không hợp lệ.`, 400, 'VALIDATION_ERROR');
  }
  return value;
}

function readDate(value: unknown): Date {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new ApplicationError('Thời điểm chứng từ không hợp lệ.', 400, 'VALIDATION_ERROR');
  }
  return value;
}

function readVnd(value: unknown, field: string): bigint {
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,77})$/.test(value)) {
    throw new ApplicationError(`${field} phải là VNĐ nguyên không âm.`, 400, 'VALIDATION_ERROR');
  }
  const amount = BigInt(value);
  if (amount > (1n << 256n) - 1n) throw new ApplicationError(`${field} vượt miền hỗ trợ.`, 400, 'VALIDATION_ERROR');
  return amount;
}

function assertSame(left: string, right: string, message: string): void {
  if (left !== right) throw new ApplicationError(message, 409, 'CONFLICT');
}

function ownerContexts(input: VerifiedOperatingFeeEvidenceInput): OwnerContext[] {
  return [
    { ownerKind: 'ORGANIZATION', ownerId: input.organizationOwnerId, treasuryAccountHash: input.organizationTreasuryAccountHash },
    { ownerKind: 'SYSTEM', ownerId: 'SYSTEM', treasuryAccountHash: input.systemTreasuryAccountHash }
  ];
}

/** Kiểm tra normalized input trước khi đọc hồ sơ, không thay việc xác minh proof của adapter. */
function validateInput(input: VerifiedOperatingFeeEvidenceInput): void {
  readCanonicalText(input.evidenceId, 'evidenceId');
  readCanonicalText(input.disbursementRequestId, 'disbursementRequestId');
  readCanonicalText(input.providerTransferId, 'providerTransferId');
  readCanonicalText(input.sourceReference, 'sourceReference');
  readCanonicalText(input.evidenceHash, 'evidenceHash');
  readCanonicalText(input.organizationOwnerId, 'organizationOwnerId');
  readCanonicalText(input.organizationTreasuryAccountHash, 'organizationTreasuryAccountHash');
  readCanonicalText(input.systemTreasuryAccountHash, 'systemTreasuryAccountHash');
  if (!['FEE_SETTLED', 'FEE_REFUNDED'].includes(input.event)) {
    throw new ApplicationError('Loại chứng từ phí không hợp lệ.', 400, 'VALIDATION_ERROR');
  }
  if (!input.proof || typeof input.proof.signature !== 'string' || !input.proof.signature || !input.proof.data
    || typeof input.proof.data !== 'object' || Array.isArray(input.proof.data)) {
    throw new ApplicationError('Chứng từ phí thiếu proof đã xác minh.', 400, 'VALIDATION_ERROR');
  }
  readDate(input.occurredAt);
  const approved = readVnd(input.approvedAmountVnd, 'approvedAmountVnd');
  const actualFee = readVnd(input.actualFeeVnd, 'actualFeeVnd');
  const refund = readVnd(input.refundVnd, 'refundVnd');
  if (approved === 0n) throw new ApplicationError('Khoản giải ngân đã duyệt phải lớn hơn 0.', 400, 'VALIDATION_ERROR');
  if (input.event === 'FEE_SETTLED' && refund !== 0n) throw new ApplicationError('Chứng từ thu phí không được kèm hoàn phí.', 400, 'VALIDATION_ERROR');
  if (input.event === 'FEE_REFUNDED' && refund === 0n) throw new ApplicationError('Chứng từ hoàn phí phải lớn hơn 0.', 400, 'VALIDATION_ERROR');
  if (input.organizationOwnerId === 'SYSTEM') {
    throw new ApplicationError('Chủ tiền tổ chức không được dùng định danh SYSTEM.', 400, 'VALIDATION_ERROR');
  }
  // Gọi pure allocator ngay tại boundary để cùng một chuẩn số được dùng cho mọi event.
  if (input.event === 'FEE_SETTLED') allocateDisbursementTransferFee(input.approvedAmountVnd, input.actualFeeVnd);
  else allocateDisbursementTransferFeeRefund(input.actualFeeVnd, '0', input.refundVnd);
}

function evidenceMatches(existing: OperatingFeeEvidenceRecord, input: VerifiedOperatingFeeEvidenceInput): boolean {
  return existing.evidenceId === input.evidenceId && existing.disbursementRequestId === input.disbursementRequestId
    && existing.providerTransferId === input.providerTransferId && existing.event === input.event
    && existing.approvedAmountVnd === input.approvedAmountVnd && existing.actualFeeVnd === input.actualFeeVnd
    && existing.refundVnd === input.refundVnd && existing.evidenceHash === input.evidenceHash
    && existing.occurredAt.getTime() === input.occurredAt.getTime();
}

/** Trả kết quả đã ghi khi retry cùng chủ tiền/tài khoản, không tạo entry mới. */
async function readExistingResult(
  existing: OperatingFeeEvidenceRecord,
  input: VerifiedOperatingFeeEvidenceInput,
  session: ClientSession
): Promise<OperatingFeeLedgerWriteResult> {
  const contexts = ownerContexts(input);
  const accounts = await readOwnerAccounts(session, input.disbursementRequestId, contexts);
  if (!accounts[0] || !accounts[1] || accounts.some((account, index) => account!.ownerId !== contexts[index]!.ownerId
    || account!.treasuryAccountHash !== contexts[index]!.treasuryAccountHash)) {
    throw new ApplicationError('Retry evidence không khớp chủ tiền hoặc tài khoản đã ghi.', 409, 'CONFLICT');
  }
  const entries = await OperatingFeeLedgerEntryModel.find({ evidenceId: existing.evidenceId })
    .session(session).sort({ ownerKind: 1 }).lean().exec();
  const organization = entries.find(entry => entry.ownerKind === 'ORGANIZATION');
  const system = entries.find(entry => entry.ownerKind === 'SYSTEM');
  if (!organization || !system) throw new ApplicationError('Chứng từ đã có nhưng sổ phí chưa đầy đủ.', 409, 'CONFLICT');
  return {
    evidenceId: existing.evidenceId,
    event: existing.event,
    organizationAmountVnd: organization.amountVnd,
    systemAmountVnd: system.amountVnd,
    direction: organization.direction,
    organizationNetVnd: (BigInt(accounts[0]!.chargedVnd) - BigInt(accounts[0]!.refundedVnd)).toString(),
    systemNetVnd: (BigInt(accounts[1]!.chargedVnd) - BigInt(accounts[1]!.refundedVnd)).toString(),
    idempotent: true
  };
}

async function ensureAccount(session: ClientSession, context: OwnerContext, requestId: string, chargedVnd: string, refundedVnd: string): Promise<OperatingFeeLedgerAccountRecord> {
  const filter = { disbursementRequestId: requestId, ownerKind: context.ownerKind };
  const current = await OperatingFeeLedgerAccountModel.findOne(filter).session(session).lean<OperatingFeeLedgerAccountRecord>().exec();
  if (!current) {
    await OperatingFeeLedgerAccountModel.updateOne(filter, {
      $setOnInsert: { ...filter, ownerId: context.ownerId, treasuryAccountHash: context.treasuryAccountHash, chargedVnd, refundedVnd, updatedAt: new Date() }
    }, { upsert: true, runValidators: true, session }).exec();
  }
  const saved = await OperatingFeeLedgerAccountModel.findOne(filter).session(session).lean<OperatingFeeLedgerAccountRecord>().exec();
  if (!saved || saved.ownerId !== context.ownerId || saved.treasuryAccountHash !== context.treasuryAccountHash
    || saved.chargedVnd !== chargedVnd || saved.refundedVnd !== refundedVnd) {
    throw new ApplicationError('Sổ phí đã có chủ tiền hoặc số dư khác.', 409, 'CONFLICT');
  }
  return saved;
}

async function appendEntry(session: ClientSession, input: VerifiedOperatingFeeEvidenceInput, context: OwnerContext, direction: 'DEBIT' | 'CREDIT', amountVnd: string): Promise<void> {
  const entry: OperatingFeeLedgerEntryRecord = {
    entryId: `${input.evidenceId}:${context.ownerKind}`,
    evidenceId: input.evidenceId,
    disbursementRequestId: input.disbursementRequestId,
    ownerKind: context.ownerKind,
    ownerId: context.ownerId,
    direction,
    amountVnd,
    treasuryAccountHash: context.treasuryAccountHash,
    sourceReference: input.sourceReference,
    createdAt: new Date()
  };
  await OperatingFeeLedgerEntryModel.updateOne(
    { evidenceId: input.evidenceId, ownerKind: context.ownerKind },
    { $setOnInsert: entry },
    { upsert: true, runValidators: true, session }
  ).exec();
}

async function writeSettlement(input: VerifiedOperatingFeeEvidenceInput, session: ClientSession): Promise<OperatingFeeLedgerWriteResult> {
  const allocation = allocateDisbursementTransferFee(input.approvedAmountVnd, input.actualFeeVnd);
  const contexts = ownerContexts(input);
  await ensureAccount(session, contexts[0], input.disbursementRequestId, allocation.organizationFeeVnd, '0');
  await ensureAccount(session, contexts[1], input.disbursementRequestId, allocation.systemFeeVnd, '0');
  await appendEntry(session, input, contexts[0], 'DEBIT', allocation.organizationFeeVnd);
  await appendEntry(session, input, contexts[1], 'DEBIT', allocation.systemFeeVnd);
  return { evidenceId: input.evidenceId, event: input.event, organizationAmountVnd: allocation.organizationFeeVnd, systemAmountVnd: allocation.systemFeeVnd, direction: 'DEBIT', organizationNetVnd: allocation.organizationFeeVnd, systemNetVnd: allocation.systemFeeVnd, idempotent: false };
}

/** Đọc hai chủ tiền tuần tự vì Mongo không hỗ trợ thao tác song song trong transaction. */
async function readOwnerAccounts(session: ClientSession, requestId: string, contexts: OwnerContext[]): Promise<Array<OperatingFeeLedgerAccountRecord | null>> {
  const accounts: Array<OperatingFeeLedgerAccountRecord | null> = [];
  for (const context of contexts) {
    accounts.push(await OperatingFeeLedgerAccountModel.findOne({ disbursementRequestId: requestId, ownerKind: context.ownerKind })
      .session(session).lean<OperatingFeeLedgerAccountRecord>().exec());
  }
  return accounts;
}

/** Chỉ hoàn trên giao dịch thu gốc và tính phần chênh phân bổ từ tổng hoàn lũy kế. */
async function writeRefund(input: VerifiedOperatingFeeEvidenceInput, session: ClientSession): Promise<OperatingFeeLedgerWriteResult> {
  const settlement = await OperatingFeeEvidenceModel.findOne({ disbursementRequestId: input.disbursementRequestId, event: 'FEE_SETTLED' }).session(session).lean<OperatingFeeEvidenceRecord>().exec();
  if (!settlement) throw new ApplicationError('Chưa có chứng từ thu phí gốc để ghi hoàn.', 409, 'CONFLICT');
  assertSame(settlement.approvedAmountVnd, input.approvedAmountVnd, 'Khoản hoàn không khớp số tiền đã duyệt.');
  assertSame(settlement.actualFeeVnd, input.actualFeeVnd, 'Khoản hoàn không khớp phí thực tế gốc.');
  assertSame(settlement.providerTransferId, input.providerTransferId, 'Khoản hoàn không thuộc giao dịch ngân hàng thu phí gốc.');
  const contexts = ownerContexts(input);
  const accounts = await readOwnerAccounts(session, input.disbursementRequestId, contexts);
  if (!accounts[0] || !accounts[1]) throw new ApplicationError('Sổ chủ tiền phí chưa đầy đủ.', 409, 'CONFLICT');
  for (let index = 0; index < contexts.length; index += 1) {
    assertSame(accounts[index]!.ownerId, contexts[index]!.ownerId, 'Chủ tiền hoàn phí không khớp sổ gốc.');
    assertSame(accounts[index]!.treasuryAccountHash, contexts[index]!.treasuryAccountHash, 'Tài khoản hoàn phí không khớp sổ gốc.');
  }
  const previousRefunded = BigInt(accounts[0].refundedVnd) + BigInt(accounts[1].refundedVnd);
  let previousAllocation: ReturnType<typeof allocateDisbursementTransferFeeRefund>;
  try {
    previousAllocation = allocateDisbursementTransferFeeRefund(input.actualFeeVnd, '0', previousRefunded.toString());
  } catch {
    throw new ApplicationError('Sổ hoàn phí có tổng đã hoàn vượt phí thực tế.', 409, 'CONFLICT');
  }
  if (accounts[0].refundedVnd !== previousAllocation.cumulativeOrganizationRefundVnd
    || accounts[1].refundedVnd !== previousAllocation.cumulativeSystemRefundVnd) {
    throw new ApplicationError('Sổ hoàn phí hiện tại không bảo toàn phân bổ gốc.', 409, 'CONFLICT');
  }
  let refund: ReturnType<typeof allocateDisbursementTransferFeeRefund>;
  try {
    refund = allocateDisbursementTransferFeeRefund(input.actualFeeVnd, previousRefunded.toString(), input.refundVnd);
  } catch {
    throw new ApplicationError('Khoản hoàn phí vượt phần phí còn lại.', 409, 'CONFLICT');
  }
  const nextOrganizationRefund = refund.cumulativeOrganizationRefundVnd;
  const nextSystemRefund = refund.cumulativeSystemRefundVnd;
  for (const [index, nextRefunded] of [nextOrganizationRefund, nextSystemRefund].entries()) {
    const account = accounts[index]!;
    const updated = await OperatingFeeLedgerAccountModel.updateOne(
      { disbursementRequestId: input.disbursementRequestId, ownerKind: contexts[index]!.ownerKind, refundedVnd: account.refundedVnd },
      { $set: { refundedVnd: nextRefunded, updatedAt: new Date() } },
      { session }
    ).exec();
    if (updated.modifiedCount !== 1) throw new ApplicationError('Sổ hoàn phí vừa thay đổi; cần thử lại bằng chứng.', 409, 'CONFLICT');
  }
  await appendEntry(session, input, contexts[0], 'CREDIT', refund.organizationRefundVnd);
  await appendEntry(session, input, contexts[1], 'CREDIT', refund.systemRefundVnd);
  return {
    evidenceId: input.evidenceId, event: input.event, organizationAmountVnd: refund.organizationRefundVnd, systemAmountVnd: refund.systemRefundVnd,
    direction: 'CREDIT', organizationNetVnd: (BigInt(accounts[0].chargedVnd) - BigInt(nextOrganizationRefund)).toString(),
    systemNetVnd: (BigInt(accounts[1].chargedVnd) - BigInt(nextSystemRefund)).toString(), idempotent: false
  };
}

/** Ràng buộc hồ sơ/payout rồi ghi sổ; xác minh proof phí thực vẫn là trách nhiệm adapter nguồn. */
export async function recordVerifiedOperatingFeeEvidence(input: VerifiedOperatingFeeEvidenceInput): Promise<OperatingFeeLedgerWriteResult> {
  validateInput(input);
  // Giữ cùng chính sách qua các lần Mongo retry; trạng thái reservation được kiểm trong transaction.
  const syncReservations = process.env.ENABLE_OPERATING_FEE_LEDGER === 'true';
  const binding = await verifyOperatingFeeRequestBinding(input);
  const session = await mongoose.startSession();
  let result: OperatingFeeLedgerWriteResult | undefined;
  try {
    await session.withTransaction(async () => {
      await assertOperatingFeeRequestBinding(input, binding, session);
      const record: OperatingFeeEvidenceRecord = {
        evidenceId: input.evidenceId, disbursementRequestId: input.disbursementRequestId, providerTransferId: input.providerTransferId,
        sourceReference: input.sourceReference, event: input.event, approvedAmountVnd: input.approvedAmountVnd,
        actualFeeVnd: input.actualFeeVnd, refundVnd: input.refundVnd, evidenceHash: input.evidenceHash,
        occurredAt: input.occurredAt, createdAt: new Date(), proof: input.proof
      };
      const existingById = await OperatingFeeEvidenceModel.findOne({ evidenceId: input.evidenceId }).session(session).lean<OperatingFeeEvidenceRecord>().exec();
      if (existingById && existingById.sourceReference !== input.sourceReference) {
        throw new ApplicationError('evidenceId đã thuộc chứng từ khác.', 409, 'CONFLICT');
      }
      if (input.event === 'FEE_SETTLED') {
        const existingSettlement = await OperatingFeeEvidenceModel.findOne({
          disbursementRequestId: input.disbursementRequestId,
          event: 'FEE_SETTLED'
        }).session(session).lean<OperatingFeeEvidenceRecord>().exec();
        if (existingSettlement && existingSettlement.sourceReference !== input.sourceReference) {
          throw new ApplicationError('Khoản giải ngân đã có chứng từ thu phí khác.', 409, 'CONFLICT');
        }
      }
      const upsert = await OperatingFeeEvidenceModel.updateOne({ sourceReference: input.sourceReference }, { $setOnInsert: record }, { upsert: true, runValidators: true, session }).exec();
      const saved = await OperatingFeeEvidenceModel.findOne({ sourceReference: input.sourceReference }).select('+proof').session(session).lean<OperatingFeeEvidenceRecord>().exec();
      if (!saved) throw new ApplicationError('Không lưu được chứng từ phí.', 409, 'CONFLICT');
      if (!evidenceMatches(saved, input)) throw new ApplicationError('sourceReference đã thuộc chứng từ khác.', 409, 'CONFLICT');
      if (!upsert.upsertedCount) {
        result = await readExistingResult(saved, input, session);
      } else {
        result = input.event === 'FEE_SETTLED' ? await writeSettlement(input, session) : await writeRefund(input, session);
      }
      if (syncReservations && input.event === 'FEE_SETTLED' && !result.idempotent) {
        await settleOperatingFeeReservationsInSession(session, {
          disbursementRequestId: input.disbursementRequestId,
          organizationOwnerId: input.organizationOwnerId,
          organizationTreasuryAccountHash: input.organizationTreasuryAccountHash,
          systemTreasuryAccountHash: input.systemTreasuryAccountHash,
          settlementEvidenceId: input.evidenceId,
          organizationSettledVnd: result.organizationAmountVnd,
          systemSettledVnd: result.systemAmountVnd
        });
      } else if (syncReservations && input.event === 'FEE_SETTLED') {
        // Replay sau hoàn phải giữ phí ròng hiện tại, không phục hồi phần đã hoàn.
        await syncOperatingFeeReservationNetInSession(session, {
          disbursementRequestId: input.disbursementRequestId,
          organizationOwnerId: input.organizationOwnerId,
          organizationTreasuryAccountHash: input.organizationTreasuryAccountHash,
          organizationNetVnd: result.organizationNetVnd,
          systemTreasuryAccountHash: input.systemTreasuryAccountHash,
          systemNetVnd: result.systemNetVnd
        });
      } else if (syncReservations) {
        await syncOperatingFeeReservationNetInSession(session, {
          disbursementRequestId: input.disbursementRequestId,
          organizationOwnerId: input.organizationOwnerId,
          organizationTreasuryAccountHash: input.organizationTreasuryAccountHash,
          organizationNetVnd: result.organizationNetVnd,
          systemTreasuryAccountHash: input.systemTreasuryAccountHash,
          systemNetVnd: result.systemNetVnd
        });
      }
    });
    if (!result) throw new ApplicationError('Không tạo được sổ phí.', 500, 'INTERNAL_ERROR');
    return result;
  } finally {
    await session.endSession();
  }
}
