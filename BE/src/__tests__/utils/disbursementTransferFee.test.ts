import { describe, expect, it } from 'vitest';
import {
  allocateDisbursementTransferFee,
  allocateDisbursementTransferFeeRefund
} from '../../utils/disbursementTransferFee';

describe('phí chuyển tiền giải ngân thường/CERF 50:50', () => {
  it('vendor nhận đủ một triệu; phí hai nghìn được chia riêng cho tổ chức và hệ thống', () => {
    expect(allocateDisbursementTransferFee('1000000', '2000')).toEqual({
      recipientAmountVnd: '1000000', actualFeeVnd: '2000', organizationFeeVnd: '1000', systemFeeVnd: '1000'
    });
  });

  it.each([
    ['0', '0', '0'], ['1', '0', '1'], ['2', '1', '1'], ['2001', '1000', '1001']
  ])('phí %s chia tổ chức %s, hệ thống %s, không trừ tiền vendor', (fee, organization, system) => {
    expect(allocateDisbursementTransferFee('1000000', fee)).toEqual({
      recipientAmountVnd: '1000000', actualFeeVnd: fee, organizationFeeVnd: organization, systemFeeVnd: system
    });
  });

  it('không làm mất một đồng khi phí vượt Number.MAX_SAFE_INTEGER', () => {
    expect(allocateDisbursementTransferFee('9007199254740993', '9007199254740993')).toEqual({
      recipientAmountVnd: '9007199254740993', actualFeeVnd: '9007199254740993',
      organizationFeeVnd: '4503599627370496', systemFeeVnd: '4503599627370497'
    });
  });

  it('bảo toàn phí và chênh tối đa một đồng, kể cả biên uint256', () => {
    const amounts = [...Array.from({ length: 1000 }, (_, index) => BigInt(index)), (1n << 256n) - 1n];
    for (const fee of amounts) {
      const allocation = allocateDisbursementTransferFee('1', fee.toString());
      const organization = BigInt(allocation.organizationFeeVnd);
      const system = BigInt(allocation.systemFeeVnd);
      expect(organization + system).toBe(fee);
      expect(system >= organization && system - organization <= 1n).toBe(true);
      expect(allocation.recipientAmountVnd).toBe('1');
    }
  });

  it.each(['', ' ', ' 1', '1 ', '01', '-1', '1.5', '1e3', '+1', '1,000', (1n << 256n).toString(), '9'.repeat(79)])(
    'từ chối số tiền hoặc phí sai định dạng %s, không tự làm tròn', amount => {
      expect(() => allocateDisbursementTransferFee('1000000', amount)).toThrow();
      expect(() => allocateDisbursementTransferFee(amount, '2000')).toThrow();
    }
  );

  it.each([undefined, null, 0, 2000, {}, []])('không ép giá trị runtime %j thành phí hợp lệ', value => {
    // Mô phỏng đầu vào JavaScript sai kiểu; biên tính toán vẫn phải từ chối thay vì coi là miễn phí.
    expect(() => allocateDisbursementTransferFee('1000000', value as unknown as string)).toThrow();
  });

  it('không tạo khoản giải ngân 0 đồng, dù phí là 0', () => {
    expect(() => allocateDisbursementTransferFee('0', '0')).toThrow('lớn hơn 0');
  });
});

