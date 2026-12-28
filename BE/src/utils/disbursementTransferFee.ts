const MAXIMUM_VND_AMOUNT = (1n << 256n) - 1n;
const FEE_SHARE_DIVISOR = 2n;

export interface DisbursementTransferFeeAllocation {
  recipientAmountVnd: string;
  actualFeeVnd: string;
  organizationFeeVnd: string;
  systemFeeVnd: string;
}

export interface DisbursementTransferFeeRefundAllocation {
  actualFeeVnd: string;
  previouslyRefundedFeeVnd: string;
  refundVnd: string;
  cumulativeRefundedFeeVnd: string;
  organizationRefundVnd: string;
  systemRefundVnd: string;
  cumulativeOrganizationRefundVnd: string;
  cumulativeSystemRefundVnd: string;
  remainingOrganizationFeeVnd: string;
  remainingSystemFeeVnd: string;
}

/** Đọc VNĐ nguyên canonical bằng BigInt; thiếu phí không được ép thành miễn phí. */
function readAmountVnd(value: string): bigint {
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,77})$/.test(value)) {
    throw new Error('Số tiền phải là chuỗi VNĐ nguyên không âm, không được để trống.');
  }
  const amount = BigInt(value);
  if (amount > MAXIMUM_VND_AMOUNT) throw new Error('Số tiền vượt miền hỗ trợ.');
  return amount;
}

/**
 * Phân bổ phí thực 50:50 giữa tổ chức và hệ thống; hệ thống chịu đồng lẻ, vendor nhận đủ tiền duyệt.
 * Chỉ tính toán: caller phải xác minh chứng từ và nguồn kinh phí riêng trước khi ghi sổ hoặc cho chi.
 * Không dùng kết quả này làm bằng chứng phí đã thu, tiền đã nạp hoặc quyền ứng phí CERF.
 */
export function allocateDisbursementTransferFee(
  approvedAmountVnd: string,
  actualFeeVnd: string
): DisbursementTransferFeeAllocation {
  const principal = readAmountVnd(approvedAmountVnd);
  const fee = readAmountVnd(actualFeeVnd);
  if (principal === 0n) throw new Error('Khoản giải ngân đã duyệt phải lớn hơn 0.');
  const organizationFee = fee / FEE_SHARE_DIVISOR;
  return {
    recipientAmountVnd: principal.toString(),
    actualFeeVnd: fee.toString(),
    organizationFeeVnd: organizationFee.toString(),
    systemFeeVnd: (fee - organizationFee).toString()
  };
}

/**
 * Phân bổ một lần hoàn phí theo số phí còn lại, để nhiều lần hoàn không vượt phần đã thu.
 * Khoản hoàn mới là phần chênh giữa phân bổ lũy kế trước và sau lần hoàn này; vì vậy
 * chia một khoản hoàn thành nhiều chứng từ cho cùng kết quả với một chứng từ duy nhất.
 * Chỉ tính toán: caller vẫn phải xác minh chứng từ, liên kết giao dịch gốc và dùng CAS/idempotency.
 */
export function allocateDisbursementTransferFeeRefund(
  actualFeeVnd: string,
  previouslyRefundedFeeVnd: string,
  refundVnd: string
): DisbursementTransferFeeRefundAllocation {
  const actualFee = readAmountVnd(actualFeeVnd);
  const previouslyRefunded = readAmountVnd(previouslyRefundedFeeVnd);
  const refund = readAmountVnd(refundVnd);
  if (previouslyRefunded > actualFee) {
    throw new Error('Tổng phí đã hoàn trước đó không được vượt phí thực tế.');
  }
  if (refund > actualFee - previouslyRefunded) {
    throw new Error('Khoản hoàn phí vượt phần phí còn có thể hoàn.');
  }

  const originalOrganizationFee = actualFee / FEE_SHARE_DIVISOR;
  const originalSystemFee = actualFee - originalOrganizationFee;
  const previousRemainingFee = actualFee - previouslyRefunded;
  const cumulativeRefunded = previouslyRefunded + refund;
  const remainingFee = actualFee - cumulativeRefunded;

  const previousRemainingOrganizationFee = previousRemainingFee / FEE_SHARE_DIVISOR;
  const previousRemainingSystemFee = previousRemainingFee - previousRemainingOrganizationFee;
  const remainingOrganizationFee = remainingFee / FEE_SHARE_DIVISOR;
  const remainingSystemFee = remainingFee - remainingOrganizationFee;

  const cumulativeOrganizationRefund = originalOrganizationFee - remainingOrganizationFee;
  const cumulativeSystemRefund = originalSystemFee - remainingSystemFee;
  const previousOrganizationRefund = originalOrganizationFee - previousRemainingOrganizationFee;
  const previousSystemRefund = originalSystemFee - previousRemainingSystemFee;

  return {
    actualFeeVnd: actualFee.toString(),
    previouslyRefundedFeeVnd: previouslyRefunded.toString(),
    refundVnd: refund.toString(),
    cumulativeRefundedFeeVnd: cumulativeRefunded.toString(),
    organizationRefundVnd: (cumulativeOrganizationRefund - previousOrganizationRefund).toString(),
    systemRefundVnd: (cumulativeSystemRefund - previousSystemRefund).toString(),
    cumulativeOrganizationRefundVnd: cumulativeOrganizationRefund.toString(),
    cumulativeSystemRefundVnd: cumulativeSystemRefund.toString(),
    remainingOrganizationFeeVnd: remainingOrganizationFee.toString(),
    remainingSystemFeeVnd: remainingSystemFee.toString()
  };
}
