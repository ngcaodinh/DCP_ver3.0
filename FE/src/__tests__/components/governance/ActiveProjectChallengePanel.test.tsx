import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ api: vi.fn(), replace: vi.fn(), search: new URLSearchParams() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: mocks.replace }), usePathname: () => '/auditor', useSearchParams: () => mocks.search }));
vi.mock('@/app/utils/authSession', () => ({ readAuthSession: () => ({ userId: 'auditor-1', accessToken: 'test-session' }) }));
vi.mock('@/app/utils/apiClient', () => ({ buildSameOriginApiUrl: (path: string) => path, fetchApi: mocks.api }));
vi.mock('@/app/utils/offlineEvidenceStore', () => ({ removeDraft: vi.fn() }));
vi.mock('@/app/components/common/evidenceCamera/FieldSessionEvidenceCameraCapture', () => ({ FieldSessionEvidenceCameraCapture: () => <p>Camera minh chứng</p> }));
import ActiveProjectChallengePanel from '@/app/components/governance/ActiveProjectChallengePanel';

/** Dựng portal với cache độc lập; không tự retry request trong test. */
function renderPanel(projects = [{ projectId: '123', name: 'Trường học vùng cao' }]): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(<QueryClientProvider client={client}><ActiveProjectChallengePanel projects={projects} /></QueryClientProvider>);
}

/** Mở và điền hồ sơ giống thao tác người dùng, không truy cập state nội bộ. */
function fillComplaint(): void {
  fireEvent.click(screen.getByRole('button', { name: 'Tạo khiếu nại' }));
  fireEvent.change(screen.getByRole('combobox', { name: 'Dự án' }), { target: { value: '123' } });
  fireEvent.change(screen.getByRole('textbox', { name: 'Lý do khiếu nại' }), { target: { value: 'Chứng từ công trình không khớp hiện trạng sau khi kiểm tra tại địa điểm dự án.' } });
}

describe('ACTIVE complaint user workflow', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.search = new URLSearchParams();
    mocks.api.mockImplementation(async (_path: string, options: RequestInit) => ({ data: options.method === 'POST' ? { freezeDecisionId: 'decision-1' } : { items: [] } }));
  });

  it('chỉ mở form khi cần, gửi một lần rồi thu gọn và không báo đã đóng băng', async () => {
    renderPanel();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    fillComplaint();
    fireEvent.click(screen.getByRole('button', { name: 'Gửi khiếu nại' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Đã gửi khiếu nại');
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.queryByText('Đã đóng băng')).not.toBeInTheDocument();
    const posts = mocks.api.mock.calls.filter(([, options]) => options.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0][0]).toBe('/api/project-governance/challenges');
    expect(JSON.parse(posts[0][1].body)).toMatchObject({ projectId: '123', photos: [] });
  });

  it('lỗi gửi giữ nội dung để đối chiếu lịch sử và không tự retry', async () => {
    const implementation = mocks.api.getMockImplementation()!;
    mocks.api.mockImplementation(async (path: string, options: RequestInit) => {
      if (options.method === 'POST') throw new Error('Khiếu nại đã được ghi nhận.');
      return implementation(path, options);
    });
    renderPanel(); fillComplaint();
    fireEvent.click(screen.getByRole('button', { name: 'Gửi khiếu nại' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Kiểm tra lịch sử trước khi gửi lại');
    expect(screen.getByRole('textbox')).toHaveValue('Chứng từ công trình không khớp hiện trạng sau khi kiểm tra tại địa điểm dự án.');
    expect(mocks.api.mock.calls.filter(([, options]) => options.method === 'POST')).toHaveLength(1);
  });

  it('tách trạng thái chờ ký, chờ xác nhận và đã đóng băng; mã kỹ thuật được thu gọn', async () => {
    mocks.api.mockResolvedValue({ data: { items: ['AWAITING_SIGNATURES', 'AWAITING_CONFIRMATIONS', 'FROZEN', 'RESOLVED'].map((status, index) => ({ challengeId: String(index), projectId: '123', status, freezeDecisionId: `decision-${index}`, freezeTransactionHash: null })) } });
    renderPanel();
    await screen.findByText('Chờ Ủy ban ký');
    expect(screen.getByText('Chờ xác nhận giao dịch')).toBeVisible();
    expect(screen.getByText('Đã đóng băng')).toBeVisible();
    expect(screen.getByText('Đã giải quyết')).toBeVisible();
    expect(screen.getByText('decision-0')).not.toBeVisible();
    expect(screen.queryByRole('navigation')).not.toBeInTheDocument();
  });

  it('không đưa form rỗng khi không có dự án, vẫn cho đọc lịch sử và phân trang URL', async () => {
    mocks.search = new URLSearchParams('activeChallengePage=2&tab=field');
    renderPanel([]);
    await screen.findByText('Chưa có khiếu nại ở trang này.');
    expect(screen.queryByRole('button', { name: 'Tạo khiếu nại' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Trang trước' }));
    await waitFor(() => expect(mocks.replace).toHaveBeenCalledWith('/auditor?activeChallengePage=1&tab=field', { scroll: false }));
  });
});
