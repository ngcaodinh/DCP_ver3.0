import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EmergencyDetail } from '@/app/emergency-disbursement/emergencyApi';

const mocks = vi.hoisted(() => ({ api: vi.fn(), send: vi.fn(), sign: vi.fn() }));
vi.mock('@/app/emergency-disbursement/emergencyApi', async importOriginal => ({
  ...await importOriginal<typeof import('@/app/emergency-disbursement/emergencyApi')>(),
  emergencyApi: mocks.api, sendEmergencyTransaction: mocks.send, signEmergencyApproval: mocks.sign
}));
import { EmergencyDetailPanel } from '@/app/emergency-disbursement/EmergencyDetailPanel';

const address = '0x1111111111111111111111111111111111111111';
const hash = `0x${'a'.repeat(64)}`;
const record: EmergencyDetail = {
  emergencyRequestId: 'cerf-1', projectId: '123', amount: 1000000, category: 'CLEAN_WATER', status: 'PENDING_APPROVAL',
  timeCriticalAt: '2099-09-25T00:00:00Z', timeCriticalBasis: 'Cấp nước cho khu vực ngập lụt.',
  deployment: { chainId: 80002, vaultAddress: address }, vendorRef: `0x${'b'.repeat(64)}`, vendorId: 'vendor-1',
  vndmsPublicationUrl: 'https://vndms.dmc.gov.vn/', vndmsEvidenceCid: 'bafy-evidence', isOwner: false, role: 'executive_chair',
  postAuditDeadline: null, postAuditEvidenceCids: [], gdacsEvidence: { eventType: 'FL', eventId: '123', source: null },
  chain: { chainId: 80002, vaultAddress: address, requestId: '1', confirmations: 3, drawnMember: address, drawBlock: '100',
    memberResponseDeadline: '4093981200', committeeEpoch: '1', approved: false, executed: false, expired: false,
    payoutStatus: 'NOT_STARTED', payoutStartedAt: null, evidenceLockId: null, signedRoles: [], rescheduleCount: 0,
    creationTransactionHash: hash, approvalTransactionHash: null, finalizedTransactionHash: null }
};

it.each([
  ['organizations', true, true],
  ['organizations', false, false],
  ['admin', false, true],
  ['executive_chair', true, false],
  ['regulatory', false, false]
])('panel phí theo quyền %s, owner=%s', async (role, isOwner, visible) => {
  renderDetail({ ...record, role, isOwner });
  await screen.findByText('Hồ sơ dự án 123');
  if (visible) expect(screen.getByText('Phí chuyển tiền')).toBeInTheDocument();
  else expect(screen.queryByText('Phí chuyển tiền')).not.toBeInTheDocument();
});

