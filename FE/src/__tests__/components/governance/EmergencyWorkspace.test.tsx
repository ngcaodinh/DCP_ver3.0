import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ api: vi.fn(), session: vi.fn(), push: vi.fn(), search: 'requestId=cerf-1' }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(mocks.search), useRouter: () => ({ push: mocks.push }) }));
vi.mock('@/app/utils/authSession', () => ({ authenticationSessionUpdatedEventName: 'auth-session-updated', readAuthSession: mocks.session }));
vi.mock('@/app/emergency-disbursement/emergencyApi', () => ({ emergencyApi: mocks.api, emergencyErrorMessage: () => 'Không tải được hồ sơ.', emergencyStatusLabels: {} }));
vi.mock('@/app/emergency-disbursement/EmergencyDetailPanel', () => ({ EmergencyDetailPanel: () => <section aria-label="Chi tiết hồ sơ">Chi tiết CERF</section> }));
vi.mock('@/app/emergency-disbursement/EmergencyForms', () => ({ EmergencyForms: () => <form aria-label="Tạo hồ sơ CERF" /> }));
import EmergencyWorkspace from '@/app/emergency-disbursement/EmergencyWorkspace';

/** Dựng màn CERF với cache riêng và tắt retry tự động để kiểm tra thao tác phục hồi. */
function renderWorkspace(): ReturnType<typeof render> {
  return render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><EmergencyWorkspace /></QueryClientProvider>);
}

describe('CERF email entry and focused workspace', () => {
  beforeEach(() => { vi.resetAllMocks(); mocks.search = 'requestId=cerf-1'; mocks.session.mockReturnValue({}); mocks.api.mockResolvedValue({ items: [] }); });
  it('giữ hồ sơ trong đường đăng nhập và không đọc API riêng tư khi chưa có phiên', () => {
    render(<QueryClientProvider client={new QueryClient()}><EmergencyWorkspace /></QueryClientProvider>);
    const link = screen.getByRole('link', { name: 'Đăng nhập quản trị bằng MetaMask' });
    const url = new URL(link.getAttribute('href')!, 'https://dcp.example');
    expect(url.pathname).toBe('/governance/login');
    expect(url.searchParams.get('returnTo')).toBe('/emergency-disbursement?requestId=cerf-1');
    expect(mocks.api).not.toHaveBeenCalled();
  });
  it('vào CERF không qua hồ sơ thì dùng trang đăng nhập thông thường', () => {
    mocks.search = '';
    render(<QueryClientProvider client={new QueryClient()}><EmergencyWorkspace /></QueryClientProvider>);
    expect(screen.getByRole('link', { name: 'Đăng nhập quản trị bằng MetaMask' })).toHaveAttribute('href', '/governance/login');
  });

  it('ưu tiên hồ sơ trong thứ tự đọc và thu gọn form tạo mới, không hiện phân trang rỗng', async () => {
    mocks.session.mockReturnValue({ accessToken: 'test-token', userId: 'org-1', userRole: 'organizations' });
    renderWorkspace();
    await screen.findByText('Chưa có hồ sơ.');
    const detail = screen.getByRole('region', { name: 'Chi tiết hồ sơ' });
    const listTitle = screen.getByRole('heading', { name: 'Hồ sơ CERF' });
    expect(detail.compareDocumentPosition(listTitle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const summary = screen.getByText('Tạo hồ sơ cứu trợ');
    expect(summary.closest('details')).not.toHaveAttribute('open');
    expect(screen.getByRole('form', { name: 'Tạo hồ sơ CERF' })).not.toBeVisible();
    fireEvent.click(summary);
    expect(screen.getByRole('form', { name: 'Tạo hồ sơ CERF' })).toBeVisible();
    expect(screen.queryByRole('navigation', { name: 'Phân trang hồ sơ' })).not.toBeInTheDocument();
  });

  it('cho phép thử lại khi tải lỗi, vẫn quay lại được từ trang rỗng sau trang đầu', async () => {
    mocks.session.mockReturnValue({ accessToken: 'test-token', userId: 'member-1', userRole: 'executive_member' });
    mocks.search = 'requestId=cerf-1&page=2&vendorPage=3';
    mocks.api.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ items: [] });
    renderWorkspace();
    expect(await screen.findByRole('alert')).toHaveTextContent('Không tải được hồ sơ.');
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    await screen.findByText('Chưa có hồ sơ.');
    expect(screen.getByRole('button', { name: 'Trang tiếp' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Trang trước' }));
    expect(mocks.push).toHaveBeenCalledWith('/emergency-disbursement?page=1&vendorPage=3');
    expect(mocks.api).toHaveBeenCalledTimes(2);
  });

  it('đổi sang tài khoản không có quyền sẽ ẩn hồ sơ và không đọc thêm API', async () => {
    mocks.session.mockReturnValue({ accessToken: 'test-token', userId: 'member-1', userRole: 'executive_member' });
    renderWorkspace();
    await screen.findByText('Chưa có hồ sơ.');
    mocks.session.mockReturnValue({ accessToken: 'test-token', userId: 'donor-1', userRole: 'donor' });
    fireEvent(window, new Event('auth-session-updated'));
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Chi tiết hồ sơ' })).not.toBeInTheDocument());
    expect(screen.getByRole('alert')).toHaveTextContent('không có quyền');
    expect(screen.getByRole('link', { name: 'Về trang chủ' })).toHaveAttribute('href', '/');
    expect(mocks.api).toHaveBeenCalledTimes(1);
  });
});
