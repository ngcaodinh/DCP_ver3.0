import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ api: vi.fn(), sign: vi.fn(), send: vi.fn() }));
vi.mock('@/app/project-controls/projectControlApi', async importOriginal => ({ ...await importOriginal<typeof import('@/app/project-controls/projectControlApi')>(), projectControlApi: mocks.api, sendProjectDecision: mocks.send }));
vi.mock('@/app/utils/committeeGovernanceSigner', () => ({ signCommitteeGovernanceVote: mocks.sign }));
import ProjectDecisionDetail from '@/app/project-controls/ProjectDecisionDetail';

const decision = { decisionId: 'decision-1', projectId: '123', action: 'CLEAR_EVIDENCE', lockId: '0', reason: 'Chứng từ hậu kiểm đã được kiểm tra đầy đủ.',
  evidenceCids: ['bafy' + 'a'.repeat(30)], reasonHash: '0x' + 'a'.repeat(64), subjectId: '0x' + 'b'.repeat(64), chainId: 80002,
  executorAddress: '0x1111111111111111111111111111111111111111', confirmedTransactionHash: null };
const hash = '0x' + 'c'.repeat(64);
const payload = { signingRequestId: 'challenge', signer: '0x2222222222222222222222222222222222222222',
  domain: { name: 'DisbursementExecutor', version: '1', chainId: 80002, verifyingContract: decision.executorAddress },
  types: { Vote: [['kind', 'uint8'], ['subjectId', 'bytes32'], ['approved', 'bool'], ['reasonHash', 'bytes32'], ['committeeEpoch', 'uint64'], ['nonce', 'uint256'], ['deadline', 'uint256']].map(([name, type]) => ({ name, type })) },
  value: { kind: 0, reasonHash: decision.reasonHash, subjectId: decision.subjectId, approved: true, committeeEpoch: '1', nonce: '1', deadline: '' } };

/** Tạo cache riêng để kiểm hành vi ký/xác nhận mà không phụ thuộc phiên test trước. */
function renderDetail(role = 'executive_chair'): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(<QueryClientProvider client={client}><ProjectDecisionDetail decisionId="decision-1" userId="user-1" role={role} /></QueryClientProvider>);
}

describe('Project decision detail', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    payload.value.deadline = String(Math.floor(Date.now() / 1000) + 1800);
    mocks.api.mockImplementation(async (path: string) => {
      if (path.endsWith('/signing-payload')) return payload;
      if (path.endsWith('/transaction')) return { to: decision.executorAddress, chainId: 80002, data: '0xdata', value: '0' };
      return { decision, actionable: true, requiredSignatures: 3, signatures: [1, 2, 3].map(seat => ({ signer: `wallet-${seat}`, seat: seat === 1 ? 1 : 2 })) };
    });
    mocks.sign.mockResolvedValue({ signingRequestId: 'challenge', signature: '0xsigned' });
    mocks.send.mockResolvedValue(hash);
  });

  it('chỉ mở ví sau khi đã xác nhận đọc hồ sơ và gửi chữ ký kèm challenge server', async () => {
    renderDetail();
    const sign = await screen.findByRole('button', { name: 'Ký bằng ví quản trị' });
    expect(sign).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(sign);
    await waitFor(() => expect(mocks.api).toHaveBeenCalledWith('/decision-1/signature', { signingRequestId: 'challenge', signature: '0xsigned' }));
    expect(mocks.sign).toHaveBeenCalledWith(payload);
  });

  it('từ chối payload trỏ sang một subject khác dù hash nội dung giống nhau', async () => {
    const implementation = mocks.api.getMockImplementation()!;
    mocks.api.mockImplementation(async (path: string) => path.endsWith('/signing-payload') ? { ...payload, value: { ...payload.value, subjectId: '0xwrong' } } : implementation(path));
    renderDetail();
    await screen.findByRole('checkbox');
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Ký bằng ví quản trị' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Payload ký không khớp');
    expect(mocks.sign).not.toHaveBeenCalled();
  });

  it('thu gọn ví và phần khôi phục, khóa thao tác trong lúc chờ ký', async () => {
    mocks.sign.mockReturnValue(new Promise(() => {}));
    renderDetail();
    const sign = await screen.findByRole('button', { name: 'Ký bằng ví quản trị' });
    expect(screen.getByText('Xem ví đã ký').closest('details')).not.toHaveAttribute('open');
    expect(screen.getByText('Xác nhận giao dịch đã gửi từ ví').closest('details')).not.toHaveAttribute('open');
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(sign);
    expect(await screen.findByRole('status')).toHaveTextContent('Đang chờ ký');
    expect(sign).toBeDisabled();
    expect(screen.getByRole('checkbox')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Gửi quyết định lên chain' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Làm mới trạng thái' })).toBeDisabled();
    expect(mocks.sign).toHaveBeenCalledTimes(1);
  });

  it('giữ hash sau gửi và không tự gửi lại khi xác nhận chưa đủ block', async () => {
    const implementation = mocks.api.getMockImplementation()!;
    mocks.api.mockImplementation(async (path: string) => {
      if (path.endsWith('/confirm')) throw new Error('Giao dịch chưa đủ xác nhận');
      return implementation(path);
    });
    renderDetail();
    await screen.findByRole('checkbox');
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Gửi quyết định lên chain' }));
    await waitFor(() => expect(screen.getByLabelText('Transaction hash để xác nhận')).toHaveValue(hash));
    expect(screen.getByRole('button', { name: 'Gửi quyết định lên chain' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận giao dịch đã gửi' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('chưa đủ xác nhận');
    expect(screen.getByLabelText('Transaction hash để xác nhận')).toHaveValue(hash);
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });

  it('cho khôi phục hash khi chain đã thay đổi và đề xuất không thể ký thêm', async () => {
    mocks.api.mockResolvedValue({ decision, actionable: false, requiredSignatures: null, signatures: [], unavailableReason: 'Khóa đã được gỡ.' });
    renderDetail();
    const input = await screen.findByLabelText('Transaction hash để xác nhận');
    expect(screen.queryByRole('button', { name: 'Ký bằng ví quản trị' })).not.toBeInTheDocument();
    fireEvent.change(input, { target: { value: hash } });
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận giao dịch đã gửi' }));
    await waitFor(() => expect(mocks.api).toHaveBeenCalledWith('/decision-1/confirm', { transactionHash: hash }));
  });

  it('tổ chức chỉ đọc hồ sơ, không có thao tác ký hoặc gửi quyết định', async () => {
    renderDetail('organizations');
    await screen.findByText(decision.reason);
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Transaction hash để xác nhận')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Ký bằng ví quản trị' })).not.toBeInTheDocument();
  });
});
