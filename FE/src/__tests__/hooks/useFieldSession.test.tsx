import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  auth: { userId: 'owner-a', accessToken: 'token-a' },
  list: vi.fn(), put: vi.fn(), remove: vi.fn(), fetch: vi.fn(),
  watch: vi.fn(), clear: vi.fn()
}));
vi.mock('@/app/utils/authSession', () => ({ readAuthSession: () => mocks.auth }));
vi.mock('@/app/utils/apiClient', () => ({ buildSameOriginApiUrl: (path: string) => path, fetchApi: mocks.fetch }));
vi.mock('@/app/utils/offlineEvidenceStore', () => ({
  listTrackPointBatches: mocks.list, putTrackPoints: mocks.put, removeTrackPointBatch: mocks.remove
}));

import { useFieldSession } from '@/app/components/common/evidenceCamera/useFieldSession';

const originalGeolocation = Object.getOwnPropertyDescriptor(navigator, 'geolocation');
const originalOnline = Object.getOwnPropertyDescriptor(navigator, 'onLine');

/** Lưu phiên đang mở theo đúng namespace người dùng/dự án như phiên trước khi đóng tab. */
function persistSession(owner: string, project: string, id: string): void {
  localStorage.setItem(`dcp-field-session:${owner}:${project}`, JSON.stringify({
    fieldSessionId: id, projectId: project, startedAt: '2026-09-28T00:00:00.000Z',
    status: 'ACTIVE', trackPointCount: 0, lastGoodFixAtMs: null
  }));
}

/** Tạo batch chưa gửi để kiểm chỉ xóa sau khi server xác nhận. */
function batch(id: string) {
  return { id, trackPoints: [{ latitude: 10, longitude: 106, accuracyMeters: 5, positioningSource: 'GNSS', recordedAtMs: 1_000 }] };
}

