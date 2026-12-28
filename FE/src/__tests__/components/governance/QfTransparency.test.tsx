import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ api: vi.fn(), push: vi.fn(), search: '' }));
vi.mock('next/navigation', () => ({ usePathname: () => '/transparency', useRouter: () => ({ push: mocks.push }), useSearchParams: () => new URLSearchParams(mocks.search) }));
vi.mock('@/app/utils/apiClient', () => ({ buildSameOriginApiUrl: (path: string) => path, fetchApi: mocks.api }));
import { QfMatchingPanel } from '@/app/components/transparency/QfMatchingPanel';
import { DisbursementQueuePanel } from '@/app/components/transparency/DisbursementQueuePanel';

const round = { roundId: 'round-1', name: 'Vòng tháng 9', status: 'SETTLED', matchingPoolAmount: 1000 };

/** Mỗi lần dựng dùng cache riêng và tắt retry để lỗi API không bị che bởi lần gọi sau. */
function renderPanel(queue = false): ReturnType<typeof render> & { client: QueryClient } {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return { ...render(<QueryClientProvider client={client}>{queue ? <DisbursementQueuePanel /> : <QfMatchingPanel />}</QueryClientProvider>), client };
}

describe('QF public transparency', () => {
  beforeEach(() => {
    vi.resetAllMocks(); mocks.search = '';
    mocks.api.mockImplementation(async (path: string) => ({ data: path.includes('/snapshots')
      ? { snapshots: [{ projectId: '123', totalDonation: 500, qfTotalScore: 49, qfMatching: 100, capExcludedAmount: 75 }], hasMore: false }
      : { items: [round], hasMore: false } }));
  });

  it('khôi phục vòng từ URL, hiện điểm QF, khoản được chia và phần bị trần cắt', async () => {
    mocks.search = 'qfRoundId=round-1';
    renderPanel();
    const table = await screen.findByRole('table');
    expect(within(table).getByRole('columnheader', { name: 'Bị cắt do trần' })).toBeInTheDocument();
    expect(within(within(table).getAllByRole('row')[1]).getAllByRole('cell').map(cell => cell.textContent)).toEqual(['123', '500', '49', '100', '75']);
    expect(screen.getByRole('combobox')).toHaveValue('round-1');
    expect(await screen.findByRole('option', { name: /Vòng tháng 9 · Đã phân bổ/ })).toBeInTheDocument();
    expect(screen.queryByRole('navigation')).not.toBeInTheDocument();
  });

  it('đổi trang vòng xóa lựa chọn và trang phân bổ cũ, giữ bộ lọc khác và không cuộn trang', async () => {
    mocks.search = 'query=donation&qfRoundId=round-1&qfPage=3';
    mocks.api.mockImplementation(async (path: string) => ({ data: path.includes('/snapshots') ? { snapshots: [], hasMore: false } : { items: [round], hasMore: true } }));
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Vòng sau' }));
    expect(mocks.push).toHaveBeenCalledWith('/transparency?query=donation&qfRoundPage=2', { scroll: false });
  });

  it('đổi vòng đặt lại trang phân bổ và không tải snapshot khi chưa chọn vòng', async () => {
    mocks.search = 'qfPage=9';
    renderPanel();
    const select = await screen.findByRole('combobox');
    expect(mocks.api).toHaveBeenCalledTimes(1);
    fireEvent.change(select, { target: { value: 'round-1' } });
    expect(mocks.push).toHaveBeenCalledWith('/transparency?qfRoundId=round-1', { scroll: false });
  });

  it('vòng từ liên kết vẫn có nhãn chọn nếu không nằm trong trang danh sách hiện tại', async () => {
    mocks.search = 'qfRoundId=archived-round&qfRoundPage=10001&qfPage=-1';
    renderPanel();
    expect(await screen.findByRole('option', { name: 'Vòng đã chọn: archived-round' })).toBeInTheDocument();
    await waitFor(() => expect(mocks.api).toHaveBeenCalledWith('/api/rankings/qf-rounds/archived-round/snapshots?page=1'));
    expect(mocks.api).toHaveBeenCalledWith('/api/rankings/qf-rounds?page=1');
    expect(screen.getByRole('combobox')).toHaveValue('archived-round');
  });

  it('danh sách rỗng không hiện bộ chọn và phân trang thừa; lỗi có đường thử lại', async () => {
    mocks.api.mockRejectedValueOnce(new Error('network')).mockResolvedValue({ data: { items: [], hasMore: false } });
    renderPanel();
    expect(await screen.findByRole('alert')).toHaveTextContent('Không tải được vòng QF');
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    expect(await screen.findByText('Chưa có vòng đối ứng trên trang này.')).toBeInTheDocument();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(screen.queryByRole('navigation')).not.toBeInTheDocument();
  });

  it('hiện cả ba thành phần điểm và chỉ tải hồ sơ bị vượt khi mở chi tiết', async () => {
    mocks.api.mockImplementation(async (path: string) => ({ data: path.includes('/bypasses') ? { items: [{ requestId: 'TOP', priorityRank: 0.9 }], hasMore: false } : {
      queue: [{ requestId: 'DS-1', projectId: '123', amount: 1000, priorityRank: 0.755, priorityQfNormalized: 0.8, priorityMilestoneReadiness: 0.9, priorityAging: 0.4 }],
      exceptions: [{ exceptionId: 'exception-1', requestId: 'DS-2', actorUserId: 'member', actorRole: 'executive_member', reason: 'Căn cứ ngoại lệ công khai', createdAt: '2026-09-25T00:00:00Z', bypassedCount: 1 }], hasMore: false, hasMoreExceptions: false
    } }));
    renderPanel(true);
    const table = await screen.findByRole('table');
    expect(within(table).getByRole('cell', { name: '0.800' })).toBeInTheDocument();
    expect(within(table).getByRole('cell', { name: '0.900' })).toBeInTheDocument();
    expect(within(table).getByRole('cell', { name: '0.400' })).toBeInTheDocument();
    expect(mocks.api.mock.calls.some(([path]) => path.includes('/bypasses'))).toBe(false);
    fireEvent.click(screen.getByText('Xem hồ sơ bị vượt'));
    expect(await screen.findByText('TOP · điểm 0.900')).toBeInTheDocument();
    expect(screen.queryByRole('navigation')).not.toBeInTheDocument();
  });

  it('điểm thiếu khác điểm bằng 0 và một trang không hiện phân trang thừa', async () => {
    mocks.api.mockResolvedValue({ data: { queue: [{ requestId: 'DS-1', projectId: '123', amount: 1000, priorityAging: 0 }], exceptions: [], hasMore: false, hasMoreExceptions: false } });
    renderPanel(true);
    const table = await screen.findByRole('table');
    expect(within(table).getAllByRole('cell', { name: '—' })).toHaveLength(3);
    expect(within(table).getByRole('cell', { name: '0.000' })).toBeInTheDocument();
    expect(screen.queryByRole('navigation')).not.toBeInTheDocument();
  });

  it('khôi phục trang hàng đợi/ngoại lệ từ URL và giữ lựa chọn QF khi chuyển trang', async () => {
    mocks.search = 'qfRoundId=round-1&queuePage=2&queueExceptionPage=3';
    mocks.api.mockResolvedValue({ data: { queue: [], exceptions: [], hasMore: true, hasMoreExceptions: true } });
    renderPanel(true);
    await screen.findByText('Không có hồ sơ trên trang này.');
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(mocks.api).toHaveBeenCalledWith('/api/transparency/disbursement-queue?page=2&exceptionPage=3', { signal: expect.any(AbortSignal) });
    fireEvent.click(screen.getByRole('button', { name: 'Trang sau' }));
    expect(mocks.push).toHaveBeenLastCalledWith('/transparency?qfRoundId=round-1&queuePage=3&queueExceptionPage=3', { scroll: false });
    fireEvent.click(screen.getByRole('button', { name: 'Ngoại lệ trước' }));
    expect(mocks.push).toHaveBeenLastCalledWith('/transparency?qfRoundId=round-1&queuePage=2&queueExceptionPage=2', { scroll: false });
  });

  it('URL trang sai quay về trang đầu; danh sách rỗng không có điều khiển thừa', async () => {
    mocks.search = 'queuePage=10001&queueExceptionPage=-2';
    mocks.api.mockResolvedValue({ data: { queue: [], exceptions: [], hasMore: false, hasMoreExceptions: false } });
    renderPanel(true);
    await screen.findByText('Không có hồ sơ đang chờ.');
    expect(mocks.api).toHaveBeenCalledWith('/api/transparency/disbursement-queue?page=1&exceptionPage=1', { signal: expect.any(AbortSignal) });
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.queryByRole('navigation')).not.toBeInTheDocument();
  });

  it('lỗi tải nền giữ điểm cũ nhưng báo rõ chưa cập nhật và thử lại được', async () => {
    const data = { queue: [{ requestId: 'DS-1', projectId: '123', amount: 1000, priorityRank: 0.75 }], exceptions: [], hasMore: false, hasMoreExceptions: false };
    mocks.api.mockResolvedValue({ data });
    const { client } = renderPanel(true);
    await screen.findByRole('cell', { name: '0.750' });
    mocks.api.mockRejectedValueOnce(new Error('network'));
    await client.invalidateQueries({ queryKey: ['public-disbursement-queue'] });
    expect(await screen.findByRole('alert')).toHaveTextContent('Đang hiển thị dữ liệu lần tải trước');
    expect(screen.getByRole('cell', { name: '0.750' })).toBeInTheDocument();
    mocks.api.mockResolvedValue({ data: { ...data, queue: [{ ...data.queue[0], priorityRank: 0.8 }] } });
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    await screen.findByRole('cell', { name: '0.800' });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('lỗi trang sau vẫn quay về được, khóa nút khi đang tải và không cho vượt giới hạn trang', async () => {
    mocks.search = 'queuePage=10000&queueExceptionPage=10000';
    let reject!: (error: Error) => void;
    mocks.api.mockImplementationOnce(() => new Promise((_resolve, rejectPromise) => { reject = rejectPromise; }));
    renderPanel(true);
    expect(screen.getByRole('button', { name: 'Trang trước' })).toBeDisabled();
    reject(new Error('network'));
    await screen.findByRole('alert');
    expect(screen.getByRole('button', { name: 'Trang trước' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Trang trước' }));
    expect(mocks.push).toHaveBeenCalledWith('/transparency?queuePage=9999&queueExceptionPage=10000', { scroll: false });
    mocks.api.mockResolvedValue({ data: { queue: [], exceptions: [], hasMore: true, hasMoreExceptions: true } });
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    await screen.findByText('Không có hồ sơ trên trang này.');
    expect(screen.getByRole('button', { name: 'Trang sau' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Ngoại lệ sau' })).toBeDisabled();
  });

  it('trang hồ sơ bị vượt chỉ tải khi mở, giữ URL và có đường về trang trước khi lỗi', async () => {
    mocks.search = 'qfRoundId=round-1&queueBypassPage_exception-1=2';
    mocks.api.mockImplementation(async (path: string) => {
      if (path.includes('/bypasses')) throw new Error('network');
      return { data: { queue: [], exceptions: [{ exceptionId: 'exception-1', requestId: 'DS-2', actorUserId: 'member', actorRole: 'executive_member', reason: 'Căn cứ ngoại lệ', createdAt: '2026-09-25T00:00:00Z', bypassedCount: 26 }], hasMore: false, hasMoreExceptions: false } };
    });
    renderPanel(true);
    await screen.findByText('Xem hồ sơ bị vượt');
    expect(mocks.api).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/executive_member/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('Xem hồ sơ bị vượt'));
    await screen.findByRole('alert');
    expect(mocks.api).toHaveBeenCalledWith('/api/transparency/disbursement-queue/exceptions/exception-1/bypasses?page=2', { signal: expect.any(AbortSignal) });
    fireEvent.click(screen.getByRole('button', { name: 'Trước' }));
    expect(mocks.push).toHaveBeenCalledWith('/transparency?qfRoundId=round-1', { scroll: false });
    mocks.api.mockResolvedValue({ data: { items: [], hasMore: false } });
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    expect(await screen.findByText('Không có hồ sơ bị vượt trên trang này.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sau' })).toBeDisabled();
  });
});
