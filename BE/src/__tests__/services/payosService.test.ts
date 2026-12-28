import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createPayosPaymentLink,
  getPayosPaymentLinkStatus,
  getPayosTransferStatusByReferenceId
} from '../../services/payosService';

/** Tạo response PayOS tối thiểu cho các case reconciliation nhiều payout. */
function createPayosResponse(data: unknown): Response {
  return new Response(JSON.stringify({ code: '00', data }), {
    status: 200,
    headers: { 'content-type': 'application/json' }
  });
}

describe('payosService provider reconciliation', () => {
  it('never treats a provider-level error with HTTP 200 as absence of an existing payout', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ code: '99', data: { payouts: [] } }), { status: 200 })));
    await expect(getPayosTransferStatusByReferenceId('CERF-test')).rejects.toThrow('không thể kết luận');
  });
  beforeEach(() => {
    process.env.PAYOS_TRANSFER_CLIENT_ID = 'test-client-id';
    process.env.PAYOS_TRANSFER_API_KEY = 'test-api-key';
    process.env.PAYOS_TRANSFER_API_URL = 'https://payos.test/v1/payouts';
    process.env.PAYOS_CLIENT_ID = 'test-client-id';
    process.env.PAYOS_API_KEY = 'test-api-key';
    process.env.PAYOS_CHECKSUM_KEY = 'test-checksum-key';
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.PAYOS_TRANSFER_CLIENT_ID;
    delete process.env.PAYOS_TRANSFER_API_KEY;
    delete process.env.PAYOS_TRANSFER_API_URL;
    delete process.env.PAYOS_CLIENT_ID;
    delete process.env.PAYOS_API_KEY;
    delete process.env.PAYOS_CHECKSUM_KEY;
  });

  it('treats any PROCESSING payout as active when an older payout is FAILED', async () => {
    const fetchMock = vi.fn().mockResolvedValue(createPayosResponse([
      { id: 'payout-failed', status: 'FAILED' },
      { id: 'payout-processing', status: 'PROCESSING' }
    ]));
    vi.stubGlobal('fetch', fetchMock);

    const result = await getPayosTransferStatusByReferenceId('DS-001');
    const requestUrl = new URL(fetchMock.mock.calls[0]?.[0] as string);

    expect(result).toMatchObject({
      found: true,
      transferId: 'payout-processing',
      transferStatus: 'PROCESSING'
    });
    expect(requestUrl.searchParams.get('referenceId')).toBe('DS-001');
    expect(requestUrl.searchParams.get('limit')).toBe('100');
  });

  it.each([{ payouts: [], pagination: { hasMore: true } }, { payouts: [], pagination: { total: 1 } }, {}, { payouts: [null] }])('không coi danh sách thiếu hoặc sai cấu trúc là chưa chi tiền: %j', async data => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(createPayosResponse(data)));
    await expect(getPayosTransferStatusByReferenceId('CERF-test')).rejects.toThrow('không thể kết luận');
  });

  it('chỉ trả chưa có payout khi provider trả danh sách rỗng hợp lệ', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(createPayosResponse({ payouts: [], pagination: { total: 0, hasMore: false } })));
    await expect(getPayosTransferStatusByReferenceId('CERF-test')).resolves.toMatchObject({ found: false });
  });

  it('prioritizes SUCCESS over older FAILED or PROCESSING payouts', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(createPayosResponse({
      payouts: [
        { id: 'payout-processing', status: 'PROCESSING' },
        { id: 'payout-success', status: 'SUCCESS' },
        { id: 'payout-failed', status: 'FAILED' }
      ]
    })));

    await expect(getPayosTransferStatusByReferenceId('DS-001')).resolves.toMatchObject({
      found: true,
      transferId: 'payout-success',
      transferStatus: 'SUCCESS'
    });
  });

  it('sanitizes structured provider error bodies before exposing the Error message', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      code: '101',
      desc: JSON.stringify({
        accountHolderName: 'Nguyen Van A',
        accountNumber: '1234567890',
        message: 'Invalid beneficiary account'
      })
    }), { status: 502 })));

    let caughtError: unknown;
    try {
      await getPayosTransferStatusByReferenceId('DS-001');
    } catch (error) {
      caughtError = error;
    }

    expect(caughtError).toBeInstanceOf(Error);
    const errorMessage = (caughtError as Error).message;
    expect(errorMessage).not.toContain('Nguyen Van A');
    expect(errorMessage).not.toContain('1234567890');
    expect(errorMessage).toContain('[REDACTED]');
  });

  it('sanitizes malformed successful payment-link payloads before exposing the Error message', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      code: '00',
      data: {
        accountHolderName: 'Nguyen Van A',
        accountNumber: '1234567890',
        message: 'Missing checkout URL'
      }
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })));

    let caughtError: unknown;
    try {
      await createPayosPaymentLink({
        orderCode: '1001',
        amountVnd: 100_000,
        description: 'Test payment',
        returnUrl: 'https://example.test/return',
        cancelUrl: 'https://example.test/cancel'
      });
    } catch (error) {
      caughtError = error;
    }

    expect(caughtError).toBeInstanceOf(Error);
    const errorMessage = (caughtError as Error).message;
    expect(errorMessage).toContain('payment link không hợp lệ');
    expect(errorMessage).not.toContain('Nguyen Van A');
    expect(errorMessage).not.toContain('1234567890');
    expect(errorMessage).toContain('[REDACTED]');
  });

  it('lấy trạng thái payment link trực tiếp từ PayOS theo orderCode', async () => {
    const fetchMock = vi.fn().mockResolvedValue(createPayosResponse({
      amount: 3_000_000,
      id: 'payos-link-001',
      orderCode: 1787650889515545,
      status: 'PAID'
    }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(getPayosPaymentLinkStatus('1787650889515545')).resolves.toEqual({
      amountVnd: 3_000_000,
      orderCode: '1787650889515545',
      paymentLinkId: 'payos-link-001',
      status: 'PAID'
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api-merchant.payos.vn/v2/payment-requests/1787650889515545',
      expect.objectContaining({ method: 'GET' })
    );
  });

  it('chặn orderCode vượt giới hạn trước khi gửi request đến PayOS', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(createPayosPaymentLink({
      orderCode: String(Number.MAX_SAFE_INTEGER + 1),
      amountVnd: 100_000,
      description: 'Test payment',
      returnUrl: 'https://example.test/return',
      cancelUrl: 'https://example.test/cancel'
    })).rejects.toThrow('orderCode PayOS vượt giới hạn cho phép.');

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('hủy GET payment link đang chờ khi deadline của luồng đối soát kết thúc', async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn((_url: string, options: RequestInit) => new Promise<Response>((_resolve, reject) => {
      options.signal?.addEventListener('abort', () => reject(new DOMException('Lookup aborted', 'AbortError')), { once: true });
    }));
    vi.stubGlobal('fetch', fetchMock);
    const pending = getPayosPaymentLinkStatus('1787650889515545', controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ method: 'GET', signal: controller.signal }));
  });
});
