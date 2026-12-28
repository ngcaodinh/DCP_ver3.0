import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ api: vi.fn(), replace: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: mocks.replace }), useSearchParams: () => new URLSearchParams('requestId=cerf-1') }));
vi.mock('@/app/emergency-disbursement/operatingFundingApi', async original => ({ ...await original<typeof import('@/app/emergency-disbursement/operatingFundingApi')>(), operatingFundingApi: mocks.api }));
import { OperatingFundingPanel } from '@/app/emergency-disbursement/OperatingFundingPanel';
import { operatingCheckoutUrl } from '@/app/emergency-disbursement/operatingFundingApi';
const item = { fundingId: 'funding-1', ownerKind: 'ORGANIZATION', amountVnd: 100_000, createdAt: '2026-09-29', bankConfirmedAt: null, paymentUrl: 'https://pay.payos.vn/web/id' };

/** Mở phần kinh phí theo hành vi details với cache riêng của từng ca. */
function showPanel(open = true, role: 'admin' | 'organizations' = 'organizations') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const view = render(<QueryClientProvider client={client}><OperatingFundingPanel userId="actor" role={role} /></QueryClientProvider>);
  if (open) { const details = view.container.querySelector('details')!; details.open = true; fireEvent(details, new Event('toggle')); }
  return view;
}

