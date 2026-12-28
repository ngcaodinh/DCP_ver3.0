import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TreasuryReconciliationPanel } from '@/app/components/transparency/TreasuryReconciliationPanel';
const mocks = vi.hoisted(() => ({ fetchApi: vi.fn() }));
vi.mock('@/app/utils/apiClient', () => ({ fetchApi: mocks.fetchApi, buildSameOriginApiUrl: (path: string) => path }));
const snapshot = { available: true, status: 'INCOMPLETE', updatedAt: '2026-09-28T00:00:00Z', bankBalanceVnd: '9007199254740993', daoCapitalVnd: null, dctSupplyVnd: '0',
  unmintedDepositsVnd: null, unfinalizedPayoutsVnd: null, differenceVnd: null, issues: ['ACTUAL_FEES_UNVERIFIED', 'BANK_STATEMENT_COVERAGE_UNVERIFIED'] };
/** Cache riêng để kiểm trạng thái tải/lỗi/làm mới qua request thật của component. */
function panel() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><TreasuryReconciliationPanel /></QueryClientProvider>);
}
describe('Đối soát công khai ngắn gọn và không trình bày thiếu như khớp', () => {
  beforeEach(() => { vi.resetAllMocks(); mocks.fetchApi.mockResolvedValue({ data: snapshot }); });
  it('giữ số lớn chính xác, phân biệt thiếu và 0, phần giải thích mặc định thu gọn', async () => {
    panel(); expect(await screen.findByText('9.007.199.254.740.993 ₫')).toBeVisible(); expect(screen.getByText('0 ₫')).toBeVisible();
    expect(screen.getByText('Chưa đủ căn cứ đối soát')).toBeVisible(); expect(screen.queryByText('Đã đối soát')).not.toBeInTheDocument();
    expect(screen.queryByText(/Chênh lệch:/)).not.toBeInTheDocument(); expect(screen.getAllByText('—').length).toBeGreaterThan(0);
    expect(screen.getByText('Chưa đủ sao kê và chứng từ phí thực thu.')).not.toBeVisible(); fireEvent.click(screen.getByText('Chi tiết đối chiếu'));
    expect(screen.getByText('Chưa đủ sao kê và chứng từ phí thực thu.')).toBeVisible();
    expect(screen.queryByText('ACTUAL_FEES_UNVERIFIED')).not.toBeInTheDocument();
    expect(mocks.fetchApi).toHaveBeenCalledWith('/api/transparency/treasury-reconciliation', { signal: expect.any(AbortSignal) });
  });
  it('chưa có snapshot hiển thị rõ, không dựng các thẻ tiền bằng 0', async () => {
    mocks.fetchApi.mockResolvedValue({ data: { available: false, status: 'INCOMPLETE' } }); panel();
    expect(await screen.findByText('Chưa có dữ liệu đối soát.')).toBeVisible(); expect(screen.queryByText('0 ₫')).not.toBeInTheDocument();
  });
  it('tải lần đầu có phản hồi và khóa nút, lỗi cho thử lại', async () => {
    let reject!: (error: Error) => void; mocks.fetchApi.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
    panel(); expect(screen.getByText('Đang tải kết quả đối soát…')).toBeVisible(); expect(screen.getByRole('button', { name: 'Đang tải…' })).toBeDisabled();
    reject(new Error('offline')); expect(await screen.findByText('Chưa tải được dữ liệu đối soát. Vui lòng thử lại.')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' })); expect(await screen.findByText('9.007.199.254.740.993 ₫')).toBeVisible();
  });
  it('refresh lỗi giữ số đã tải, gỡ nhãn khớp và không giữ chênh lệch cũ', async () => {
    mocks.fetchApi.mockResolvedValue({ data: { ...snapshot, status: 'MATCHED', differenceVnd: '0' } }); panel(); await screen.findByText('Đã đối soát');
    mocks.fetchApi.mockRejectedValueOnce(new Error('offline')); fireEvent.click(screen.getByRole('button', { name: 'Làm mới' }));
    expect(await screen.findByText('Cần cập nhật dữ liệu')).toBeVisible(); expect(screen.queryByText('Đã đối soát')).not.toBeInTheDocument();
    expect(screen.queryByText(/Chênh lệch:/)).not.toBeInTheDocument(); expect(screen.getByText('9.007.199.254.740.993 ₫')).toBeVisible();
  });
  it.each([['MISMATCH', 'Có chênh lệch'], ['DAO_UNDERFUNDED', 'Thiếu bảo chứng DAO'], ['STALE', 'Cần cập nhật dữ liệu']])('trạng thái %s có nhãn riêng', async (status, label) => {
    mocks.fetchApi.mockResolvedValue({ data: { ...snapshot, status } }); panel(); expect(await screen.findByText(label)).toBeVisible();
  });
  it('quét chưa xong hiển thị lý do dễ hiểu trong chi tiết, không lộ mã kỹ thuật', async () => {
    mocks.fetchApi.mockResolvedValue({ data: { ...snapshot, issues: ['SOURCE_READ_DEADLINE', 'MINT_READ_DEADLINE', 'PAYOUT_READ_DEADLINE'] } });
    panel(); await screen.findByText('Chưa đủ căn cứ đối soát'); fireEvent.click(screen.getByText('Chi tiết đối chiếu'));
    expect(screen.getByText('Lần kiểm tra chưa hoàn tất trong thời gian cho phép.')).toBeVisible();
    expect(screen.queryByText('SOURCE_READ_DEADLINE')).not.toBeInTheDocument();
  });
});
