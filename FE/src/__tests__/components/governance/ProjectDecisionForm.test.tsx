import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock('@/app/project-controls/projectControlApi', async original => ({ ...await original<typeof import('@/app/project-controls/projectControlApi')>(), projectControlApi: mocks.api }));
import ProjectDecisionForm from '@/app/project-controls/ProjectDecisionForm';

const reason = 'Phán quyết sau khi đối chiếu đầy đủ chứng từ và biên bản hiện trường.';
const evidenceCid = 'bafy' + 'a'.repeat(30);
const reportId = '11111111-1111-4111-8111-111111111111';

/** Chuẩn bị hồ sơ có đủ nội dung, mỗi test dùng cache riêng để không giữ lỗi cũ. */
function renderForm(): void {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  render(<QueryClientProvider client={client}><ProjectDecisionForm projectId="123" onCreated={vi.fn()} /></QueryClientProvider>);
  fireEvent.change(screen.getByLabelText('Lý do và kết luận'), { target: { value: reason } });
  fireEvent.change(screen.getByLabelText('CID chứng từ (mỗi dòng một CID)'), { target: { value: evidenceCid } });
  fireEvent.change(screen.getByLabelText('Quyết định'), { target: { value: 'SLASH_AUDITOR' } });
  fireEvent.change(screen.getByLabelText('Mã biên bản auditor của dự án'), { target: { value: reportId } });
}

describe('Project decision proposal', () => {
  beforeEach(() => { vi.resetAllMocks(); mocks.api.mockResolvedValue({ decisionId: 'created' }); });

  it('gửi khoản phạt bằng số nguyên VNĐ cùng mã biên bản để server xác định auditor', async () => {
    renderForm();
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '150000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Tạo đề xuất chờ ký' }));
    await waitFor(() => expect(mocks.api).toHaveBeenCalledWith('', { projectId: '123', action: 'SLASH_AUDITOR', lockId: null, reason, evidenceCids: [evidenceCid], penaltyFieldReportId: reportId, penaltyAmountVnd: 150000 }));
  });

  it('bỏ trống số tiền sẽ dùng ledger hiện có, không gửi số không thay thế', async () => {
    renderForm();
    fireEvent.click(screen.getByRole('button', { name: 'Tạo đề xuất chờ ký' }));
    await waitFor(() => expect(mocks.api).toHaveBeenCalledTimes(1));
    expect(mocks.api.mock.calls[0][1]).not.toHaveProperty('penaltyAmountVnd');
    expect(mocks.api.mock.calls[0][1]).toHaveProperty('penaltyFieldReportId', reportId);
  });

  it('đổi sang hủy dự án loại bỏ dữ liệu phạt đã nhập khỏi đề xuất mới', async () => {
    renderForm();
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '150000' } });
    fireEvent.change(screen.getByLabelText('Quyết định'), { target: { value: 'CLOSE_PROJECT' } });
    fireEvent.click(screen.getByRole('button', { name: 'Tạo đề xuất chờ ký' }));
    await waitFor(() => expect(mocks.api).toHaveBeenCalledWith('', { projectId: '123', action: 'CLOSE_PROJECT', lockId: null, reason, evidenceCids: [evidenceCid] }));
  });
});
