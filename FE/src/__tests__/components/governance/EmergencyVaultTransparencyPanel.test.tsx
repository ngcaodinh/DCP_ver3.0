import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EmergencyVaultTransparencyPanel } from '@/app/components/transparency/EmergencyVaultTransparencyPanel';

const mocks = vi.hoisted(() => ({ fetchApi: vi.fn() }));
vi.mock('@/app/utils/apiClient', () => ({ fetchApi: mocks.fetchApi, buildSameOriginApiUrl: (path: string) => path,
  getApiErrorMessage: () => 'Không thể tải dữ liệu kho.' }));
const hash = `0x${'a'.repeat(64)}`;
const member = '0x1111111111111111111111111111111111111111';
const snapshot = { configured: true, chainId: '80002', snapshotBlock: 12000, vaultAddress: member, vaultBalance: '9007199254740993', availableLiquidity: '0', eventsTruncated: true,
  events: [{ eventType: 'MEMBER_DRAWN', blockNumber: 101, transactionHash: hash, requestId: '7', projectId: null, amount: null, drawBlock: '100', drawnMember: member, transactionId: null }] };

/** Dùng cache riêng, không retry tự động để kiểm rõ các trạng thái HTTP công khai. */
function renderPanel(): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><EmergencyVaultTransparencyPanel /></QueryClientProvider>);
}

describe('Kho CERF công khai', () => {
  beforeEach(() => { vi.resetAllMocks(); mocks.fetchApi.mockResolvedValue({ data: snapshot }); });

  it('giữ chính xác số lớn, hiện drawBlock và mở được ví đầy đủ để đối chiếu', async () => {
    renderPanel();
    expect(await screen.findByText('9.007.199.254.740.993 DCT')).toBeInTheDocument();
    expect(screen.getByText('0 DCT')).toBeInTheDocument();
    expect(screen.getByText(/không phải số dư tài khoản ngân hàng/)).toBeInTheDocument();
    expect(screen.getByText('100')).toBeInTheDocument();
    expect(screen.getByText('Dữ liệu tại block #12.000')).not.toBeVisible();
    fireEvent.click(screen.getByText('Thông tin mạng · Chain ID 80002'));
    expect(screen.getByText('Dữ liệu tại block #12.000')).toBeVisible();
    const region = screen.getByRole('region', { name: 'Lịch sử kho ứng khẩn cấp' });
    fireEvent.click(within(region).getByText('Xem đối chiếu'));
    expect(within(region).getByText(member)).toBeVisible();
    expect(within(region).getByText(hash)).toBeVisible();
    expect(within(region).getByRole('link')).toHaveAttribute('href', `https://amoy.polygonscan.com/tx/${hash}`);
    expect(screen.getByText(/Sự kiện cũ hơn chưa được tải/)).toBeInTheDocument();
    expect(mocks.fetchApi).toHaveBeenCalledWith('/api/transparency/emergency-vault', { signal: expect.any(AbortSignal) });
  });

  it.each(['137', '31337'])('explorer phải khớp chain %s, mạng chưa hỗ trợ chỉ hiển thị mã', async chainId => {
    mocks.fetchApi.mockResolvedValue({ data: { ...snapshot, chainId } });
    renderPanel();
    await screen.findByText('Bốc Ủy viên cho hồ sơ #7');
    if (chainId === '137') expect(screen.getByRole('link')).toHaveAttribute('href', `https://polygonscan.com/tx/${hash}`);
    else expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('lỗi tải đầu cho thử lại; lúc đang tải khóa nút và có skeleton', async () => {
    let rejectLoad!: (error: Error) => void;
    mocks.fetchApi.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectLoad = reject; }));
    renderPanel();
    expect(screen.getByRole('status', { name: 'Đang tải kho ứng khẩn cấp' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Đang tải…' })).toBeDisabled();
    rejectLoad(new Error('offline'));
    await screen.findByRole('alert');
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    await screen.findByText('9.007.199.254.740.993 DCT');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('lỗi làm mới giữ bản đọc cũ và báo rõ chưa cập nhật', async () => {
    renderPanel();
    await screen.findByText('9.007.199.254.740.993 DCT');
    mocks.fetchApi.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(screen.getByRole('button', { name: 'Làm mới' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Đang hiển thị dữ liệu lần tải trước');
    expect(screen.getByText('9.007.199.254.740.993 DCT')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Thông tin mạng · Chain ID 80002'));
    expect(screen.getByText('Dữ liệu tại block #12.000')).toBeVisible();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Thử lại' })).toBeEnabled());
  });

  it.each([null, undefined])('không đoán mốc block nếu API chưa trả snapshotBlock=%s', async snapshotBlock => {
    mocks.fetchApi.mockResolvedValue({ data: { ...snapshot, snapshotBlock } });
    renderPanel();
    await screen.findByText('9.007.199.254.740.993 DCT');
    fireEvent.click(screen.getByText('Thông tin mạng · Chain ID 80002'));
    expect(screen.queryByText(/Dữ liệu tại block/)).not.toBeInTheDocument();
  });

  it.each([false, true])('phân biệt chưa cấu hình với lịch sử rỗng: configured=%s', async configured => {
    mocks.fetchApi.mockResolvedValue({ data: { ...snapshot, configured, events: [], eventsTruncated: false } });
    renderPanel();
    if (configured) expect(await screen.findByText('Chưa có sự kiện.')).toBeInTheDocument();
    else {
      expect(await screen.findByText('Dữ liệu kho ứng khẩn cấp chưa khả dụng.')).toBeInTheDocument();
      expect(screen.queryByRole('table')).not.toBeInTheDocument();
      expect(screen.queryByText('9.007.199.254.740.993 DCT')).not.toBeInTheDocument();
    }
  });

  it('mã giao dịch sai không thành link; mã chi trên chuỗi không gắn nhãn giao dịch ngân hàng', async () => {
    mocks.fetchApi.mockResolvedValue({ data: { ...snapshot, events: [{ ...snapshot.events[0], eventType: 'FINALIZED', transactionHash: 'javascript:alert(1)', transactionId: '999' }] } });
    renderPanel();
    await screen.findByText('Đã chốt khoản ứng #7');
    fireEvent.click(screen.getByText('Xem đối chiếu'));
    expect(screen.getByText('Mã chi trên chuỗi')).toBeVisible();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });
});
