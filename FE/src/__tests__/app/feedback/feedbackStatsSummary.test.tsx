import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import FeedbackStatsSummary from '@/app/components/feedback/FeedbackStatsSummary';

describe('FeedbackStatsSummary', () => {
  it('hiển thị hai nguồn thống kê riêng khi cả hai nhóm hợp lệ', () => {
    render(<FeedbackStatsSummary stats={{
      beneficiarySubmitted: { avgRating: 4.6, totalCount: 87 },
      organizationReported: { avgRating: 4.2, totalCount: 12 }
    }} />);

    expect(screen.getByText('Người thụ hưởng tự gửi: 4.6★ · 87 phản hồi')).toBeInTheDocument();
    expect(screen.getByText('Tổ chức báo cáo (đã xác thực): 4.2★ · 12 phản hồi')).toBeInTheDocument();
  });

  it('ẩn hoàn toàn khi cả hai nguồn không có số liệu hợp lệ', () => {
    render(<FeedbackStatsSummary stats={{
      beneficiarySubmitted: { avgRating: Number.NaN, totalCount: 3 },
      organizationReported: { avgRating: null, totalCount: 0 }
    }} />);

    expect(screen.queryByLabelText('Thống kê phản hồi theo nguồn')).not.toBeInTheDocument();
  });

  it('chỉ hiển thị nguồn có số liệu hợp lệ', () => {
    render(<FeedbackStatsSummary stats={{
      beneficiarySubmitted: { avgRating: null, totalCount: 0 },
      organizationReported: { avgRating: 5, totalCount: 1 }
    }} />);

    expect(screen.queryByText(/Người thụ hưởng tự gửi/)).not.toBeInTheDocument();
    expect(screen.getByText('Tổ chức báo cáo (đã xác thực): 5★ · 1 phản hồi')).toBeInTheDocument();
  });
});
