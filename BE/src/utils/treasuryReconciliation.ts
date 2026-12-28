export interface TreasuryAdjustmentAmount {
  sourceKey: string;
  kind: 'UNMINTED_DEPOSIT' | 'UNFINALIZED_PAYOUT' | 'UNPOSTED_FEE';
  amountVnd: string;
}

export interface TreasuryReconciliationInput {
  bankBalanceVnd: string;
  daoCapitalVnd: string;
  dctSupplyVnd: string;
  vaultLimitVnd: string;
  /** Tiền vận hành thực còn trong cùng tài khoản, gồm phần giữ chỗ; không gồm khoản phải thu hoặc hạn mức ứng. */
  organizationOperatingCashVnd: string;
  systemOperatingCashVnd: string;
  adjustments: readonly TreasuryAdjustmentAmount[];
  evidenceComplete: boolean;
  observedAt: { bank: Date; chain: Date; ledger: Date };
}

export interface TreasuryReconciliationResult {
  status: 'MATCHED' | 'MISMATCH' | 'DAO_UNDERFUNDED' | 'INCOMPLETE' | 'STALE';
  expectedBankBalanceVnd: string | null;
  differenceVnd: string | null;
  uncoveredVaultLimitVnd: string | null;
}

/** Chỉ tính VNĐ nguyên không âm bằng BigInt, giới hạn độ dài theo miền uint256 on-chain. */
function treasuryAmount(value: string): bigint {
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,77})$/.test(value)) throw new Error('Số tiền đối soát phải là chuỗi VNĐ nguyên không âm.');
  const amount = BigInt(value);
  if (amount >= 2n ** 256n) throw new Error('Số tiền đối soát vượt miền hỗ trợ.');
  return amount;
}

/**
 * Đối chiếu snapshot đã được tầng nguồn xác minh; hàm này không xác thực chứng từ hay cấp quyền điều chỉnh.
 * Hạn mức Vault chỉ kiểm mức bảo chứng DAO, không cộng vào tài sản hoặc trừ thêm reservation chưa chi.
 * Tiền vận hành được đọc tại cùng mốc sổ nguồn; UNPOSTED_FEE chỉ dành cho phí chưa trừ trong các số dư này.
 */
export function reconcileTreasuryAmounts(
  input: TreasuryReconciliationInput,
  policy: { now: Date; maximumAgeMs: number; maximumSkewMs: number }
): TreasuryReconciliationResult {
  const unknown = { expectedBankBalanceVnd: null, differenceVnd: null, uncoveredVaultLimitVnd: null };
  if (!input.evidenceComplete) return { status: 'INCOMPLETE', ...unknown };
  const now = policy.now.getTime();
  if (!Number.isFinite(now) || !Number.isSafeInteger(policy.maximumAgeMs) || policy.maximumAgeMs <= 0
    || !Number.isSafeInteger(policy.maximumSkewMs) || policy.maximumSkewMs < 0) throw new Error('Chính sách thời gian đối soát không hợp lệ.');
  const observations = [input.observedAt.bank, input.observedAt.chain, input.observedAt.ledger].map(value => value.getTime());
  if (observations.some(value => !Number.isFinite(value) || value > now || now - value > policy.maximumAgeMs)
    || Math.max(...observations) - Math.min(...observations) > policy.maximumSkewMs) return { status: 'STALE', ...unknown };

  const bank = treasuryAmount(input.bankBalanceVnd);
  const dao = treasuryAmount(input.daoCapitalVnd);
  const dct = treasuryAmount(input.dctSupplyVnd);
  const vaultLimit = treasuryAmount(input.vaultLimitVnd);
  const organizationOperatingCash = treasuryAmount(input.organizationOperatingCashVnd);
  const systemOperatingCash = treasuryAmount(input.systemOperatingCashVnd);
  let expected = dao + dct + organizationOperatingCash + systemOperatingCash;
  const sources = new Set<string>();
  for (const adjustment of input.adjustments) {
    const sourceKey = adjustment.sourceKey.trim();
    if (!sourceKey || sources.has(sourceKey)) throw new Error('Chứng từ điều chỉnh bị thiếu hoặc tính trùng.');
    sources.add(sourceKey);
    const amount = treasuryAmount(adjustment.amountVnd);
    if (amount === 0n) throw new Error('Điều chỉnh phải có số tiền dương.');
    if (adjustment.kind === 'UNMINTED_DEPOSIT') expected += amount;
    else if (adjustment.kind === 'UNFINALIZED_PAYOUT' || adjustment.kind === 'UNPOSTED_FEE') expected -= amount;
    else throw new Error('Loại điều chỉnh không hợp lệ.');
  }
  if (expected < 0n) throw new Error('Điều chỉnh vượt số tài sản đang ghi sổ.');
  const difference = bank - expected;
  const uncovered = vaultLimit > dao ? vaultLimit - dao : 0n;
  return { status: difference !== 0n ? 'MISMATCH' : uncovered > 0n ? 'DAO_UNDERFUNDED' : 'MATCHED',
    expectedBankBalanceVnd: expected.toString(), differenceVnd: difference.toString(), uncoveredVaultLimitVnd: uncovered.toString() };
}
