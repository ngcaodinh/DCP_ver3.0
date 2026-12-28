import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ api: vi.fn(), sign: vi.fn(), replace: vi.fn(), search: '' }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: mocks.replace }), useSearchParams: () => new URLSearchParams(mocks.search) }));
vi.mock('@/app/emergency-disbursement/treasuryCorrectionApi', () => ({ treasuryCorrectionApi: mocks.api, signTreasuryCorrection: mocks.sign }));
import { TreasuryCorrectionPanel } from '@/app/emergency-disbursement/TreasuryCorrectionPanel';
const record = { correctionId: 'correction-1', fundingId: 'funding-1', amountVnd: '100000', beforeAmountVnd: '100001', reason: 'Sửa theo chứng từ gốc đã xác minh.',
  status: 'PENDING', paused: false, createdAt: '2026-09-27', committeeEpoch: '7', chainId: 80002, evidenceHash: 'proof-hash', committeeSigners: ['a', 'b', 'c', 'd', 'e'], regulatorySigned: true };

/** Mở details thật, cache riêng để kiểm quyền và trạng thái qua UI. */
function show(role = 'admin', open = true) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const view = render(<QueryClientProvider client={client}><TreasuryCorrectionPanel userId="actor" role={role} /></QueryClientProvider>);
  if (open) { const details = view.container.querySelector('details')!; details.open = true; fireEvent(details, new Event('toggle')); }
  return view;
}

describe('C1 giao diện sửa đối soát', () => {
  beforeEach(() => { vi.resetAllMocks(); mocks.search = 'correctionId=correction-1'; mocks.api.mockImplementation(async path => path.startsWith('?') ? { items: [record] } : record); });
  it('chỉ tải dữ liệu khi mở mục đối soát', async () => {
    const view = show('admin', false); expect(mocks.api).not.toHaveBeenCalled();
    const details = view.container.querySelector('details')!; details.open = true; fireEvent(details, new Event('toggle'));
    expect(await screen.findByRole('region', { name: 'Bản sửa đối soát' })).toBeInTheDocument();
    expect(screen.getByText('100.001 VNĐ')).toBeInTheDocument();
  });
  it('admin chỉ áp dụng khi đủ năm ghế và Regulatory, không có nút tự ký', async () => {
    mocks.api.mockImplementation(async path => path.startsWith('?') ? { items: [record] } : { ...record, regulatorySigned: false });
    show(); expect(await screen.findByText('Ủy ban 5/5 · Regulatory 0/1')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Áp dụng bản sửa' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Ký xác nhận bản sửa' })).not.toBeInTheDocument();
  });
  it('Member ký rồi nộp đúng challenge, không được lập hoặc áp dụng', async () => {
    mocks.sign.mockResolvedValue('0xsigned');
    mocks.api.mockImplementation(async path => path.startsWith('?') ? { items: [record] } : path.endsWith('/signing-payload') ? { signingRequestId: 'challenge-1' } : record);
    show('executive_member');
    const button = await screen.findByRole('button', { name: 'Ký xác nhận bản sửa' });
    await waitFor(() => expect(button).toBeEnabled()); fireEvent.click(button);
    await waitFor(() => expect(mocks.api).toHaveBeenCalledWith('/correction-1/signatures', { signingRequestId: 'challenge-1', signature: '0xsigned' }));
    expect(screen.queryByLabelText('Mã khoản nạp DAO')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Áp dụng bản sửa' })).not.toBeInTheDocument();
  });
  it.each(['APPLIED', 'SUPERSEDED'])('hồ sơ %s không còn hành động ký hoặc áp dụng', async status => {
    mocks.api.mockImplementation(async path => path.startsWith('?') ? { items: [record] } : { ...record, status });
    show(); await screen.findByRole('region', { name: 'Bản sửa đối soát' });
    expect(screen.queryByRole('button', { name: 'Áp dụng bản sửa' })).not.toBeInTheDocument();
  });
  it('lỗi làm mới khóa thao tác; thu hồi quyền ẩn cả dữ liệu cache', async () => {
    show(); await screen.findByRole('region', { name: 'Bản sửa đối soát' });
    mocks.api.mockRejectedValue(new Error('Không đọc được dữ liệu.'));
    fireEvent.click(screen.getByRole('button', { name: 'Làm mới đối soát' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Không đọc được dữ liệu.');
    expect(screen.getByRole('button', { name: 'Áp dụng bản sửa' })).toBeDisabled();
    mocks.api.mockRejectedValue(Object.assign(new Error('Quyền đã bị thu hồi.'), { statusCode: 403 }));
    fireEvent.click(screen.getByRole('button', { name: 'Làm mới đối soát' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Bản sửa đối soát' })).not.toBeInTheDocument());
    expect(screen.queryByLabelText('Mã khoản nạp DAO')).not.toBeInTheDocument();
  });
});
