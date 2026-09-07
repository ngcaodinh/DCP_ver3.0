'use client';

import { type ReactElement, useEffect, useRef, useState } from 'react';
import { getCachedGeofence, listDrafts, putCachedGeofence } from '@/app/utils/offlineEvidenceStore';
import { buildSameOriginApiUrl, fetchApi } from '@/app/utils/apiClient';
import { readAuthSession } from '@/app/utils/authSession';
import { EvidenceCameraCapture, type EvidenceCameraCaptureProps } from './EvidenceCameraCapture';
import type { CachedProjectGeofence } from './types';
import { useFieldSession } from './useFieldSession';

/** Ghép điều khiển phiên thực địa, khôi phục draft offline và camera thành một điểm dùng thống nhất ở ba form. */
export function FieldSessionEvidenceCameraCapture(props: EvidenceCameraCaptureProps & { projectId: string }): ReactElement {
  const { session, isStarting, message, startSession, closeSession } = useFieldSession(props.projectId);
  const restoredKeyRef = useRef<string | null>(null);
  const restoreGenerationRef = useRef(0);
  const latestPhotosRef = useRef(props.photos);
  const latestOnChangeRef = useRef(props.onChange);
  const isReloadingRef = useRef(false);
  const [isServiceWorkerUpdateReady, setIsServiceWorkerUpdateReady] = useState(false);
  const [cachedGeofence, setCachedGeofence] = useState<CachedProjectGeofence | null>(null);
  const [offlineNotice, setOfflineNotice] = useState('');
  const fieldSessionId = session?.fieldSessionId || null;
  const ownerUserId = readAuthSession()?.userId || '';
  latestPhotosRef.current = props.photos;
  latestOnChangeRef.current = props.onChange;

  /** Tải polygon khi còn mạng và dùng bản IndexedDB khi mất mạng để preview không mất đúng lúc đi hiện trường. */
  useEffect(() => {
    let isDisposed = false;
    /** Đồng bộ dữ liệu geofence tối thiểu, tuyệt đối không cache profile hoặc thông tin người thụ hưởng. */
    const loadCachedGeofence = async (): Promise<void> => {
      const storedGeofence = await getCachedGeofence(props.projectId).catch(() => null);
      if (!isDisposed) setCachedGeofence(storedGeofence);
      const accessToken = readAuthSession()?.accessToken;
      if (!navigator.onLine || !accessToken) return;
      try {
        const response = await fetchApi<CachedProjectGeofence>(buildSameOriginApiUrl(`/api/oracle/geofence/${encodeURIComponent(props.projectId)}`), { headers: { Authorization: `Bearer ${accessToken}` } });
        await putCachedGeofence(response.data);
        if (!isDisposed) setCachedGeofence(response.data);
      } catch {
        // Bản cache (nếu có) vẫn đủ cho UX; backend tiếp tục là nguồn sự thật lúc nộp ảnh.
      }
    };
    void loadCachedGeofence();
    return () => { isDisposed = true; };
  }, [props.projectId]);

  /** Đăng ký cache app shell cục bộ cho form hiện trường; API và nội dung nhạy cảm vẫn network-only. */
  useEffect(() => {
    if (!('serviceWorker' in navigator)) return undefined;
    /** Tải lại duy nhất khi người dùng đã chủ động xác nhận dùng worker mới. */
    const handleControllerChange = (): void => {
      if (isReloadingRef.current) window.location.reload();
    };
    /** Lắng nghe worker chờ kích hoạt để giao diện chỉ hiển thị nút cập nhật sau khi đã an toàn. */
    const observeRegistration = (registration: ServiceWorkerRegistration): void => {
      if (registration.waiting) setIsServiceWorkerUpdateReady(true);
      registration.addEventListener('updatefound', () => {
        const worker = registration.installing;
        if (!worker) return;
        worker.addEventListener('statechange', () => {
          if (worker.state === 'installed' && navigator.serviceWorker.controller) setIsServiceWorkerUpdateReady(true);
        });
      });
    };
    navigator.serviceWorker.addEventListener('controllerchange', handleControllerChange);
    void navigator.serviceWorker.register('/sw.js', { scope: '/' }).then(observeRegistration).catch(() => undefined);
    return () => navigator.serviceWorker.removeEventListener('controllerchange', handleControllerChange);
  }, []);

  /** Kích hoạt worker mới theo yêu cầu rõ ràng để không làm mất ảnh draft đang thao tác. */
  const applyServiceWorkerUpdate = (): void => {
    isReloadingRef.current = true;
    void navigator.serviceWorker.getRegistration().then(registration => registration?.waiting?.postMessage({ type: 'SKIP_WAITING' }));
  };

  /** Khôi phục mọi Blob draft còn hạn của đúng người dùng và dự án, kể cả draft thuộc phiên vừa đóng. */
  useEffect(() => {
    let isDisposed = false;
    const restoreGeneration = restoreGenerationRef.current + 1;
    restoreGenerationRef.current = restoreGeneration;
    const restoredKey = `${ownerUserId}:${props.projectId}`;
    if (restoredKeyRef.current === restoredKey) return;
    void listDrafts(ownerUserId, props.projectId).then(({ drafts, expiredCount }) => {
      if (isDisposed || restoreGeneration !== restoreGenerationRef.current) {
        drafts.forEach(photo => URL.revokeObjectURL(photo.previewObjectUrl));
        return;
      }
      if (expiredCount) setOfflineNotice(`${expiredCount} ảnh nháp đã quá hạn và được xóa khỏi thiết bị.`);
      if (!drafts.length) return;
      const existingIds = new Set(latestPhotosRef.current.map(photo => photo.localId));
      const restoredDrafts = drafts.filter(photo => !existingIds.has(photo.localId));
      drafts.filter(photo => existingIds.has(photo.localId)).forEach(photo => URL.revokeObjectURL(photo.previewObjectUrl));
      if (restoredDrafts.length) latestOnChangeRef.current([...latestPhotosRef.current, ...restoredDrafts]);
      // Chỉ khóa key sau khi kết quả còn hợp lệ đã được áp dụng để Strict Mode có thể chạy lại restore bị cleanup.
      restoredKeyRef.current = restoredKey;
    }).catch(() => undefined);
    return () => { isDisposed = true; restoreGenerationRef.current += 1; };
  }, [ownerUserId, props.projectId]);

  return <div className="space-y-3">
    <div className="rounded-lg border border-sky-200 bg-sky-50 p-3 text-sm text-slate-700">
      {session ? <div className="flex flex-wrap items-center justify-between gap-2"><span><b>Đang ghi chuyến thực địa</b> · {session.trackPointCount} điểm · mốc GNSS tốt {session.lastGoodFixAtMs ? `${Math.max(0, Math.round((Date.now() - session.lastGoodFixAtMs) / 1000))} giây trước` : 'chưa có'}</span><button type="button" onClick={() => void closeSession()} disabled={props.disabled} className="rounded border border-sky-300 bg-white px-3 py-1.5 font-semibold text-sky-800 disabled:opacity-50">Kết thúc chuyến</button></div>
        : <button type="button" onClick={() => void startSession()} disabled={props.disabled || isStarting} className="rounded border border-sky-300 bg-white px-3 py-1.5 font-semibold text-sky-800 disabled:opacity-50">{isStarting ? 'Đang mở chuyến…' : 'Bắt đầu chuyến thực địa'}</button>}
      <p className="mt-2 text-xs leading-5">{offlineNotice || message || 'Mở chuyến trước khi đi vào vùng yếu sóng để giữ mốc GNSS và cho phép nộp ảnh offline tối đa 72 giờ.'}</p>
    </div>
    <EvidenceCameraCapture {...props} fieldSessionId={fieldSessionId} cachedGeofence={cachedGeofence} />
    {isServiceWorkerUpdateReady ? <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-amber-200 bg-amber-50 p-2 text-xs text-amber-900"><span>Đã có bản hỗ trợ offline mới.</span><button type="button" className="rounded border border-amber-300 bg-white px-2 py-1 font-semibold" onClick={applyServiceWorkerUpdate}>Cập nhật sau khi lưu</button></div> : null}
    {props.photos.length > 0 && <p className="text-xs text-slate-600">{props.photos.length} ảnh đang chờ gửi; ảnh được lưu Blob trên thiết bị cho đến khi nộp thành công.</p>}
  </div>;
}
