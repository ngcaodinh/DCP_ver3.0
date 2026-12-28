import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ api: vi.fn(), role: 'admin', status: 'CLOSED', push: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: mocks.push }), useSearchParams: () => new URLSearchParams('roundId=round-1') }));
vi.mock('@/app/utils/authSession', () => ({ authenticationSessionUpdatedEventName: 'session-updated', readAuthSession: () => ({ accessToken: 'test', userId: 'operator', userRole: mocks.role }) }));
vi.mock('@/app/qf-governance/qfApi', async original => ({ ...await original<typeof import('@/app/qf-governance/qfApi')>(), qfApi: mocks.api, qfError: (error: Error) => error?.message || 'Thao tác chưa hoàn tất' }));

import QfWorkspace from '@/app/qf-governance/QfWorkspace';

/** Tạo cache độc lập cho từng phiên kiểm thử UI quản trị. */
function renderWorkspace(): QueryClient {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(<QueryClientProvider client={client}><QfWorkspace /></QueryClientProvider>);
  return client;
}

describe('QF governance workspace', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.role = 'admin';
    mocks.status = 'CLOSED';
    mocks.api.mockImplementation(async (path: string) => path.startsWith('/qf-rounds?page=')
      ? { items: [{ roundId: 'round-1', name: 'Vòng đối ứng tháng 1', startAt: '2026-01-01T00:00:00Z', endAt: '2026-02-01T00:00:00Z', matchingPoolAmount: 1000, status: mocks.status }], hasMore: false }
      : { items: [], hasMore: false });
  });

  it('không tải dữ liệu quản trị cho tài khoản ngoài vai được phép', async () => {
    mocks.role = 'organizations';
    renderWorkspace();
    expect(await screen.findByText('Tài khoản này không có quyền quản trị quỹ đối ứng.')).toBeInTheDocument();
    expect(mocks.api).not.toHaveBeenCalled();
  });

  it('chỉ chốt snapshot sau khi người vận hành xác nhận tính bất biến', async () => {
    renderWorkspace();
    const settle = await screen.findByRole('button', { name: 'Chốt phân bổ và cấn trừ' });
    expect(settle).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox', { name: /Tôi đã kiểm tra dữ liệu đóng góp/ }));
    fireEvent.click(settle);
    await waitFor(() => expect(mocks.api).toHaveBeenCalledWith('/qf-rounds/round-1/settle', 'POST', {}));
  });

  it('hiển thị lỗi chốt và giữ hồ sơ để vận hành kiểm tra lại', async () => {
    mocks.api.mockImplementation(async (path: string, method = 'GET') => {
      if (method === 'POST') throw new Error('Round đã thay đổi bởi người khác');
      return path.startsWith('/qf-rounds?page=') ? { items: [{ roundId: 'round-1', name: 'Vòng kiểm tra', startAt: '2026-01-01', endAt: '2026-02-01', matchingPoolAmount: 1000, status: 'CLOSED' }], hasMore: false } : { items: [], hasMore: false };
    });
    renderWorkspace();
    await screen.findByRole('button', { name: 'Chốt phân bổ và cấn trừ' });
    fireEvent.click(screen.getByRole('checkbox', { name: /Tôi đã kiểm tra dữ liệu đóng góp/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Chốt phân bổ và cấn trừ' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Round đã thay đổi bởi người khác');
  });

  it('không gửi vòng có mốc kết thúc trước mốc bắt đầu', async () => {
    renderWorkspace();
    await screen.findByRole('button', { name: 'Tạo vòng nháp' });
    fireEvent.change(screen.getByLabelText('Bắt đầu (giờ địa phương)'), { target: { value: '2026-10-02T08:00' } });
    fireEvent.change(screen.getByLabelText('Kết thúc (giờ địa phương)'), { target: { value: '2026-10-01T08:00' } });
    fireEvent.submit(screen.getByRole('button', { name: 'Tạo vòng nháp' }).closest('form')!);
    expect(await screen.findByRole('alert')).toHaveTextContent('Kiểm tra lại thời gian');
    expect(mocks.api.mock.calls.some(call => call[1] === 'POST')).toBe(false);
  });

  it('refresh lỗi mạng giữ vòng nhưng khóa tạo/chốt; thử lại thành công mới mở thao tác', async () => {
    const client = renderWorkspace();
    await screen.findByRole('button', { name: 'Chốt phân bổ và cấn trừ' });
    fireEvent.click(screen.getByRole('checkbox', { name: /Tôi đã kiểm tra dữ liệu đóng góp/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Chốt phân bổ và cấn trừ' })).toBeEnabled());
    mocks.api.mockRejectedValueOnce(new Error('Mất kết nối'));
    await act(async () => { await client.invalidateQueries({ queryKey: ['qf-governance', 'operator', 'rounds'] }); });
    expect(await screen.findByRole('alert')).toHaveTextContent('Đang hiển thị dữ liệu lần tải trước');
    expect(screen.getByRole('button', { name: 'Chốt phân bổ và cấn trừ' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Tạo vòng nháp' })).toBeDisabled();
    expect(screen.getByLabelText('Mã vòng')).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Chốt phân bổ và cấn trừ' })).toBeEnabled();
  });

  it.each([401, 403, 404])('ẩn vòng cache và biểu mẫu khi API trả %s', async statusCode => {
    const client = renderWorkspace();
    await screen.findByRole('button', { name: 'Chốt phân bổ và cấn trừ' });
    mocks.api.mockRejectedValueOnce(Object.assign(new Error('Không thể truy cập'), { statusCode }));
    await act(async () => { await client.invalidateQueries({ queryKey: ['qf-governance', 'operator', 'rounds'] }); });
    await screen.findByRole('alert');
    expect(screen.queryByText('Vòng đối ứng tháng 1')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Tạo vòng nháp' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Chốt phân bổ và cấn trừ' })).not.toBeInTheDocument();
  });

  it.each([503, 403])('sổ ứng tải lại lỗi %s thì không cho chốt trên dữ liệu cũ', async statusCode => {
    const client = renderWorkspace();
    await screen.findByRole('button', { name: 'Chốt phân bổ và cấn trừ' });
    fireEvent.click(screen.getByRole('checkbox', { name: /Tôi đã kiểm tra dữ liệu đóng góp/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Chốt phân bổ và cấn trừ' })).toBeEnabled());
    mocks.api.mockRejectedValueOnce(Object.assign(new Error('Không tải được sổ ứng'), { statusCode }));
    await act(async () => { await client.invalidateQueries({ queryKey: ['qf-governance', 'operator', 'advances'] }); });
    await screen.findByRole('alert');
    if (statusCode === 503) expect(screen.getByRole('button', { name: 'Chốt phân bổ và cấn trừ' })).toBeDisabled();
    else expect(screen.queryByRole('button', { name: 'Chốt phân bổ và cấn trừ' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Thử lại sổ ứng' })).toBeEnabled();
  });

  it('mất vai quản trị qua sự kiện phiên thì ẩn hồ sơ đang mở', async () => {
    renderWorkspace();
    await screen.findByRole('button', { name: 'Chốt phân bổ và cấn trừ' });
    act(() => { mocks.role = 'organizations'; window.dispatchEvent(new Event('session-updated')); });
    expect(screen.getByText('Tài khoản này không có quyền quản trị quỹ đối ứng.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Chốt phân bổ và cấn trừ' })).not.toBeInTheDocument();
  });

  it('đang tạo vòng thì khóa input và không gửi lại khi submit lần hai', async () => {
    renderWorkspace();
    const submit = await screen.findByRole('button', { name: 'Tạo vòng nháp' });
    fireEvent.change(screen.getByLabelText('Bắt đầu (giờ địa phương)'), { target: { value: '2026-10-01T08:00' } });
    fireEvent.change(screen.getByLabelText('Kết thúc (giờ địa phương)'), { target: { value: '2026-10-02T08:00' } });
    fireEvent.change(screen.getByLabelText('Quỹ đối ứng (VNĐ)'), { target: { value: '1000' } });
    mocks.api.mockImplementationOnce(() => new Promise(() => {}));
    fireEvent.submit(submit.closest('form')!);
    await waitFor(() => expect(screen.getByLabelText('Mã vòng')).toBeDisabled());
    fireEvent.submit(submit.closest('form')!);
    expect(mocks.api.mock.calls.filter(call => call[1] === 'POST')).toHaveLength(1);
  });

  it('khóa form khoản ứng khi Round đang mở nhưng sổ ứng chưa đọc lại thành công', async () => {
    mocks.api.mockImplementation(async (path: string) => path.startsWith('/qf-rounds?page=')
      ? { items: [{ roundId: 'round-1', name: 'Vòng đang mở', startAt: '2026-01-01', endAt: '2099-01-01', matchingPoolAmount: 1000, status: 'OPEN' }], hasMore: false }
      : { items: [], hasMore: false });
    const client = renderWorkspace();
    await screen.findByRole('button', { name: 'Ghi sổ khoản ứng' });
    await waitFor(() => expect(screen.getByLabelText('Mã dự án')).toBeEnabled());
    mocks.api.mockRejectedValueOnce(new Error('Mất kết nối sổ ứng'));
    await act(async () => { await client.invalidateQueries({ queryKey: ['qf-governance', 'operator', 'advances'] }); });
    await screen.findByRole('alert');
    expect(screen.getByLabelText('Mã dự án')).toBeDisabled();
    fireEvent.submit(screen.getByRole('button', { name: 'Ghi sổ khoản ứng' }).closest('form')!);
    expect(mocks.api.mock.calls.some(call => call[1] === 'POST')).toBe(false);
  });
});
