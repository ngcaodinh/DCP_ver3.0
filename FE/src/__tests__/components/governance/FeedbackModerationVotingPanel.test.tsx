import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ fetchApi: vi.fn(), signVote: vi.fn() }));

vi.mock('@/app/utils/apiClient', () => ({
  buildSameOriginApiUrl: (path: string) => path,
  fetchApi: mocks.fetchApi,
  getApiErrorMessage: (_error: unknown, fallback: string) => fallback
}));
vi.mock('@/app/utils/authSession', () => ({ readAuthSession: () => ({ accessToken: 'governance-token' }) }));
vi.mock('@/app/utils/feedbackModerationSigner', () => ({ signFeedbackModerationVote: mocks.signVote }));

import { FeedbackModerationVotingPanel } from '@/app/components/governance/FeedbackModerationVotingPanel';

/** Tạo hồ sơ moderation tối thiểu với hai phiếu Member để kiểm tra yêu cầu Chair bất biến. */
function createPendingCase() {
  return {
    committeeCase: {
      decisionId: '01d743bd-3d53-4cf1-9ce7-8aa3b2819c65',
      feedbackId: 'FB-1',
      action: 'FLAG' as const,
      proposalReason: 'Nội dung cần được Ủy ban kiểm tra thêm.',
      deadlineAt: '2026-09-09T00:00:00.000Z',
      votes: [
        { voterRole: 'executive_member' as const, decision: 'APPROVE' as const },
        { voterRole: 'executive_member' as const, decision: 'APPROVE' as const }
      ]
    },
    feedback: {
      feedbackId: 'FB-1', projectId: 'project-1', rating: 2, comment: 'Cần kiểm tra chứng từ đã báo cáo.',
      riskScore: 88, isFlagged: false, source: 'batch' as const, deletedAt: null
    }
  };
}

describe('FeedbackModerationVotingPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('hiển thị evidence, nguồn và ngưỡng 3/5 theo từng phía của quyết định', async () => {
    mocks.fetchApi.mockResolvedValue({ data: [createPendingCase()] });

    render(<FeedbackModerationVotingPanel />);

    expect(await screen.findByText('Cần kiểm tra chứng từ đã báo cáo.')).toBeInTheDocument();
    expect(screen.getByText('Tổ chức báo cáo')).toBeInTheDocument();
    expect(screen.getByText('Đồng ý · Chủ tịch').parentElement).toHaveTextContent('0/1');
    expect(screen.getByText('Đồng ý · Ủy viên').parentElement).toHaveTextContent('2/2');
  });

  it('không gọi API ký khi lý do biểu quyết chưa đủ mười ký tự', async () => {
    mocks.fetchApi.mockResolvedValue({ data: [createPendingCase()] });

    render(<FeedbackModerationVotingPanel />);
    await screen.findByRole('button', { name: 'Đồng ý gắn cờ' });
    fireEvent.change(screen.getByLabelText('Lý do cho 01d743bd-3d53-4cf1-9ce7-8aa3b2819c65'), { target: { value: 'ngắn' } });
    fireEvent.click(screen.getByRole('button', { name: 'Đồng ý gắn cờ' }));

    expect(await screen.findByRole('status')).toHaveTextContent('Lý do biểu quyết phải có ít nhất 10 ký tự.');
    expect(mocks.fetchApi).toHaveBeenCalledTimes(1);
  });

  it('ký payload server-issued rồi gửi signature cùng lý do bất biến', async () => {
    const pendingCase = createPendingCase();
    mocks.fetchApi
      .mockResolvedValueOnce({ data: [pendingCase] })
      .mockResolvedValueOnce({ data: { signingRequestId: 'request-1' } })
      .mockResolvedValueOnce({ data: {} })
      .mockResolvedValueOnce({ data: [] });
    mocks.signVote.mockResolvedValue({ signingRequestId: 'request-1', signature: '0xsigned' });

    render(<FeedbackModerationVotingPanel />);
    await screen.findByRole('button', { name: 'Đồng ý gắn cờ' });
    fireEvent.change(screen.getByLabelText('Lý do cho 01d743bd-3d53-4cf1-9ce7-8aa3b2819c65'), { target: { value: 'Đã đối chiếu nội dung và bằng chứng.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Đồng ý gắn cờ' }));

    await waitFor(() => expect(mocks.signVote).toHaveBeenCalledWith({ signingRequestId: 'request-1' }));
    expect(mocks.fetchApi).toHaveBeenCalledWith(
      '/api/feedback/executive/01d743bd-3d53-4cf1-9ce7-8aa3b2819c65/vote',
      expect.objectContaining({ body: JSON.stringify({ decision: 'APPROVE', reason: 'Đã đối chiếu nội dung và bằng chứng.', eip712Signature: { signingRequestId: 'request-1', signature: '0xsigned' } }) })
    );
  });
});