describe('hoàn phí chuyển tiền theo số dư phí còn lại', () => {
  it('hoàn toàn bộ phí trả đúng phần tổ chức và hệ thống đã chịu', () => {
    expect(allocateDisbursementTransferFeeRefund('2001', '0', '2001')).toMatchObject({
      organizationRefundVnd: '1000',
      systemRefundVnd: '1001',
      cumulativeOrganizationRefundVnd: '1000',
      cumulativeSystemRefundVnd: '1001',
      remainingOrganizationFeeVnd: '0',
      remainingSystemFeeVnd: '0'
    });
  });

  it('hoàn nhiều lần không vượt phần hệ thống đã thu khi phí là số chẵn', () => {
    const first = allocateDisbursementTransferFeeRefund('2', '0', '1');
    const second = allocateDisbursementTransferFeeRefund('2', first.cumulativeRefundedFeeVnd, '1');
    expect(first).toMatchObject({ organizationRefundVnd: '1', systemRefundVnd: '0' });
    expect(second).toMatchObject({ organizationRefundVnd: '0', systemRefundVnd: '1' });
    expect(BigInt(second.cumulativeOrganizationRefundVnd) + BigInt(second.cumulativeSystemRefundVnd)).toBe(2n);
  });

  it('chia một lần hoặc chia thành nhiều lần cho cùng phân bổ lũy kế', () => {
    const oneShot = allocateDisbursementTransferFeeRefund('2001', '0', '1000');
    const first = allocateDisbursementTransferFeeRefund('2001', '0', '1');
    const second = allocateDisbursementTransferFeeRefund('2001', first.cumulativeRefundedFeeVnd, '999');
    expect(second.cumulativeOrganizationRefundVnd).toBe(oneShot.cumulativeOrganizationRefundVnd);
    expect(second.cumulativeSystemRefundVnd).toBe(oneShot.cumulativeSystemRefundVnd);
    expect(BigInt(second.organizationRefundVnd) + BigInt(second.systemRefundVnd)).toBe(999n);
  });

  it.each([
    ['2', '3', '0'],
    ['2', '1', '2'],
    ['2', '0', '3'],
    ['2', '-1', '0'],
    ['2', '0', '1.5']
  ])('từ chối hoàn phí sai hoặc vượt giới hạn: phí=%s, đã hoàn=%s, hoàn=%s', (fee, previous, refund) => {
    expect(() => allocateDisbursementTransferFeeRefund(fee, previous, refund)).toThrow();
  });

  it('hoàn 0 đồng giữ nguyên sổ và cho phép phí thực tế bằng 0', () => {
    expect(allocateDisbursementTransferFeeRefund('0', '0', '0')).toMatchObject({
      cumulativeRefundedFeeVnd: '0',
      organizationRefundVnd: '0',
      systemRefundVnd: '0',
      remainingOrganizationFeeVnd: '0',
      remainingSystemFeeVnd: '0'
    });
  });

  it('bảo toàn từng khoản hoàn và tổng phân bổ trên toàn miền nhỏ', () => {
    for (let fee = 0; fee <= 32; fee += 1) {
      for (let previouslyRefunded = 0; previouslyRefunded <= fee; previouslyRefunded += 1) {
        for (let refund = 0; refund <= fee - previouslyRefunded; refund += 1) {
          const allocation = allocateDisbursementTransferFeeRefund(
            fee.toString(),
            previouslyRefunded.toString(),
            refund.toString()
          );
          expect(BigInt(allocation.organizationRefundVnd) + BigInt(allocation.systemRefundVnd)).toBe(BigInt(refund));
          expect(BigInt(allocation.cumulativeOrganizationRefundVnd)
            + BigInt(allocation.cumulativeSystemRefundVnd)).toBe(BigInt(previouslyRefunded + refund));
        }
      }
    }
  });

  it('xử lý chính xác biên uint256 khi hoàn toàn bộ phí', () => {
    const maximum = ((1n << 256n) - 1n).toString();
    const allocation = allocateDisbursementTransferFeeRefund(maximum, '0', maximum);
    expect(BigInt(allocation.organizationRefundVnd) + BigInt(allocation.systemRefundVnd)).toBe(BigInt(maximum));
    expect(allocation.remainingOrganizationFeeVnd).toBe('0');
    expect(allocation.remainingSystemFeeVnd).toBe('0');
  });

  it.each([
    [undefined, '0', '0'], ['2', undefined, '0'], ['2', '0', undefined],
    [null, '0', '0'], ['2', null, '0'], ['2', '0', null],
    [2, '0', '0'], ['2', 0, '0'], ['2', '0', 0],
    [{}, '0', '0'], ['2', {}, '0'], ['2', '0', {}]
  ])('không ép input runtime sai kiểu thành hoàn phí hợp lệ: %j', (fee, previous, refund) => {
    expect(() => allocateDisbursementTransferFeeRefund(
      fee as unknown as string,
      previous as unknown as string,
      refund as unknown as string
    )).toThrow();
  });
});