/** Điều khiển thời điểm IndexedDB hoàn tất nhằm tái hiện đổi danh tính giữa hai await. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  mocks.auth = { userId: 'owner-a', accessToken: 'token-a' };
  mocks.list.mockResolvedValue([]);
  mocks.put.mockResolvedValue(undefined);
  mocks.remove.mockResolvedValue(undefined);
  mocks.fetch.mockResolvedValue({ data: {} });
  mocks.watch.mockReturnValue(1);
  Object.defineProperty(navigator, 'geolocation', { configurable: true, value: { watchPosition: mocks.watch, clearWatch: mocks.clear } });
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
  persistSession('owner-a', 'project-a', 'session-a');
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  if (originalGeolocation) Object.defineProperty(navigator, 'geolocation', originalGeolocation);
  else Reflect.deleteProperty(navigator, 'geolocation');
  if (originalOnline) Object.defineProperty(navigator, 'onLine', originalOnline);
  else Reflect.deleteProperty(navigator, 'onLine');
});

describe('useFieldSession offline track ownership', () => {
  /** Callback phải dùng owner mới khi form còn được giữ sau đổi tài khoản. */
  it('flushes only the new owner/session after an account switch', async () => {
    persistSession('owner-b', 'project-a', 'session-b');
    const { rerender } = renderHook(() => useFieldSession('project-a'));
    await waitFor(() => expect(mocks.list).toHaveBeenCalledWith('owner-a', 'session-a'));
    mocks.list.mockImplementation(async (owner: string, session: string) => owner === 'owner-b' && session === 'session-b' ? [batch('batch-b')] : []);
    mocks.auth = { userId: 'owner-b', accessToken: 'token-b' };
    rerender();
    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledWith('/api/field-sessions/session-b/track-points', expect.objectContaining({
      headers: { Authorization: 'Bearer token-b' }
    })));
    expect(mocks.list).not.toHaveBeenCalledWith('owner-a', 'session-b');
    expect(mocks.remove).toHaveBeenCalledWith('batch-b');
  });

  /** Sự kiện online có thể đến trước khi React nhận render từ phiên đăng nhập mới. */
  it('does not read or send the old owner track with a new account token before rerender', async () => {
    renderHook(() => useFieldSession('project-a'));
    await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(1));
    mocks.list.mockResolvedValue([batch('batch-a')]);
    mocks.auth = { userId: 'owner-b', accessToken: 'token-b' };
    await act(async () => { window.dispatchEvent(new Event('online')); });
    expect(mocks.list).toHaveBeenCalledTimes(1);
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  /** Đổi danh tính khi IndexedDB đang đọc phải dừng trước khi gửi batch. */
  it('keeps offline data when the account changes during the IndexedDB read', async () => {
    const pending = deferred<ReturnType<typeof batch>[]>();
    mocks.list.mockReturnValue(pending.promise);
    renderHook(() => useFieldSession('project-a'));
    await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(1));
    mocks.auth = { userId: 'owner-b', accessToken: 'token-b' };
    await act(async () => { pending.resolve([batch('batch-a')]); });
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  /** Đổi dự án không được gửi tiếp batch thuộc phiên cũ khi đọc kho vừa hoàn tất. */
  it('keeps the previous project batch when the selected project changes', async () => {
    const pending = deferred<ReturnType<typeof batch>[]>();
    mocks.list.mockReturnValueOnce(pending.promise);
    persistSession('owner-a', 'project-b', 'session-b');
    const { rerender } = renderHook(({ project }) => useFieldSession(project), { initialProps: { project: 'project-a' } });
    await waitFor(() => expect(mocks.list).toHaveBeenCalledWith('owner-a', 'session-a'));
    rerender({ project: 'project-b' });
    await act(async () => { pending.resolve([batch('batch-a')]); });
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  /** Gửi lỗi phải giữ batch để online sau đó thử lại đúng thứ tự và đúng người. */
  it('retains failed batches and deletes them only after a successful ordered retry', async () => {
    mocks.list.mockResolvedValue([batch('first'), batch('second')]);
    mocks.fetch.mockRejectedValueOnce(new Error('offline'));
    renderHook(() => useFieldSession('project-a'));
    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(1));
    expect(mocks.remove).not.toHaveBeenCalled();
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await waitFor(() => expect(mocks.remove).toHaveBeenCalledTimes(2));
    expect(mocks.remove.mock.calls).toEqual([['first'], ['second']]);
    expect(mocks.fetch).toHaveBeenCalledTimes(3);
  });

  /** Offline không cố gửi; online sau đó vẫn khôi phục batch của đúng owner. */
  it('waits for connectivity before reading and sending stored batches', async () => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    mocks.list.mockResolvedValue([batch('batch-a')]);
    renderHook(() => useFieldSession('project-a'));
    expect(mocks.list).not.toHaveBeenCalled();
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await waitFor(() => expect(mocks.remove).toHaveBeenCalledWith('batch-a'));
  });

  /** Tháo form phải vô hiệu hóa lượt đọc IndexedDB đang chờ. */
  it('does not send a batch after unmount', async () => {
    const pending = deferred<ReturnType<typeof batch>[]>();
    mocks.list.mockReturnValue(pending.promise);
    const { unmount } = renderHook(() => useFieldSession('project-a'));
    unmount();
    await act(async () => { pending.resolve([batch('batch-a')]); });
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  /** Request đã gửi có thể hoàn tất, nhưng batch kế tiếp phải dừng sau đổi owner. */
  it('only removes the acknowledged batch when the account changes during HTTP', async () => {
    const pending = deferred<{ data: object }>();
    mocks.list.mockResolvedValue([batch('first'), batch('second')]);
    mocks.fetch.mockReturnValueOnce(pending.promise);
    renderHook(() => useFieldSession('project-a'));
    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(1));
    mocks.auth = { userId: 'owner-b', accessToken: 'token-b' };
    await act(async () => { pending.resolve({ data: {} }); });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.remove.mock.calls).toEqual([['first']]);
  });

  /** Đóng phiên không được tiếp tục sau khi flush dừng vì đổi tài khoản. */
  it('does not close a previous owner session after an interrupted flush', async () => {
    const { result } = renderHook(() => useFieldSession('project-a'));
    await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(1));
    const pending = deferred<ReturnType<typeof batch>[]>();
    mocks.list.mockReturnValueOnce(pending.promise);
    let closing!: Promise<void>;
    act(() => { closing = result.current.closeSession(); });
    mocks.auth = { userId: 'owner-b', accessToken: 'token-b' };
    await act(async () => { pending.resolve([batch('batch-a')]); await closing; });
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(localStorage.getItem('dcp-field-session:owner-a:project-a')).not.toBeNull();
  });

  /** Kết quả đóng phiên cũ không được xóa phiên mới đang hiển thị. */
  it('does not clear the new owner session after a late close response', async () => {
    persistSession('owner-b', 'project-a', 'session-b');
    const { result, rerender } = renderHook(() => useFieldSession('project-a'));
    await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(1));
    const pending = deferred<{ data: object }>();
    mocks.fetch.mockReturnValueOnce(pending.promise);
    let closing!: Promise<void>;
    act(() => { closing = result.current.closeSession(); });
    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledWith('/api/field-sessions/session-a/close', expect.anything()));
    mocks.auth = { userId: 'owner-b', accessToken: 'token-b' };
    rerender();
    await act(async () => { pending.resolve({ data: {} }); await closing; });
    expect(result.current.session?.fieldSessionId).toBe('session-b');
    expect(localStorage.getItem('dcp-field-session:owner-b:project-a')).not.toBeNull();
    expect(localStorage.getItem('dcp-field-session:owner-a:project-a')).toBeNull();
  });

  /** Mở phiên trả muộn sau đổi dự án không được gắn ID cũ vào form mới hoặc giữ nút bắt đầu bị khóa. */
  it('ignores a late start response after changing projects', async () => {
    localStorage.clear();
    const pending = deferred<{ data: { fieldSessionId: string; projectId: string; startedAt: string } }>();
    mocks.fetch.mockReturnValueOnce(pending.promise);
    const { result, rerender } = renderHook(({ project }) => useFieldSession(project), { initialProps: { project: 'project-a' } });
    let starting!: Promise<void>;
    act(() => { starting = result.current.startSession(); });
    expect(result.current.isStarting).toBe(true);
    rerender({ project: 'project-b' });
    expect(result.current.isStarting).toBe(false);
    await act(async () => {
      pending.resolve({ data: { fieldSessionId: 'session-a', projectId: 'project-a', startedAt: '2026-09-28T00:00:00.000Z' } });
      await starting;
    });
    expect(result.current.session).toBeNull();
    expect(localStorage.getItem('dcp-field-session:owner-a:project-b')).toBeNull();
    expect(JSON.parse(localStorage.getItem('dcp-field-session:owner-a:project-a') || '{}').fieldSessionId).toBe('session-a');
    expect(mocks.watch).not.toHaveBeenCalled();
  });

  /** Lượt mở cũ không được ghi đè cache phiên mới khi quay lại cùng scope. */
  it('keeps a newer cached session when an old start finishes after scope change', async () => {
    localStorage.clear();
    const pending = deferred<{ data: { fieldSessionId: string; projectId: string; startedAt: string } }>();
    mocks.fetch.mockReturnValueOnce(pending.promise);
    const { result, rerender } = renderHook(({ project }) => useFieldSession(project), { initialProps: { project: 'project-a' } });
    let starting!: Promise<void>;
    act(() => { starting = result.current.startSession(); });
    rerender({ project: 'project-b' });
    persistSession('owner-a', 'project-a', 'session-newer');
    await act(async () => {
      pending.resolve({ data: { fieldSessionId: 'session-old', projectId: 'project-a', startedAt: '2026-09-28T00:00:00.000Z' } });
      await starting;
    });
    expect(JSON.parse(localStorage.getItem('dcp-field-session:owner-a:project-a') || '{}').fieldSessionId).toBe('session-newer');
    expect(result.current.session).toBeNull();
  });

  /** Lượt đóng cũ chỉ được xóa cache đúng session đã được server xác nhận đóng. */
  it('does not delete a newer cached session when an old close finishes', async () => {
    const { result } = renderHook(() => useFieldSession('project-a'));
    await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(1));
    const pending = deferred<{ data: object }>();
    mocks.fetch.mockReturnValueOnce(pending.promise);
    let closing!: Promise<void>;
    act(() => { closing = result.current.closeSession(); });
    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(1));
    persistSession('owner-a', 'project-a', 'session-newer');
    await act(async () => { pending.resolve({ data: {} }); await closing; });
    expect(JSON.parse(localStorage.getItem('dcp-field-session:owner-a:project-a') || '{}').fieldSessionId).toBe('session-newer');
  });

  /** Owner thay đổi trước render phải chặn ngay thao tác mở phiên, không dùng token mới với scope cũ. */
  it('does not start a session under another owner before rerender', async () => {
    localStorage.clear();
    const { result } = renderHook(() => useFieldSession('project-a'));
    mocks.auth = { userId: 'owner-b', accessToken: 'token-b' };
    await act(async () => { await result.current.startSession(); });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  /** Luồng mở và đóng bình thường vẫn phải cập nhật bộ nhớ cục bộ khi scope không đổi. */
  it('starts and closes the same owner session normally', async () => {
    localStorage.clear();
    mocks.fetch.mockResolvedValueOnce({ data: { fieldSessionId: 'session-a', projectId: 'project-a', startedAt: '2026-09-28T00:00:00.000Z' } });
    const { result } = renderHook(() => useFieldSession('project-a'));
    await act(async () => { await result.current.startSession(); });
    expect(result.current.session?.fieldSessionId).toBe('session-a');
    expect(localStorage.getItem('dcp-field-session:owner-a:project-a')).not.toBeNull();
    await act(async () => { await result.current.closeSession(); });
    expect(result.current.session).toBeNull();
    expect(localStorage.getItem('dcp-field-session:owner-a:project-a')).toBeNull();
    expect(mocks.fetch).toHaveBeenLastCalledWith('/api/field-sessions/session-a/close', expect.objectContaining({ headers: { Authorization: 'Bearer token-a' } }));
  });

  /** Callback GPS đã xếp hàng có thể chạy sau đổi danh tính hoặc sau clearWatch. */
  it.each(['account-switch', 'unmount'] as const)('does not store a late GPS fix after %s', async (change) => {
    const { unmount } = renderHook(() => useFieldSession('project-a'));
    const positionCallback = mocks.watch.mock.calls[0][0] as PositionCallback;
    if (change === 'unmount') unmount();
    else mocks.auth = { userId: 'owner-b', accessToken: 'token-b' };
    await act(async () => {
      positionCallback({
        timestamp: 100_000,
        coords: { latitude: 10, longitude: 106, accuracy: 5, altitude: null, altitudeAccuracy: null, heading: null, speed: null }
      } as GeolocationPosition);
    });
    expect(mocks.put).not.toHaveBeenCalled();
  });
});
