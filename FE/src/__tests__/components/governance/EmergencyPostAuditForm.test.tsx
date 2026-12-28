import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CapturedEvidencePhoto } from '@/app/components/common/evidenceCamera/types';

const mocks = vi.hoisted(() => ({ api: vi.fn(), remove: vi.fn(), revoke: vi.fn() }));
vi.mock('@/app/emergency-disbursement/emergencyApi', async importOriginal => ({ ...await importOriginal<typeof import('@/app/emergency-disbursement/emergencyApi')>(), emergencyApi: mocks.api }));
vi.mock('@/app/utils/offlineEvidenceStore', () => ({ removeDraft: mocks.remove }));
vi.mock('@/app/components/common/evidenceCamera/FieldSessionEvidenceCameraCapture', () => ({
  FieldSessionEvidenceCameraCapture: ({ photos, onChange, disabled }: { photos: CapturedEvidencePhoto[]; onChange: (value: CapturedEvidencePhoto[]) => void; disabled: boolean }) => <div><p>{photos.length} ảnh đã chụp</p><button type="button" disabled={disabled} onClick={() => onChange([photo])}>Chụp ảnh hậu kiểm</button></div>
}));
import { EmergencyPostAuditForm } from '@/app/emergency-disbursement/EmergencyPostAuditForm';

const photo: CapturedEvidencePhoto = { localId: 'local-1', previewObjectUrl: 'blob:photo-1', fileName: 'capture-123.jpg', mimeType: 'image/jpeg', contentBase64: 'aA==',
  gps: null, accuracyMeters: null, positioningSource: 'NONE', capturedAtClient: '2026-09-25T01:00:00Z', geolocationTimestamp: '2026-09-25T01:00:00Z', lowAccuracyOverride: false, lowAccuracyReason: null, overrideUnlockedAfterMs: null };
const note = 'Đã cấp nước trước mốc nguy hiểm như kế hoạch cứu trợ.';

/** Render form với cache độc lập; camera, mạng và IndexedDB dùng mock để không đụng dữ liệu người dùng. */
function renderForm(): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(<QueryClientProvider client={client}><EmergencyPostAuditForm requestId="cerf-1" projectId="123" /></QueryClientProvider>);
}

/** Điền giải trình và chụp ảnh qua callback của bộ capture. */
function fillEvidence(): void {
  fireEvent.change(screen.getByLabelText('Kết quả thực hiện'), { target: { value: note } });
  fireEvent.click(screen.getByRole('button', { name: 'Chụp ảnh hậu kiểm' }));
}

describe('CERF hậu kiểm ảnh', () => {
  beforeEach(() => { vi.resetAllMocks(); mocks.api.mockResolvedValue({}); Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: mocks.revoke }); });

  it('cần cả ảnh và giải trình; tài liệu CID bổ sung thu gọn', () => {
    renderForm();
    expect(screen.getByRole('button', { name: 'Nộp hậu kiểm' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Kết quả thực hiện'), { target: { value: note } });
    expect(screen.getByRole('button', { name: 'Nộp hậu kiểm' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Chụp ảnh hậu kiểm' }));
    expect(screen.getByRole('button', { name: 'Nộp hậu kiểm' })).toBeEnabled();
    expect(screen.getByText('Tài liệu bổ sung (không bắt buộc)').closest('details')).not.toHaveAttribute('open');
  });

  it('gửi metadata camera, bỏ dữ liệu preview cục bộ và dọn draft chỉ khi thành công', async () => {
    renderForm(); fillEvidence();
    fireEvent.click(screen.getByRole('button', { name: 'Nộp hậu kiểm' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Việc mở khóa chờ Ủy ban phê duyệt');
    expect(mocks.api).toHaveBeenCalledWith('/cerf-1/post-audit', expect.objectContaining({ note, evidenceCids: [], clientSubmittedAt: expect.any(String), photos: [expect.objectContaining({ contentBase64: 'aA==', gps: null, positioningSource: 'NONE' })] }));
    const payload = mocks.api.mock.calls[0][1];
    expect(payload.photos[0]).not.toHaveProperty('localId');
    expect(payload.photos[0]).not.toHaveProperty('previewObjectUrl');
    expect(mocks.remove).toHaveBeenCalledWith('local-1');
    expect(mocks.revoke).toHaveBeenCalledWith('blob:photo-1');
    expect(screen.getByText('0 ảnh đã chụp')).toBeInTheDocument();
  });

  it('lỗi giữ nguyên giải trình/ảnh và không tự thử lại POST', async () => {
    mocks.api.mockRejectedValue(new Error('Chưa nhận được xác nhận từ máy chủ.'));
    renderForm(); fillEvidence();
    fireEvent.click(screen.getByRole('button', { name: 'Nộp hậu kiểm' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Kiểm tra hồ sơ trước khi gửi lại');
    expect(screen.getByLabelText('Kết quả thực hiện')).toHaveValue(note);
    expect(screen.getByText('1 ảnh đã chụp')).toBeInTheDocument();
    expect(mocks.api).toHaveBeenCalledTimes(1);
    expect(mocks.remove).not.toHaveBeenCalled(); expect(mocks.revoke).not.toHaveBeenCalled();
  });

  it('đang gửi khóa camera và giải trình để không thay ảnh trước khi dọn draft', async () => {
    mocks.api.mockReturnValue(new Promise(() => {}));
    renderForm(); fillEvidence();
    fireEvent.click(screen.getByRole('button', { name: 'Nộp hậu kiểm' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Đang nộp…' })).toBeDisabled());
    expect(screen.getByRole('button', { name: 'Chụp ảnh hậu kiểm' })).toBeDisabled();
    expect(screen.getByLabelText('Kết quả thực hiện')).toBeDisabled();
  });
});
