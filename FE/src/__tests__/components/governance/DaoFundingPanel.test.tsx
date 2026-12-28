import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ api: vi.fn(), send: vi.fn(), replace: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: mocks.replace }), useSearchParams: () => new URLSearchParams() }));
vi.mock('@/app/emergency-disbursement/daoFundingApi', async original => ({ ...await original<typeof import('@/app/emergency-disbursement/daoFundingApi')>(), daoFundingApi: mocks.api, sendDaoFundingTransaction: mocks.send }));
import { DaoFundingPanel } from '@/app/emergency-disbursement/DaoFundingPanel';
const item = { fundingId: 'funding-1', amountVnd: 100_000, createdAt: '2026-09-27', bankConfirmedAt: null, transactionHash: null, paymentUrl: 'https://pay.payos.vn/web/id' };

/** Mở phần nạp theo hành vi details thật với cache riêng cho mỗi ca. */
function showPanel(open = true) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const view = render(<QueryClientProvider client={client}><DaoFundingPanel userId="admin" /></QueryClientProvider>);
  if (open) { const details = view.container.querySelector('details')!; details.open = true; fireEvent(details, new Event('toggle')); }
  return view;
}

describe('C1: giao diện nguồn dự trữ DAO', () => {
  beforeEach(() => { vi.resetAllMocks(); mocks.api.mockResolvedValue({ items: [] }); });
  it('chỉ tải khoản nạp khi người vận hành mở phần dự trữ', async () => {
    const view = showPanel(false);
    expect(mocks.api).not.toHaveBeenCalled();
    const details = view.container.querySelector('details')!; details.open = true; fireEvent(details, new Event('toggle'));
    expect(await screen.findByText('Chưa có khoản nạp dự trữ.')).toBeInTheDocument();
    expect(mocks.api).toHaveBeenCalledWith('?page=1');
  });
  it('chưa có tiền thực chỉ mở link PayOS, không cấp hạn mức', async () => {
    mocks.api.mockResolvedValue({ items: [item] }); showPanel();
    expect(await screen.findByText('Chờ ngân hàng xác nhận')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Mở thanh toán PayOS' })).toHaveAttribute('href', item.paymentUrl);
    expect(screen.queryByRole('button', { name: 'Cấp hạn mức bằng MetaMask' })).not.toBeInTheDocument();
  });

  it('tìm lại link bị mất vẫn giữ khoản nạp cũ và không mở ví cấp hạn mức', async () => {
    let recovered = false;
    mocks.api.mockImplementation(async (path: string) => {
      if (path.endsWith('/payment-link')) { recovered = true; return item; }
      return { items: [{ ...item, paymentUrl: recovered ? item.paymentUrl : null }] };
    });
    showPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Tìm lại link PayOS' }));
    expect(await screen.findByRole('link', { name: 'Mở thanh toán PayOS' })).toHaveAttribute('href', item.paymentUrl);
    expect(mocks.api).toHaveBeenCalledWith('/funding-1/payment-link', {});
    expect(mocks.api).not.toHaveBeenCalledWith('', expect.anything());
    expect(mocks.send).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Cấp hạn mức bằng MetaMask' })).not.toBeInTheDocument();
  });
  it('API tạo lỗi giữ UUID và amount để thử lại cùng ý định', async () => {
    mocks.api.mockImplementation(async (_path: string, body?: unknown) => { if (body) throw new Error('Kết nối bị ngắt.'); return { items: [] }; });
    showPanel(); await screen.findByText('Chưa có khoản nạp dự trữ.');
    fireEvent.change(screen.getByLabelText('Số tiền nạp DAO (VNĐ)'), { target: { value: '100000' } });
    fireEvent.submit(screen.getByLabelText('Số tiền nạp DAO (VNĐ)').closest('form')!);
    expect(await screen.findByRole('alert')).toHaveTextContent('Kết nối bị ngắt.');
    const first = mocks.api.mock.calls.find(([, body]) => Boolean(body))![1];
    expect(screen.getByLabelText('Số tiền nạp DAO (VNĐ)')).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại cùng yêu cầu' }));
    await waitFor(() => expect(mocks.api.mock.calls.filter(([, body]) => Boolean(body))).toHaveLength(2));
    expect(mocks.api.mock.calls.filter(([, body]) => Boolean(body))[1][1]).toEqual(first);
  });
  it('ví trả hash thì giữ để xác nhận, lỗi confirmations không gửi ví lần nữa', async () => {
    const paid = { ...item, bankConfirmedAt: '2026-09-27' };
    const hash = `0x${'a'.repeat(64)}`;
    mocks.api.mockImplementation(async (path: string) => {
      if (path.endsWith('/transaction')) return { data: '0xdata' };
      if (path.endsWith('/confirm')) throw new Error('Chưa đủ xác nhận.');
      return { items: [paid] };
    });
    mocks.send.mockResolvedValue(hash); showPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Cấp hạn mức bằng MetaMask' }));
    await waitFor(() => expect(screen.getByLabelText('Mã giao dịch cấp hạn mức')).toHaveValue(hash));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Xác nhận cấp hạn mức' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận cấp hạn mức' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Chưa đủ xác nhận.');
    expect(screen.getByLabelText('Mã giao dịch cấp hạn mức')).toHaveValue(hash);
    expect(mocks.send).toHaveBeenCalledOnce();
  });
  it('lỗi làm mới khóa cấp hạn mức dù còn dữ liệu cũ', async () => {
    mocks.api.mockResolvedValueOnce({ items: [{ ...item, bankConfirmedAt: '2026-09-27' }] }).mockRejectedValue(new Error('Không đọc được tiền nạp.'));
    showPanel(); await screen.findByRole('button', { name: 'Cấp hạn mức bằng MetaMask' });
    fireEvent.click(screen.getByRole('button', { name: 'Làm mới tiền nạp' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Không đọc được tiền nạp.');
    expect(screen.getByRole('button', { name: 'Cấp hạn mức bằng MetaMask' })).toBeDisabled();
  });

  it.each([401, 403])('thu hồi quyền %s phải ẩn dữ liệu nạp và biểu mẫu cũ', async statusCode => {
    mocks.api.mockResolvedValueOnce({ items: [item] }).mockRejectedValue(Object.assign(new Error('Quyền đã bị thu hồi.'), { statusCode }));
    showPanel(); await screen.findByRole('link', { name: 'Mở thanh toán PayOS' });
    fireEvent.click(screen.getByRole('button', { name: 'Làm mới tiền nạp' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Quyền đã bị thu hồi.');
    expect(screen.queryByRole('link', { name: 'Mở thanh toán PayOS' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Số tiền nạp DAO (VNĐ)')).not.toBeInTheDocument();
  });
});
