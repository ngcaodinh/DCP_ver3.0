import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import PublicFeedbackSection from '@/app/components/feedback/PublicFeedbackSection';

describe('PublicFeedbackSection', () => {
  const baseProps = {
    stats: {
      beneficiarySubmitted: { avgRating: 4.5, totalCount: 2 },
      organizationReported: { avgRating: 5, totalCount: 1 }
    },
    isLoading: false,
    onPageChange: vi.fn()
  };

  it('hiển thị feedback và badge nguồn tách bạch', () => {
    render(<PublicFeedbackSection
      {...baseProps}
      feedbacks={[
        { feedbackId: 'fb-public', projectId: 'project-1', rating: 5, comment: 'Tự gửi', submittedAt: '2026-09-02T00:00:00.000Z', source: 'public' },
        { feedbackId: 'fb-batch', projectId: 'project-1', rating: 4, comment: 'Đã OTP', submittedAt: '2026-09-01T00:00:00.000Z', source: 'batch' }
      ]}
      pagination={{ page: 1, totalPages: 1, hasNextPage: false, hasPreviousPage: false }}
    />);

    expect(screen.getByText('Người thụ hưởng tự gửi')).toBeInTheDocument();
    expect(screen.getByText('Tổ chức báo cáo')).toBeInTheDocument();
    expect(screen.getByText('Tổ chức báo cáo (đã xác thực): 5★ · 1 phản hồi')).toBeInTheDocument();
  });

  it('ẩn toàn bộ khối khi danh sách feedback rỗng', () => {
    render(<PublicFeedbackSection
      {...baseProps}
      feedbacks={[]}
      pagination={{ page: 1, totalPages: 0, hasNextPage: false, hasPreviousPage: false }}
    />);

    expect(screen.queryByRole('heading', { name: 'Phản hồi từ người thụ hưởng' })).not.toBeInTheDocument();
  });

  it('đổi trang bằng các điều khiển phân trang', () => {
    const onPageChange = vi.fn();
    render(<PublicFeedbackSection
      {...baseProps}
      onPageChange={onPageChange}
      feedbacks={[{ feedbackId: 'fb-1', projectId: 'project-1', rating: 5, comment: 'Tự gửi', submittedAt: '2026-09-02T00:00:00.000Z', source: 'public' }]}
      pagination={{ page: 2, totalPages: 3, hasNextPage: true, hasPreviousPage: true }}
    />);

    fireEvent.click(screen.getByRole('button', { name: 'Trang trước' }));
    fireEvent.click(screen.getByRole('button', { name: 'Trang sau' }));

    expect(onPageChange).toHaveBeenNthCalledWith(1, 1);
    expect(onPageChange).toHaveBeenNthCalledWith(2, 3);
  });
});