/** Dựng cache riêng và trả dữ liệu hồ sơ theo trạng thái cần kiểm; ví và HTTP không được gọi thật. */
function renderDetail(value: EmergencyDetail = record, initialError?: Error): QueryClient {
  mocks.api.mockImplementation(async (path: string) => {
    if (initialError) throw initialError;
    if (path.endsWith('/confirm')) throw new Error('Giao dịch chưa đủ xác nhận.');
    if (path.endsWith('/transaction')) return { chainId: 80002, to: address, data: '0x1234', value: '0' };
    return value;
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(<QueryClientProvider client={client}><EmergencyDetailPanel requestId="cerf-1" userId="user-1" /></QueryClientProvider>);
  return client;
}

describe('CERF: bước thao tác và trạng thái đối soát', () => {
  beforeEach(() => { vi.resetAllMocks(); mocks.send.mockResolvedValue(hash); });

  it('chỉ ghi nhận chữ ký sau khi người dùng xác nhận ví; từ chối không tự thử lại', async () => {
    renderDetail();
    const payload = { signingRequestId: 'challenge-1' };
    const signed = { signingRequestId: 'challenge-1', signature: '0xsigned' };
    mocks.api.mockImplementation(async (path: string) => path.endsWith('/signing-payload') ? payload : record);
    mocks.sign.mockRejectedValueOnce(new Error('Người dùng từ chối yêu cầu trong ví.')).mockResolvedValueOnce(signed);
    const button = await screen.findByRole('button', { name: 'Ký phê duyệt bằng MetaMask' });
    expect(mocks.sign).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(await screen.findByRole('alert')).toHaveTextContent('Người dùng từ chối');
    await waitFor(() => expect(button).toBeEnabled());
    expect(mocks.sign).toHaveBeenCalledOnce();
    expect(mocks.api.mock.calls.filter(([path]) => path.endsWith('/signatures'))).toHaveLength(0);
    expect(screen.queryByText('Đã ghi nhận chữ ký.')).not.toBeInTheDocument();
    fireEvent.click(button);
    await screen.findByText('Đã ghi nhận chữ ký.');
    expect(mocks.sign).toHaveBeenCalledTimes(2);
    expect(mocks.sign).toHaveBeenLastCalledWith(payload, record);
    expect(mocks.api.mock.calls.filter(([path]) => path.endsWith('/signing-payload'))).toHaveLength(2);
    expect(mocks.api.mock.calls.filter(([path]) => path.endsWith('/signatures'))).toEqual([['/cerf-1/signatures', signed]]);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('đang chờ MetaMask thì khóa nút ký và không gửi phiếu trước khi có chữ ký', async () => {
    renderDetail();
    const signed = { signingRequestId: 'challenge-1', signature: '0xsigned' };
    let resolveSignature!: (value: typeof signed) => void;
    mocks.sign.mockReturnValue(new Promise(resolve => { resolveSignature = resolve; }));
    fireEvent.click(await screen.findByRole('button', { name: 'Ký phê duyệt bằng MetaMask' }));
    const pending = await screen.findByRole('button', { name: 'Đang xử lý…' });
    expect(pending).toBeDisabled();
    fireEvent.click(pending);
    await waitFor(() => expect(mocks.sign).toHaveBeenCalledOnce());
    expect(mocks.api.mock.calls.filter(([path]) => path.endsWith('/signatures'))).toHaveLength(0);
    resolveSignature(signed);
    await screen.findByText('Đã ghi nhận chữ ký.');
    expect(mocks.api.mock.calls.filter(([path]) => path.endsWith('/signatures'))).toEqual([['/cerf-1/signatures', signed]]);
    expect(mocks.sign).toHaveBeenCalledOnce();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('chưa bốc thành viên thì chỉ hiện nút bốc, ẩn ký và gửi chữ ký', async () => {
    renderDetail({ ...record, chain: { ...record.chain!, drawnMember: '0x0000000000000000000000000000000000000000' } });
    expect(await screen.findByRole('button', { name: 'Bốc Ủy viên' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Ký phê duyệt bằng MetaMask' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Gửi ba chữ ký lên chuỗi' })).not.toBeInTheDocument();
    expect(screen.getByText('Khôi phục lượt bốc thăm').closest('details')).not.toHaveAttribute('open');
  });

  it('chỉ hiện nút relay khi đủ đúng ba vai và không mời người đã ký ký lại', async () => {
    renderDetail({ ...record, chain: { ...record.chain!, signedRoles: ['CHAIR', 'MEMBER', 'REGULATORY'] } });
    expect(await screen.findByRole('button', { name: 'Gửi ba chữ ký lên chuỗi' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Bốc Ủy viên' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Ký phê duyệt bằng MetaMask' })).not.toBeInTheDocument();
  });

  it('hết hạn phản hồi thì không mời ký hoặc relay, vẫn có đường khôi phục', async () => {
    renderDetail({ ...record, chain: { ...record.chain!, memberResponseDeadline: '1', signedRoles: ['CHAIR', 'MEMBER', 'REGULATORY'], rescheduleCount: 2 } });
    await screen.findByText('Đã hết thời gian ký. Mở phần khôi phục để kiểm tra lượt bốc tiếp theo.');
    expect(screen.queryByRole('button', { name: 'Ký phê duyệt bằng MetaMask' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Gửi ba chữ ký lên chuỗi' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('Khôi phục lượt bốc thăm'));
    expect(screen.getByRole('button', { name: 'Đóng hồ sơ hết lượt bốc' })).toBeEnabled();
  });

  it('FAILED vẫn thông báo đối soát và không cho chốt khoản chi', async () => {
    renderDetail({ ...record, role: 'admin', chain: { ...record.chain!, approved: true, payoutStatus: 'FAILED' } });
    expect(await screen.findByRole('button', { name: 'Chốt khoản chi đã đối soát' })).toBeDisabled();
    expect(screen.getByText(/Lỗi chi trả · đang đối soát/)).toBeInTheDocument();
    expect(screen.getByText(/Không tạo lệnh chuyển tiền thay thế/)).toBeInTheDocument();
    fireEvent.click(screen.getByText('Hủy khoản chưa chi', { selector: 'summary' }));
    expect(screen.queryByRole('button', { name: 'Giữ khoản chi và yêu cầu hủy' })).not.toBeInTheDocument();
    expect(screen.getByText('Khoản chi đang đối soát ngân hàng. Chưa đủ điều kiện hủy.')).toBeInTheDocument();
  });
  it('hash worker đang chờ khóa ký mới; đưa đúng hash vào bước xác nhận mà không mở ví', async () => {
    renderDetail({ ...record, role: 'admin', chain: { ...record.chain!, approved: true, payoutStatus: 'SUCCESS', finalizationSubmittedHash: hash } });
    expect(await screen.findByText('Đã chuyển tiền · đang chờ chốt on-chain.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Chốt khoản chi đã đối soát' })).toBeDisabled();
    fireEvent.click(screen.getByText('Giao dịch chốt đang đối soát', { selector: 'summary' }));
    fireEvent.click(screen.getByRole('button', { name: 'Dùng mã này để đối soát' }));
    expect(screen.getByLabelText('Bước giao dịch')).toHaveValue('FINALIZE');
    expect(screen.getByLabelText('Mã giao dịch')).toHaveValue(hash);
    expect(mocks.send).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận giao dịch' }));
    await waitFor(() => expect(mocks.api).toHaveBeenCalledWith('/cerf-1/confirm', { stage: 'FINALIZE', transactionHash: hash }));
    expect(mocks.send).not.toHaveBeenCalled();
  });
  it.each([false, true])('chain đã chốt không mời ký thêm; projection hoàn tất=%s', async projected => {
    renderDetail({ ...record, role: 'admin', chain: { ...record.chain!, approved: false, executed: true, payoutStatus: 'SUCCESS', finalizationSubmittedHash: hash, finalizedTransactionHash: projected ? hash : null } });
    await screen.findByRole('heading', { name: 'Hồ sơ dự án 123' });
    expect(screen.queryByRole('button', { name: 'Chốt khoản chi đã đối soát' })).not.toBeInTheDocument();
    if (projected) {
      expect(screen.queryByText('Giao dịch chốt đang đối soát')).not.toBeInTheDocument();
      expect(screen.queryByText('Đã chuyển tiền · đang chờ chốt on-chain.')).not.toBeInTheDocument();
    } else expect(screen.getByText('Đã chốt on-chain · đang đồng bộ hồ sơ.')).toBeInTheDocument();
  });
  it('hồ sơ cũ chưa có hash đang chờ vẫn cho admin chốt sau SUCCESS', async () => {
    renderDetail({ ...record, role: 'admin', chain: { ...record.chain!, approved: true, payoutStatus: 'SUCCESS' } });
    expect(await screen.findByRole('button', { name: 'Chốt khoản chi đã đối soát' })).toBeEnabled();
  });

  it('admin mở hủy bằng lý do đủ dài, không gọi ví hoặc gửi giao dịch ở bước giữ khoản chi', async () => {
    renderDetail({ ...record, role: 'admin', chain: { ...record.chain!, approved: true } });
    await screen.findByRole('heading', { name: 'Hồ sơ dự án 123' });
    fireEvent.click(screen.getByText('Hủy khoản chưa chi', { selector: 'summary' }));
    const button = screen.getByRole('button', { name: 'Giữ khoản chi và yêu cầu hủy' });
    expect(button).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Lý do hủy'), { target: { value: 'Nhu cầu cứu trợ đã được đáp ứng đầy đủ.' } });
    fireEvent.click(button);
    await screen.findByText('Đã giữ khoản chi. Cần ba ví đã phê duyệt ký hủy.');
    expect(mocks.api).toHaveBeenCalledWith('/cerf-1/cancellation', { reason: 'Nhu cầu cứu trợ đã được đáp ứng đầy đủ.' });
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('đã giữ hủy thì chỉ hiện lý do cố định, đủ ba chữ ký mới gửi được', async () => {
    renderDetail({ ...record, role: 'admin', chain: { ...record.chain!, approved: true }, cancellation: {
      reason: 'Nhu cầu đã được đáp ứng đầy đủ.', reasonHash: hash, requestedAt: '', transactionHash: null, signedRoles: ['CHAIR']
    } });
    expect(await screen.findByRole('button', { name: 'Gửi giao dịch hủy' })).toBeDisabled();
    expect(screen.queryByLabelText('Lý do hủy')).not.toBeInTheDocument();
    expect(screen.getByText('Nhu cầu đã được đáp ứng đầy đủ.')).toBeInTheDocument();
  });

  it.each([{ count: 4, regulatory: true }, { count: 5, regulatory: false }, { count: 5, regulatory: true }])('recovery hiển thị đúng $count/5 và Regulatory=$regulatory', async ({ count, regulatory }) => {
    renderDetail({ ...record, role: 'admin', chain: { ...record.chain!, approved: true }, cancellation: {
      reason: 'Ví cũ mất khả dụng, cần khôi phục.', reasonHash: hash, requestedAt: '', transactionHash: null, signedRoles: ['CHAIR', 'MEMBER', 'REGULATORY'],
      recovery: { committeeEpoch: '2', committeeSigners: Array.from({ length: count }, (_, index) => `wallet-${index}`), regulatorySigned: regulatory, paused: false }
    } });
    const button = await screen.findByRole('button', { name: 'Gửi giao dịch khôi phục' });
    if (count === 5 && regulatory) expect(button).toBeEnabled();
    else expect(button).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Gửi giao dịch hủy' })).not.toBeInTheDocument();
    expect(screen.getByText(`Khôi phục: ${count}/5 thành viên · Regulatory ${regulatory ? 'đã ký' : 'chưa ký'}.`)).toBeInTheDocument();
  });

  it('chuyển recovery chỉ gọi API giữ khóa, chưa mở ví hoặc phát giao dịch', async () => {
    renderDetail({ ...record, role: 'admin', chain: { ...record.chain!, approved: true }, cancellation: {
      reason: 'Ví cũ mất khả dụng, cần khôi phục.', reasonHash: hash, requestedAt: '', transactionHash: null, signedRoles: []
    } });
    await screen.findByText('Không thể dùng đủ ba ví cũ');
    fireEvent.click(screen.getByText('Không thể dùng đủ ba ví cũ'));
    fireEvent.click(screen.getByRole('button', { name: 'Chuyển sang khôi phục 5/5' }));
    await screen.findByText('Đã chuyển sang khôi phục bằng 5/5 Ủy ban và Regulatory.');
    expect(mocks.api).toHaveBeenCalledWith('/cerf-1/recovery', {});
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it.each([false, true])('ngoại lệ đủ=%s chỉ mở tạo request, không hiện bản tin GDACS giả', async ready => {
    renderDetail({ ...record, role: 'admin', chain: null, gdacsEvidence: null, gdacsException: {
      reason: 'VNDMS xác nhận vùng ảnh hưởng, GDACS gián đoạn.', disasterFromAt: '2026-09-26T00:00:00Z', outageObservedAt: '2026-09-27T00:00:00Z',
      evidenceHash: hash, committeeEpoch: '1', chairSigned: ready, memberSigners: ready ? [address, 'member-2'] : [address], paused: false
    } });
    const create = await screen.findByRole('button', { name: 'Đưa hồ sơ lên Vault' });
    if (ready) expect(create).toBeEnabled();
    else expect(create).toBeDisabled();
    expect(screen.queryByRole('link', { name: /Bản tin GDACS/ })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Công bố VNDMS/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Gửi ba chữ ký lên chuỗi' })).not.toBeInTheDocument();
  });

  it('pause ngoại lệ vẫn hiển thị căn cứ và khóa ký', async () => {
    renderDetail({ ...record, chain: null, gdacsEvidence: null, gdacsException: {
      reason: 'VNDMS xác nhận vùng ảnh hưởng, GDACS gián đoạn.', disasterFromAt: '2026-09-26T00:00:00Z', outageObservedAt: '2026-09-27T00:00:00Z',
      evidenceHash: hash, committeeEpoch: '1', chairSigned: true, memberSigners: [address, 'member-2'], paused: true
    } });
    expect(await screen.findByRole('button', { name: 'Ký ngoại lệ GDACS bằng MetaMask' })).toBeDisabled();
    expect(screen.getByText('Ủy ban đang tạm dừng ký ngoại lệ.')).toBeInTheDocument();
  });

  it('đã thực hiện khoản chi thì không hiện lại thao tác finalize', async () => {
    renderDetail({ ...record, role: 'admin', status: 'PAID', chain: { ...record.chain!, approved: true, executed: true, payoutStatus: 'SUCCESS' } });
    await screen.findByRole('heading', { name: 'Hồ sơ dự án 123' });
    expect(screen.queryByRole('button', { name: 'Chốt khoản chi đã đối soát' })).not.toBeInTheDocument();
    expect(screen.queryByText('Khôi phục lượt bốc thăm')).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Nộp chứng từ hậu kiểm' })).not.toBeInTheDocument();
  });

  it('người duyệt thấy ảnh L0 cùng giải trình, không có form nộp thay tổ chức', async () => {
    renderDetail({ ...record, status: 'POST_AUDIT_SUBMITTED', postAuditNote: 'Đã cấp nước đúng thời điểm yêu cầu.', postAuditPhotos: [{ cid: `bafy${'a'.repeat(40)}`, capturedAt: '2026-09-25T01:00:00Z', gps: null, accuracyMeters: null, isLowAccuracyOverride: false, lowAccuracyReason: null, assuranceLevel: 'L0' }] });
    expect(await screen.findByText('L0 — chưa xác thực vị trí')).toBeInTheDocument();
    expect(screen.getByText('Đã cấp nước đúng thời điểm yêu cầu.')).toBeInTheDocument();
    expect(screen.getByText('Không có GPS')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Nộp hậu kiểm' })).not.toBeInTheDocument();
  });

  it('xác nhận chậm giữ nguyên mã giao dịch và không gửi lại lệnh', async () => {
    renderDetail({ ...record, chain: { ...record.chain!, signedRoles: ['CHAIR', 'MEMBER', 'REGULATORY'] } });
    fireEvent.click(await screen.findByRole('button', { name: 'Gửi ba chữ ký lên chuỗi' }));
    await waitFor(() => expect(screen.getByLabelText('Mã giao dịch')).toHaveValue(hash));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Xác nhận giao dịch' })).toBeEnabled());
    expect(screen.getByRole('button', { name: 'Gửi ba chữ ký lên chuỗi' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận giao dịch' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('chưa đủ xác nhận');
    expect(screen.getByLabelText('Mã giao dịch')).toHaveValue(hash);
    expect(mocks.api).toHaveBeenCalledWith('/cerf-1/confirm', { stage: 'APPROVE', transactionHash: hash });
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });

  it('hậu kiểm nộp muộn vẫn hiện vụ quá hạn và đường tới quyết định 5/5', async () => {
    renderDetail({ ...record, status: 'POST_AUDIT_SUBMITTED', postAuditEscalation: { openedAt: '2026-09-26T00:00:00Z', lockId: '0' },
      chain: { ...record.chain!, approved: true, executed: true, evidenceLockId: '0', payoutStatus: 'SUCCESS' } });
    expect(await screen.findByRole('region', { name: 'Hậu kiểm quá hạn' })).toHaveTextContent('5/5');
    expect(screen.getByRole('link', { name: 'Xem quyết định của Ủy ban' })).toHaveAttribute('href', '/project-controls?projectId=123');
    expect(mocks.send).not.toHaveBeenCalled(); expect(mocks.sign).not.toHaveBeenCalled();
  });

  it('đã xác nhận gỡ khóa thì không còn cảnh báo quá hạn hoặc form nộp lại', async () => {
    renderDetail({ ...record, status: 'PAID', isOwner: true, postAuditEscalation: { openedAt: '2026-09-26T00:00:00Z', lockId: '0' }, postAuditClearedAt: '2026-09-27T00:00:00Z',
      chain: { ...record.chain!, approved: true, executed: true, payoutStatus: 'SUCCESS' } });
    expect(await screen.findByRole('status')).toHaveTextContent('Đã xác nhận gỡ khóa chứng từ');
    expect(screen.queryByRole('region', { name: 'Hậu kiểm quá hạn' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Nộp hậu kiểm' })).not.toBeInTheDocument();
  });

  it('lỗi tải lần đầu có nút thử lại và không mở ví', async () => {
    renderDetail(record, new Error('Không thể tải hồ sơ.'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Không thể tải hồ sơ');
    expect(screen.queryByRole('heading', { name: 'Hồ sơ dự án 123' })).not.toBeInTheDocument();
    mocks.api.mockResolvedValue(record);
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    await screen.findByRole('heading', { name: 'Hồ sơ dự án 123' });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.sign).not.toHaveBeenCalled();
  });

  it('lỗi tải nền giữ mã giao dịch, khóa thao tác và cho thử lại', async () => {
    const client = renderDetail({ ...record, chain: { ...record.chain!, signedRoles: ['CHAIR', 'MEMBER', 'REGULATORY'] } });
    fireEvent.click(await screen.findByRole('button', { name: 'Gửi ba chữ ký lên chuỗi' }));
    await waitFor(() => expect(screen.getByLabelText('Mã giao dịch')).toHaveValue(hash));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Xác nhận giao dịch' })).toBeEnabled());
    mocks.api.mockRejectedValue(new Error('Mất kết nối máy chủ.'));
    await client.invalidateQueries({ queryKey: ['cerf'] });
    expect(await screen.findByRole('alert')).toHaveTextContent('Mất kết nối');
    expect(screen.getByLabelText('Mã giao dịch')).toHaveValue(hash);
    expect(screen.getByRole('button', { name: 'Xác nhận giao dịch' })).toBeDisabled();
    mocks.api.mockResolvedValue(record);
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(screen.getByLabelText('Mã giao dịch')).toHaveValue(hash);
    expect(screen.getByRole('button', { name: 'Xác nhận giao dịch' })).toBeEnabled();
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });

  it.each([401, 403, 404])('lỗi %s khi tải lại ẩn hồ sơ trong cache và các thao tác', async statusCode => {
    const client = renderDetail();
    await screen.findByRole('heading', { name: 'Hồ sơ dự án 123' });
    mocks.api.mockRejectedValue({ statusCode, message: 'Không thể truy cập hồ sơ.' });
    await client.invalidateQueries({ queryKey: ['cerf'] });
    expect(await screen.findByRole('alert')).toHaveTextContent('Không thể truy cập');
    expect(screen.queryByRole('heading', { name: 'Hồ sơ dự án 123' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Mã giao dịch')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Ký phê duyệt bằng MetaMask' })).not.toBeInTheDocument();
  });

  it('đang xác nhận khóa đầu vào, lỗi giữ nguyên mã và bước giao dịch', async () => {
    renderDetail();
    await screen.findByRole('heading', { name: 'Hồ sơ dự án 123' });
    fireEvent.click(screen.getByText('Xác nhận hoặc khôi phục giao dịch đã gửi'));
    fireEvent.change(screen.getByLabelText('Bước giao dịch'), { target: { value: 'APPROVE' } });
    fireEvent.change(screen.getByLabelText('Mã giao dịch'), { target: { value: hash } });
    let rejectConfirmation!: (error: Error) => void;
    mocks.api.mockImplementation(() => new Promise((_resolve, reject) => { rejectConfirmation = reject; }));
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận giao dịch' }));
    await waitFor(() => expect(screen.getByLabelText('Mã giao dịch')).toBeDisabled());
    expect(screen.getByLabelText('Bước giao dịch')).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Đang xử lý…' }));
    expect(mocks.api.mock.calls.filter(([path]) => path.endsWith('/confirm'))).toHaveLength(1);
    rejectConfirmation(new Error('Giao dịch chưa đủ xác nhận.'));
    await screen.findByRole('alert');
    expect(screen.getByLabelText('Mã giao dịch')).toBeEnabled();
    expect(screen.getByLabelText('Mã giao dịch')).toHaveValue(hash);
    expect(screen.getByLabelText('Bước giao dịch')).toHaveValue('APPROVE');
    expect(mocks.send).not.toHaveBeenCalled();
  });
});
