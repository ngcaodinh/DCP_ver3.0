import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ api: vi.fn(), replace: vi.fn(), search: '' }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: mocks.replace }), useSearchParams: () => new URLSearchParams(mocks.search) }));
vi.mock('@/app/emergency-disbursement/emergencyApi', async importOriginal => ({
  ...await importOriginal<typeof import('@/app/emergency-disbursement/emergencyApi')>(), emergencyApi: mocks.api
}));
import { EmergencyForms } from '@/app/emergency-disbursement/EmergencyForms';

/** Tạo cache độc lập để kiểm loading, phân trang và quyền của form CERF. */
function renderForms(role = 'organizations'): ReturnType<typeof render> {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(<QueryClientProvider client={client}><EmergencyForms role={role} userId="user-1" onCreated={vi.fn()} /></QueryClientProvider>);
}

describe('CERF: form gọn và phân trang nhà cung cấp', () => {
  beforeEach(() => { vi.resetAllMocks(); mocks.search = ''; mocks.api.mockResolvedValue({ items: [] }); });

  it('không tải vendor hoặc hiển thị card rỗng cho người chỉ ký', () => {
    const view = renderForms('executive_member');
    expect(view.container).toBeEmptyDOMElement();
    expect(mocks.api).not.toHaveBeenCalled();
  });

  it('danh sách rỗng có hướng dẫn và không hiện phân trang thừa', async () => {
    renderForms();
    expect(await screen.findByText('Chưa có nhà cung cấp trên trang này.')).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'Phân trang nhà cung cấp' })).not.toBeInTheDocument();
  });

  it('khôi phục trang từ URL và giữ hồ sơ đang mở khi chuyển trang vendor', async () => {
    mocks.search = 'requestId=cerf-1&page=3&vendorPage=2.8';
    renderForms();
    await screen.findByText('Chưa có nhà cung cấp trên trang này.');
    expect(mocks.api).toHaveBeenCalledWith('/vendors?page=2');
    fireEvent.click(screen.getByRole('button', { name: 'Trang trước' }));
    expect(mocks.replace).toHaveBeenCalledWith('/emergency-disbursement?requestId=cerf-1&page=3&vendorPage=1', { scroll: false });
  });

  it('đang tải có trạng thái rõ ràng và khóa phân trang để tránh nhảy liên tiếp', async () => {
    mocks.search = 'vendorPage=2';
    mocks.api.mockReturnValue(new Promise(() => {}));
    renderForms();
    await waitFor(() => expect(mocks.api).toHaveBeenCalledWith('/vendors?page=2'));
    expect(screen.getByRole('status')).toHaveTextContent('Đang tải nhà cung cấp');
    expect(screen.getByRole('button', { name: 'Trang trước' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Trang tiếp' })).toBeDisabled();
  });

  it('khóa đầu vào khi lưu chứng thực, chặn gửi lại và giữ dữ liệu khi API lỗi', async () => {
    let rejectSave: ((reason: Error) => void) | undefined;
    mocks.api.mockReturnValue(new Promise((_resolve, reject) => { rejectSave = reject; }));
    renderForms('regulatory');
    fireEvent.change(screen.getByLabelText('Mã dự án'), { target: { value: '123' } });
    fireEvent.change(screen.getByLabelText('Liên kết công bố VNDMS chính thức'), { target: { value: 'https://vndms.gov.vn/publication/1' } });
    fireEvent.change(screen.getByLabelText('CID tài liệu công bố'), { target: { value: 'bafy-evidence' } });
    const form = screen.getByLabelText('Mã dự án').closest('form')!;
    fireEvent.submit(form);
    await waitFor(() => expect(screen.getByLabelText('Mã dự án')).toBeDisabled());
    expect(screen.getByRole('status')).toHaveTextContent('Đang lưu');
    fireEvent.submit(form);
    expect(mocks.api).toHaveBeenCalledTimes(1);
    rejectSave?.(new Error('Không thể lưu chứng thực.'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Không thể lưu chứng thực.');
    expect(screen.getByLabelText('Mã dự án')).toHaveValue('123');
    expect(screen.getByLabelText('CID tài liệu công bố')).toHaveValue('bafy-evidence');
    expect(screen.getByRole('button', { name: 'Ghi nhận chứng thực' })).toBeEnabled();
  });

  it('mốc thời gian trống không làm vỡ form hoặc gửi payload sai', async () => {
    renderForms();
    await screen.findByText('Chưa có nhà cung cấp trên trang này.');
    mocks.api.mockClear();
    fireEvent.submit(screen.getByLabelText('Mã dự án').closest('form')!);
    expect(screen.getByRole('alert')).toHaveTextContent('mốc thời gian cứu sinh hợp lệ');
    expect(mocks.api).not.toHaveBeenCalled();
  });

  it('đề nghị ngoại lệ là tùy chọn, bật mới hiện hai trường căn cứ bổ sung', async () => {
    renderForms();
    await screen.findByText('Chưa có nhà cung cấp trên trang này.');
    expect(screen.queryByLabelText('Thời điểm bắt đầu thiên tai theo công bố VNDMS')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('Khi GDACS gián đoạn'));
    fireEvent.click(screen.getByLabelText('Đề nghị ngoại lệ nếu hệ thống xác nhận lỗi nguồn'));
    expect(screen.getByLabelText('Thời điểm bắt đầu thiên tai theo công bố VNDMS')).toBeRequired();
    expect(screen.getByLabelText('Lý do và căn cứ vùng dự án chịu ảnh hưởng')).toBeRequired();
    fireEvent.click(screen.getByLabelText('Đề nghị ngoại lệ nếu hệ thống xác nhận lỗi nguồn'));
    expect(screen.queryByLabelText('Thời điểm bắt đầu thiên tai theo công bố VNDMS')).not.toBeInTheDocument();
  });
});
