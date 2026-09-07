import { describe, expect, it, vi } from 'vitest';
import { StrictMode } from 'react';
import { render, waitFor } from '@testing-library/react';

const { mockListDrafts, mockOnChange } = vi.hoisted(() => ({
  mockListDrafts: vi.fn(),
  mockOnChange: vi.fn()
}));

vi.mock('@/app/utils/offlineEvidenceStore', () => ({
  getCachedGeofence: vi.fn().mockResolvedValue(null),
  listDrafts: mockListDrafts,
  putCachedGeofence: vi.fn()
}));
vi.mock('@/app/utils/authSession', () => ({ readAuthSession: () => ({ userId: 'auditor-1' }) }));
vi.mock('@/app/components/common/evidenceCamera/useFieldSession', () => ({ useFieldSession: () => ({ session: null, isStarting: false, message: '', startSession: vi.fn(), closeSession: vi.fn() }) }));
vi.mock('@/app/components/common/evidenceCamera/EvidenceCameraCapture', () => ({ EvidenceCameraCapture: () => <div /> }));

import { FieldSessionEvidenceCameraCapture } from '@/app/components/common/evidenceCamera/FieldSessionEvidenceCameraCapture';

/** Tạo promise điều khiển được để tái hiện việc đổi dự án khi IndexedDB vẫn đang đọc Blob cũ. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(innerResolve => { resolve = innerResolve; });
  return { promise, resolve };
}

describe('FieldSessionEvidenceCameraCapture', () => {
  it('restores a persisted draft when Strict Mode replays the restore effect', async () => {
    mockListDrafts.mockResolvedValue({ drafts: [{ localId: 'persisted', previewObjectUrl: 'blob:persisted' }], expiredCount: 0 });

    render(<StrictMode><FieldSessionEvidenceCameraCapture projectId="project-strict" maxPhotos={5} photos={[]} onChange={mockOnChange} moduleLabel="biên bản hiện trường" /></StrictMode>);

    await waitFor(() => expect(mockOnChange).toHaveBeenCalledWith([expect.objectContaining({ localId: 'persisted' })]));
  });

  it('discards a late restore from the previous project without overwriting the current form photos', async () => {
    const revokeObjectUrl = vi.spyOn(URL, 'revokeObjectURL');
    const restoreA = deferred<{ drafts: Array<Record<string, unknown>>; expiredCount: number }>();
    const restoreB = deferred<{ drafts: Array<Record<string, unknown>>; expiredCount: number }>();
    mockListDrafts.mockReturnValueOnce(restoreA.promise).mockReturnValueOnce(restoreB.promise);
    const baseProps = { maxPhotos: 5, photos: [], onChange: mockOnChange, moduleLabel: 'biên bản hiện trường' };
    const { rerender } = render(<FieldSessionEvidenceCameraCapture {...baseProps} projectId="project-a" />);

    rerender(<FieldSessionEvidenceCameraCapture {...baseProps} projectId="project-b" />);
    restoreB.resolve({ drafts: [{ localId: 'photo-b', previewObjectUrl: 'blob:project-b' }], expiredCount: 0 });
    await waitFor(() => expect(mockOnChange).toHaveBeenCalledWith([expect.objectContaining({ localId: 'photo-b' })]));

    restoreA.resolve({ drafts: [{ localId: 'photo-a', previewObjectUrl: 'blob:project-a' }], expiredCount: 0 });
    await Promise.resolve();

    expect(mockOnChange).not.toHaveBeenCalledWith([expect.objectContaining({ localId: 'photo-a' })]);
    expect(revokeObjectUrl).toHaveBeenCalledWith('blob:project-a');
  });
});
