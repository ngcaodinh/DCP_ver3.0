import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ fetchApi: vi.fn() }));

vi.mock('next/navigation', () => ({ useParams: () => ({ feedbackId: 'FB-otp-1' }) }));
vi.mock('@/app/utils/apiClient', () => ({
  buildSameOriginApiUrl: (path: string) => path,
  fetchApi: mocks.fetchApi,
  getApiErrorMessage: (_error: unknown, fallback: string) => fallback
}));

import FeedbackBatchVerificationPage from '@/app/feedback/verify/[feedbackId]/page';

describe('FeedbackBatchVerificationPage', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('hiển thị form OTP pending và không gửi mã sai định dạng', async () => {
    mocks.fetchApi.mockResolvedValue({ data: { feedbackId: 'FB-otp-1', status: 'pendingVerification', expiresAt: null } });
    render(<FeedbackBatchVerificationPage />);

    await screen.findByRole('button', { name: 'Xác nhận phản hồi' });
    fireEvent.change(screen.getByLabelText('Mã OTP'), { target: { value: '123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận phản hồi' }));

    expect(await screen.findByRole('status')).toHaveTextContent('Vui lòng nhập đúng mã OTP gồm 6 chữ số.');
    expect(mocks.fetchApi).toHaveBeenCalledTimes(1);
  });

  it('gửi OTP đúng và hiển thị trạng thái verified sau response backend', async () => {
    mocks.fetchApi
      .mockResolvedValueOnce({ data: { feedbackId: 'FB-otp-1', status: 'pendingVerification', expiresAt: null } })
      .mockResolvedValueOnce({ data: { feedbackId: 'FB-otp-1', status: 'verified' } });
    render(<FeedbackBatchVerificationPage />);

    await screen.findByRole('button', { name: 'Xác nhận phản hồi' });
    fireEvent.change(screen.getByLabelText('Mã OTP'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận phản hồi' }));

    await waitFor(() => expect(mocks.fetchApi).toHaveBeenLastCalledWith('/api/feedback/verification/FB-otp-1', { method: 'POST', body: JSON.stringify({ code: '123456' }) }));
    expect(await screen.findByText('Phản hồi đã xác thực')).toBeInTheDocument();
  });
});
