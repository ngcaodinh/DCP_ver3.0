import { describe, expect, it } from 'vitest';
import { reconcileTreasuryAmounts, type TreasuryReconciliationInput } from '../../utils/treasuryReconciliation';
import { allocateDisbursementTransferFee } from '../../utils/disbursementTransferFee';

const now = new Date('2026-09-27T00:00:00Z');
const policy = { now, maximumAgeMs: 60_000, maximumSkewMs: 10_000 };

/** Fixture các nguồn cùng thời điểm, chưa có kinh phí vận hành để giữ ví dụ gốc của C1. */
function snapshot(overrides: Partial<TreasuryReconciliationInput> = {}): TreasuryReconciliationInput {
  return { bankBalanceVnd: '700', daoCapitalVnd: '500', dctSupplyVnd: '200', vaultLimitVnd: '500', adjustments: [],
    organizationOperatingCashVnd: '0', systemOperatingCashVnd: '0',
    evidenceComplete: true, observedAt: { bank: now, chain: now, ledger: now }, ...overrides };
}

describe('C1: đối soát tài sản, không cộng hạn mức danh nghĩa', () => {
  it('700 = DAO 500 + dự án 200; chuyển 60 trước và sau burn đều còn đúng 640', () => {
    expect(reconcileTreasuryAmounts(snapshot(), policy)).toMatchObject({ status: 'MATCHED', expectedBankBalanceVnd: '700' });
    const pending = snapshot({ bankBalanceVnd: '640', adjustments: [{ sourceKey: 'paid-60', kind: 'UNFINALIZED_PAYOUT', amountVnd: '60' }] });
    expect(reconcileTreasuryAmounts(pending, policy)).toMatchObject({ status: 'MATCHED', expectedBankBalanceVnd: '640' });
    expect(reconcileTreasuryAmounts(snapshot({ bankBalanceVnd: '640', dctSupplyVnd: '140' }), policy)).toMatchObject({ status: 'MATCHED', expectedBankBalanceVnd: '640' });
    expect(reconcileTreasuryAmounts({ ...pending, dctSupplyVnd: '140' }, policy)).toMatchObject({ status: 'MISMATCH', differenceVnd: '60' });
  });
  it('tiền chưa mint cộng một lần, phí chưa phản ánh trừ một lần; thiếu/thừa tiền đều cảnh báo', () => {
    const input = snapshot({ bankBalanceVnd: '718', adjustments: [
      { sourceKey: 'deposit-20', kind: 'UNMINTED_DEPOSIT', amountVnd: '20' }, { sourceKey: 'fee-2', kind: 'UNPOSTED_FEE', amountVnd: '2' }
    ] });
    expect(reconcileTreasuryAmounts(input, policy)).toMatchObject({ status: 'MATCHED', expectedBankBalanceVnd: '718' });
    expect(reconcileTreasuryAmounts({ ...input, bankBalanceVnd: '717' }, policy)).toMatchObject({ status: 'MISMATCH', differenceVnd: '-1' });
    expect(reconcileTreasuryAmounts({ ...input, bankBalanceVnd: '719' }, policy)).toMatchObject({ status: 'MISMATCH', differenceVnd: '1' });
  });
  it('ngân hàng khớp nhưng hạn mức vượt nguồn DAO vẫn không báo đủ bảo chứng', () => {
    expect(reconcileTreasuryAmounts(snapshot({ vaultLimitVnd: '600' }), policy)).toMatchObject({ status: 'DAO_UNDERFUNDED', expectedBankBalanceVnd: '700', uncoveredVaultLimitVnd: '100' });
  });
  it('không mất đơn vị VNĐ với giá trị lớn hơn Number.MAX_SAFE_INTEGER', () => {
    expect(reconcileTreasuryAmounts(snapshot({ bankBalanceVnd: '9007199254741693', daoCapitalVnd: '9007199254741493' }), policy)).toMatchObject({ status: 'MATCHED', differenceVnd: '0' });
  });
  it('nạp kinh phí phí riêng tăng số tiền dự kiến nhưng không tăng bảo chứng DAO', () => {
    const input = snapshot({ bankBalanceVnd: '3700', organizationOperatingCashVnd: '1000', systemOperatingCashVnd: '2000', vaultLimitVnd: '600' });
    expect(reconcileTreasuryAmounts(input, policy)).toEqual({ status: 'DAO_UNDERFUNDED', expectedBankBalanceVnd: '3700', differenceVnd: '0', uncoveredVaultLimitVnd: '100' });
  });
  it('trước và sau ghi phí 50:50 cùng khớp, trừ phí thêm lần nữa phải báo lệch', () => {
    const allocation = allocateDisbursementTransferFee('60', '3');
    const pending = snapshot({ bankBalanceVnd: '644', organizationOperatingCashVnd: '3', systemOperatingCashVnd: '4', adjustments: [
      { sourceKey: 'paid-60', kind: 'UNFINALIZED_PAYOUT', amountVnd: allocation.recipientAmountVnd },
      { sourceKey: 'fee-3', kind: 'UNPOSTED_FEE', amountVnd: allocation.actualFeeVnd }
    ] });
    expect(reconcileTreasuryAmounts(pending, policy)).toMatchObject({ status: 'MATCHED', expectedBankBalanceVnd: '644' });
    const posted = snapshot({ bankBalanceVnd: '644', dctSupplyVnd: '140',
      organizationOperatingCashVnd: (3n - BigInt(allocation.organizationFeeVnd)).toString(),
      systemOperatingCashVnd: (4n - BigInt(allocation.systemFeeVnd)).toString() });
    expect(reconcileTreasuryAmounts(posted, policy)).toMatchObject({ status: 'MATCHED', expectedBankBalanceVnd: '644' });
    expect(reconcileTreasuryAmounts({ ...posted, adjustments: [{ sourceKey: 'fee-3', kind: 'UNPOSTED_FEE', amountVnd: '3' }] }, policy))
      .toMatchObject({ status: 'MISMATCH', differenceVnd: '3' });
  });
  it('ứng phí CERF làm giảm tiền vận hành thực; chỉ khi thu hồi mới tăng tiền mặt', () => {
    // Hệ thống có 5đ, ứng toàn bộ phí 3đ và còn 2đ; 1đ tổ chức nợ chưa phải tiền đang có.
    const advanced = snapshot({ bankBalanceVnd: '642', dctSupplyVnd: '140', systemOperatingCashVnd: '2' });
    expect(reconcileTreasuryAmounts(advanced, policy)).toMatchObject({ status: 'MATCHED', expectedBankBalanceVnd: '642' });
    expect(reconcileTreasuryAmounts({ ...advanced, systemOperatingCashVnd: '3' }, policy)).toMatchObject({ status: 'MISMATCH', differenceVnd: '-1' });
    expect(reconcileTreasuryAmounts({ ...advanced, bankBalanceVnd: '643', systemOperatingCashVnd: '3' }, policy)).toMatchObject({ status: 'MATCHED', expectedBankBalanceVnd: '643' });
  });
  it('hoàn phí đã xác nhận tăng lại tiền vận hành, không tăng supply hoặc nguồn DAO', () => {
    expect(reconcileTreasuryAmounts(snapshot({ bankBalanceVnd: '647', dctSupplyVnd: '140', organizationOperatingCashVnd: '3', systemOperatingCashVnd: '4' }), policy))
      .toMatchObject({ status: 'MATCHED', expectedBankBalanceVnd: '647', uncoveredVaultLimitVnd: '0' });
  });
  it('tiền vận hành lớn không mất đơn vị VNĐ', () => {
    expect(reconcileTreasuryAmounts(snapshot({ bankBalanceVnd: '9007199254741695', organizationOperatingCashVnd: '9007199254740993', systemOperatingCashVnd: '2' }), policy))
      .toMatchObject({ status: 'MATCHED', differenceVnd: '0' });
  });
  it.each(['organizationOperatingCashVnd', 'systemOperatingCashVnd'] as const)('không mặc định nguồn %s thiếu thành 0', field => {
    const input = snapshot();
    Reflect.deleteProperty(input, field);
    expect(() => reconcileTreasuryAmounts(input, policy)).toThrow();
    expect(reconcileTreasuryAmounts({ ...input, evidenceComplete: false }, policy)).toMatchObject({ status: 'INCOMPLETE', differenceVnd: null });
  });
  it.each(['-1', '0.5', '01', '', (1n << 256n).toString()])('từ chối tiền vận hành không hợp lệ %s', amount => {
    expect(() => reconcileTreasuryAmounts(snapshot({ organizationOperatingCashVnd: amount }), policy)).toThrow();
    expect(() => reconcileTreasuryAmounts(snapshot({ systemOperatingCashVnd: amount }), policy)).toThrow();
  });
  it.each(['missing', 'old', 'future', 'skew'])('nguồn %s không được báo số dư đã khớp', mode => {
    const input = snapshot();
    if (mode === 'missing') input.evidenceComplete = false;
    if (mode === 'old') input.observedAt.bank = new Date(now.getTime() - 60_001);
    if (mode === 'future') input.observedAt.bank = new Date(now.getTime() + 1);
    if (mode === 'skew') input.observedAt.ledger = new Date(now.getTime() - 10_001);
    expect(reconcileTreasuryAmounts(input, policy)).toEqual({ status: mode === 'missing' ? 'INCOMPLETE' : 'STALE', expectedBankBalanceVnd: null, differenceVnd: null, uncoveredVaultLimitVnd: null });
  });
  it('cùng nguồn không được tính hai lần dù đổi loại điều chỉnh', () => {
    expect(() => reconcileTreasuryAmounts(snapshot({ adjustments: [
      { sourceKey: 'same', kind: 'UNFINALIZED_PAYOUT', amountVnd: '20' }, { sourceKey: ' same ', kind: 'UNPOSTED_FEE', amountVnd: '20' }
    ] }), policy)).toThrow('tính trùng');
  });
  it.each(['1.5', '-1', '1e3', ' 1', '01', (2n ** 256n).toString()])('số tiền không hợp lệ %s không được âm thầm làm tròn', amount => {
    expect(() => reconcileTreasuryAmounts(snapshot({ bankBalanceVnd: amount }), policy)).toThrow();
  });
  it.each(['empty_reference', 'zero_adjustment', 'overdrawn', 'invalid_policy'])('từ chối điều chỉnh hoặc chính sách sai: %s', failure => {
    const input = snapshot({ adjustments: [{ sourceKey: 'fee', kind: 'UNPOSTED_FEE', amountVnd: '1' }] });
    const currentPolicy = { ...policy };
    if (failure === 'empty_reference') input.adjustments = [{ sourceKey: ' ', kind: 'UNPOSTED_FEE', amountVnd: '1' }];
    if (failure === 'zero_adjustment') input.adjustments = [{ sourceKey: 'fee', kind: 'UNPOSTED_FEE', amountVnd: '0' }];
    if (failure === 'overdrawn') input.adjustments = [{ sourceKey: 'fee', kind: 'UNPOSTED_FEE', amountVnd: '701' }];
    if (failure === 'invalid_policy') currentPolicy.maximumAgeMs = 0;
    expect(() => reconcileTreasuryAmounts(input, currentPolicy)).toThrow();
  });
});
