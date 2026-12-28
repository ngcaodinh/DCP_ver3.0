import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OperatingFeeSummaryPanel } from '@/app/components/governance/OperatingFeeSummaryPanel';
import { fetchApi } from '@/app/utils/apiClient';
import { readAuthSession } from '@/app/utils/authSession';

vi.mock('@/app/utils/apiClient', () => ({ buildApiUrl: (path: string) => path, fetchApi: vi.fn() }));
vi.mock('@/app/utils/authSession', () => ({ readAuthSession: vi.fn() }));

const recorded = { requestId: 'request/1', status: 'RECORDED', actualFeeVnd: '2001', refundedFeeVnd: '2',
  organization: { chargedVnd: '1000', refundedVnd: '1', netVnd: '999' },
  system: { chargedVnd: '1001', refundedVnd: '1', netVnd: '1000' } };
/** Mở bằng thao tác người dùng để DOM phát toggle thật, không gọi handler hoặc API trực tiếp. */
function openPanel() {
  const details = screen.getByText('Phí chuyển tiền').closest('details')!;
  fireEvent.click(screen.getByText('Phí chuyển tiền'));
  return details;
}

describe('OperatingFeeSummaryPanel', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(readAuthSession).mockReturnValue({ userId: 'org-1', accessToken: 'token-1' });
    vi.mocked(fetchApi).mockResolvedValue({ success: true, data: recorded } as never);
  });
  it('chỉ tải khi mở và encode request ID, gửi token hiện tại', async () => {
    render(<OperatingFeeSummaryPanel requestId="request/1" userId="org-1" />);
    expect(fetchApi).not.toHaveBeenCalled();
    openPanel();
    expect(await screen.findByText('999 ₫')).toBeInTheDocument();
    expect(fetchApi).toHaveBeenCalledWith('/api/disbursement/operating-fees/request%2F1', expect.objectContaining({
      headers: { Authorization: 'Bearer token-1' }, cache: 'no-store', signal: expect.any(AbortSignal)
    }));
    expect(screen.getByText('Tổng phí đã hoàn')).toBeInTheDocument();
    expect(screen.getByText('Phần tổ chức chịu sau hoàn')).toBeInTheDocument();
    expect(screen.getByText('1.000 ₫')).toBeInTheDocument();
  });
  it('chưa có chứng từ không hiển thị miễn phí hoặc đã thanh toán', async () => {
    vi.mocked(fetchApi).mockResolvedValue({ success: true, data: { requestId: 'request/1', status: 'UNVERIFIED',
      actualFeeVnd: null, refundedFeeVnd: null, organization: null, system: null } } as never);
    render(<OperatingFeeSummaryPanel requestId="request/1" userId="org-1" />); openPanel();
    expect(await screen.findByText('Chưa xác định')).toBeInTheDocument();
    expect(screen.queryByText('0 ₫')).not.toBeInTheDocument();
    expect(screen.queryByText(/Đã thanh toán/)).not.toBeInTheDocument();
  });
  it('phí 0 có chứng từ hiển thị đúng và không thêm mục hoàn', async () => {
    vi.mocked(fetchApi).mockResolvedValue({ success: true, data: { ...recorded, actualFeeVnd: '0', refundedFeeVnd: '0',
      organization: { chargedVnd: '0', refundedVnd: '0', netVnd: '0' }, system: { chargedVnd: '0', refundedVnd: '0', netVnd: '0' } } } as never);
    render(<OperatingFeeSummaryPanel requestId="request/1" userId="org-1" />); openPanel();
    expect(await screen.findAllByText('0 ₫')).toHaveLength(3);
    expect(screen.queryByText('Tổng phí đã hoàn')).not.toBeInTheDocument();
  });
  it('không làm tròn số vượt Number.MAX_SAFE_INTEGER', async () => {
    vi.mocked(fetchApi).mockResolvedValue({ success: true, data: { ...recorded, actualFeeVnd: '9007199254740993' } } as never);
    render(<OperatingFeeSummaryPanel requestId="request/1" userId="org-1" />); openPanel();
    expect(await screen.findByText('9.007.199.254.740.993 ₫')).toBeInTheDocument();
  });
  it.each([
    [{ statusCode: 409, errorCode: 'FEE_LEDGER_INCONSISTENT' }, 'Phí đang chờ đối soát.'],
    [{ statusCode: 403 }, 'Chưa tải được thông tin phí.'],
    [new Error('network'), 'Chưa tải được thông tin phí.']
  ])('lỗi không hiển thị số liệu cũ, cho thử lại (%s)', async (error, message) => {
    vi.mocked(fetchApi).mockRejectedValueOnce(error);
    render(<OperatingFeeSummaryPanel requestId="request/1" userId="org-1" />); openPanel();
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(screen.queryByText('999 ₫')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    expect(await screen.findByText('999 ₫')).toBeInTheDocument();
  });
  it.each([null, { ...recorded, requestId: 'other' }, { ...recorded, organization: null },
    { ...recorded, actualFeeVnd: '1.5' }])('không render payload thiếu hoặc sai hồ sơ (%s)', async data => {
    vi.mocked(fetchApi).mockResolvedValue({ success: true, data } as never);
    render(<OperatingFeeSummaryPanel requestId="request/1" userId="org-1" />); openPanel();
    expect(await screen.findByRole('alert')).toHaveTextContent('Chưa tải được thông tin phí.');
  });
  it('bỏ phản hồi trễ của hồ sơ cũ khi chuyển hồ sơ', async () => {
    let finish!: (value: never) => void;
    vi.mocked(fetchApi).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const view = render(<OperatingFeeSummaryPanel requestId="request/1" userId="org-1" />); openPanel();
    await waitFor(() => expect(fetchApi).toHaveBeenCalledTimes(1));
    vi.mocked(fetchApi).mockResolvedValue({ success: true, data: { requestId: 'new', status: 'UNVERIFIED' } } as never);
    view.rerender(<OperatingFeeSummaryPanel requestId="new" userId="org-1" />);
    expect(await screen.findByText('Chưa xác định')).toBeInTheDocument();
    await act(async () => { finish({ success: true, data: recorded } as never); });
    expect(screen.queryByText('999 ₫')).not.toBeInTheDocument();
    expect((vi.mocked(fetchApi).mock.calls[0][1]?.signal as AbortSignal).aborted).toBe(true);
  });
  it('phiên đã đổi không gửi token cho userId cũ', async () => {
    vi.mocked(readAuthSession).mockReturnValue({ userId: 'other', accessToken: 'other-token' });
    render(<OperatingFeeSummaryPanel requestId="request/1" userId="org-1" />); openPanel();
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(fetchApi).not.toHaveBeenCalled();
  });
  it('bỏ phản hồi nếu đăng xuất trong lúc đang tải', async () => {
    let finish!: (value: never) => void;
    vi.mocked(fetchApi).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    render(<OperatingFeeSummaryPanel requestId="request/1" userId="org-1" />); openPanel();
    await waitFor(() => expect(fetchApi).toHaveBeenCalledTimes(1));
    vi.mocked(readAuthSession).mockReturnValue({ userId: '', accessToken: '' });
    await act(async () => { finish({ success: true, data: recorded } as never); });
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.queryByText('999 ₫')).not.toBeInTheDocument();
  });
});