describe('C1-F.2: tiền nạp kinh phí trên giao diện', () => {
  beforeEach(() => { vi.resetAllMocks(); mocks.api.mockResolvedValue({ items: [] }); });
  it('chỉ tải khi mở, nhãn chủ tiền đúng vai và không công bố số dư có thể chi', async () => {
    const view = showPanel(false, 'admin');
    expect(mocks.api).not.toHaveBeenCalled();
    const details = view.container.querySelector('details')!; details.open = true; fireEvent(details, new Event('toggle'));
    expect(await screen.findByText('Chưa có khoản nạp kinh phí.')).toBeInTheDocument();
    expect(screen.getByText(/Kinh phí hệ thống/)).toBeInTheDocument();
    expect(mocks.api).toHaveBeenCalledWith('?page=1');
    expect(screen.queryByText(/Số dư khả dụng/)).not.toBeInTheDocument();
  });
  it.each([null, '2026-09-29'])('chỉ ghi trạng thái tiền nạp %s, không nhầm thành đã chi phí hoặc cấp Vault', async bankConfirmedAt => {
    mocks.api.mockResolvedValue({ items: [{ ...item, bankConfirmedAt }] }); showPanel();
    expect(await screen.findByText(bankConfirmedAt ? 'Đã xác nhận tiền nạp' : 'Chờ xác nhận tiền nạp')).toBeInTheDocument();
    expect(Boolean(screen.queryByRole('link', { name: 'Mở thanh toán PayOS' }))).toBe(!bankConfirmedAt);
    expect(screen.queryByRole('button', { name: /MetaMask/ })).not.toBeInTheDocument();
    expect(screen.queryByText(/Đã thanh toán phí/)).not.toBeInTheDocument();
  });
  it('khôi phục link dùng khoản nạp cũ, không POST một khoản nạp khác', async () => {
    let recovered = false;
    mocks.api.mockImplementation(async (path: string) => {
      if (path.endsWith('/payment-link')) { recovered = true; return item; }
      return { items: [{ ...item, paymentUrl: recovered ? item.paymentUrl : null }] };
    });
    showPanel(); fireEvent.click(await screen.findByRole('button', { name: 'Tìm lại link PayOS' }));
    expect(await screen.findByRole('link', { name: 'Mở thanh toán PayOS' })).toHaveAttribute('href', item.paymentUrl);
    expect(mocks.api).toHaveBeenCalledWith('/funding-1/payment-link', {});
    expect(mocks.api).not.toHaveBeenCalledWith('', expect.anything());
  });
  it('timeout giữ UUID và số tiền khi thử lại; không nhận thông tin chủ tiền từ form', async () => {
    mocks.api.mockImplementation(async (_path: string, body?: unknown) => { if (body) throw new Error('Kết nối bị ngắt.'); return { items: [] }; });
    showPanel(); await screen.findByText('Chưa có khoản nạp kinh phí.');
    fireEvent.change(screen.getByLabelText('Số tiền nạp kinh phí (VNĐ)'), { target: { value: '100000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Tạo mã nạp kinh phí' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Kết nối bị ngắt.');
    const first = mocks.api.mock.calls.find(([, body]) => Boolean(body))![1];
    expect(Object.keys(first).sort()).toEqual(['amountVnd', 'fundingId']);
    expect(screen.getByLabelText('Số tiền nạp kinh phí (VNĐ)')).toBeDisabled();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Thử lại cùng yêu cầu' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại cùng yêu cầu' }));
    await waitFor(() => expect(mocks.api.mock.calls.filter(([, body]) => Boolean(body))).toHaveLength(2));
    expect(mocks.api.mock.calls.filter(([, body]) => Boolean(body))[1][1]).toEqual(first);
  });
  it('khóa gửi lặp khi yêu cầu đang xử lý', async () => {
    let finish!: (value: unknown) => void;
    mocks.api.mockImplementation(async (_path: string, body?: unknown) => body ? new Promise(resolve => { finish = resolve; }) : { items: [] });
    showPanel(); await screen.findByText('Chưa có khoản nạp kinh phí.');
    const input = screen.getByLabelText('Số tiền nạp kinh phí (VNĐ)');
    fireEvent.change(input, { target: { value: '100000' } });
    fireEvent.submit(input.closest('form')!); fireEvent.submit(input.closest('form')!);
    await waitFor(() => expect(mocks.api.mock.calls.filter(([, body]) => Boolean(body))).toHaveLength(1));
    expect(screen.getByRole('button', { name: 'Thử lại cùng yêu cầu' })).toBeDisabled();
    finish(item);
    await waitFor(() => expect(input).toHaveValue(''));
  });
  it.each(['9999', '1.5', '9007199254740992', '1e5'])('từ chối số tiền không hợp lệ %s trước API', async value => {
    showPanel(); await screen.findByText('Chưa có khoản nạp kinh phí.');
    fireEvent.change(screen.getByLabelText('Số tiền nạp kinh phí (VNĐ)'), { target: { value } });
    fireEvent.click(screen.getByRole('button', { name: 'Tạo mã nạp kinh phí' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Nhập số tiền nguyên từ 10.000 VNĐ.');
    expect(mocks.api).not.toHaveBeenCalledWith('', expect.anything());
  });
  it.each([401, 403])('thu hồi quyền %s ẩn dữ liệu và biểu mẫu cũ', async statusCode => {
    mocks.api.mockResolvedValueOnce({ items: [item] }).mockRejectedValue(Object.assign(new Error('Quyền đã bị thu hồi.'), { statusCode }));
    showPanel(); await screen.findByRole('link', { name: 'Mở thanh toán PayOS' });
    fireEvent.click(screen.getByRole('button', { name: 'Làm mới kinh phí' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Quyền đã bị thu hồi.');
    expect(screen.queryByRole('link', { name: 'Mở thanh toán PayOS' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Số tiền nạp kinh phí (VNĐ)')).not.toBeInTheDocument();
  });
  it('chuyển trang giữ nguyên hồ sơ đang xem', async () => {
    mocks.api.mockResolvedValue({ items: Array.from({ length: 25 }, (_, index) => ({ ...item, fundingId: `funding-${index}` })) });
    showPanel(); fireEvent.click(await screen.findByRole('button', { name: 'Trang tiếp' }));
    expect(mocks.replace).toHaveBeenCalledWith('/emergency-disbursement?requestId=cerf-1&operatingPage=2', { scroll: false });
  });
  it.each(['javascript:alert(1)', 'https://pay.payos.vn.evil.test/', 'https://user@pay.payos.vn/', 'https://pay.payos.vn:444/', 'http://pay.payos.vn/'])('không mở URL ngoài checkout %s', url => {
    expect(operatingCheckoutUrl(url)).toBeNull();
  });
});
