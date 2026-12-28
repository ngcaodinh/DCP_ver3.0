'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { buildSameOriginApiUrl, fetchApi } from '@/app/utils/apiClient';
import { readAuthSession } from '@/app/utils/authSession';
import { classifyPositioningSource } from '@/app/utils/evidenceCaptureAssurance';
import { listTrackPointBatches, putTrackPoints, removeTrackPointBatch } from '@/app/utils/offlineEvidenceStore';
import type { PositioningSource, SensorWindowFix } from './types';

interface FieldSessionState {
  fieldSessionId: string;
  projectId: string;
  startedAt: string;
  status: 'ACTIVE' | 'CLOSED';
  trackPointCount: number;
  lastGoodFixAtMs: number | null;
}

/** Quản lý watchPosition độc lập camera để GNSS giữ hot start xuyên suốt chuyến thực địa. */
export function useFieldSession(projectId: string): {
  session: FieldSessionState | null;
  isStarting: boolean;
  message: string;
  startSession: () => Promise<void>;
  closeSession: () => Promise<void>;
} {
  const ownerUserId = readAuthSession()?.userId || '';
  const storageKey = `dcp-field-session:${ownerUserId}:${projectId}`;
  const [session, setSession] = useState<FieldSessionState | null>(() => readPersistedSession(storageKey));
  const [isStarting, setIsStarting] = useState(false);
  const [message, setMessage] = useState('');
  const sessionRef = useRef(session);
  const scopeVersionRef = useRef(0);
  const lastSentAtRef = useRef(0);
  useEffect(() => { sessionRef.current = session; }, [session]);

  /** Đổi scope hoặc tháo form làm mất hiệu lực các lượt đọc track đang chờ của phiên trước. */
  useEffect(() => {
    scopeVersionRef.current += 1;
    const restoredSession = readPersistedSession(storageKey);
    sessionRef.current = restoredSession;
    lastSentAtRef.current = 0;
    setSession(restoredSession);
    setIsStarting(false);
    setMessage('');
    return () => { scopeVersionRef.current += 1; };
  }, [storageKey]);

  /** Đẩy các batch offline theo thứ tự để server idempotent theo recordedAt và không đảo track. */
  const flushTrackPoints = useCallback(async (): Promise<void> => {
    const current = sessionRef.current;
    const auth = readAuthSession();
    const accessToken = auth?.accessToken;
    if (!current || current.projectId !== projectId || !ownerUserId || auth?.userId !== ownerUserId || !accessToken || !navigator.onLine) return;
    const scopeVersion = scopeVersionRef.current;
    const batches = await listTrackPointBatches(ownerUserId, current.fieldSessionId);
    for (const batch of batches) {
      // IndexedDB và HTTP đều có thể hoàn tất sau đổi tài khoản/dự án; không gửi tiếp bằng context cũ.
      if (scopeVersionRef.current !== scopeVersion || readAuthSession()?.userId !== ownerUserId ||
        sessionRef.current?.fieldSessionId !== current.fieldSessionId || !navigator.onLine) return;
      await fetchApi(buildSameOriginApiUrl(`/api/field-sessions/${current.fieldSessionId}/track-points`), {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({ trackPoints: batch.trackPoints.map(point => ({ lat: point.latitude, lng: point.longitude, accuracyMeters: point.accuracyMeters, positioningSource: point.positioningSource, recordedAt: new Date(point.recordedAtMs).toISOString() })) })
      });
      await removeTrackPointBatch(batch.id);
    }
  }, [ownerUserId, projectId]);

  const activeSessionId = session?.status === 'ACTIVE' ? session.fieldSessionId : null;
  /** Chỉ ghi GPS vào phiên đang hiển thị của owner hiện tại, kể cả callback thiết bị về sau cleanup. */
  useEffect(() => {
    if (!activeSessionId || !navigator.geolocation || readAuthSession()?.userId !== ownerUserId ||
      sessionRef.current?.fieldSessionId !== activeSessionId || sessionRef.current.projectId !== projectId) return undefined;
    const scopeVersion = scopeVersionRef.current;
    void flushTrackPoints().catch(() => setMessage('Chưa thể gửi track cũ, sẽ thử lại khi có mạng.'));
    const watchId = navigator.geolocation.watchPosition(position => {
      if (scopeVersionRef.current !== scopeVersion || readAuthSession()?.userId !== ownerUserId ||
        sessionRef.current?.fieldSessionId !== activeSessionId) return;
      const positioningSource = classifyPositioningSource(position);
      const fix: SensorWindowFix = {
        latitude: position.coords.latitude,
        longitude: position.coords.longitude,
        accuracyMeters: position.coords.accuracy,
        positioningSource,
        recordedAtMs: position.timestamp
      };
      const elapsedSinceLastSendMs = position.timestamp - lastSentAtRef.current;
      if (elapsedSinceLastSendMs < 20_000) return;
      lastSentAtRef.current = position.timestamp;
      void putTrackPoints(ownerUserId, activeSessionId, [fix]).then(flushTrackPoints).catch(() => setMessage('Đang giữ track trên máy; sẽ gửi lại khi có mạng.'));
      setSession(current => current ? {
        ...current,
        trackPointCount: current.trackPointCount + 1,
        lastGoodFixAtMs: positioningSource === 'GNSS' ? position.timestamp : current.lastGoodFixAtMs
      } : current);
    }, () => setMessage('Chưa lấy được vị trí; phiên vẫn mở và bạn vẫn có thể chụp ảnh.'), { enableHighAccuracy: true, maximumAge: 20_000, timeout: 15_000 });
    const handleOnline = (): void => { void flushTrackPoints().catch(() => setMessage('Chưa thể gửi track, sẽ thử lại khi mở lại trang.')); };
    window.addEventListener('online', handleOnline);
    return () => {
      navigator.geolocation.clearWatch(watchId);
      window.removeEventListener('online', handleOnline);
    };
  }, [activeSessionId, flushTrackPoints, ownerUserId, projectId]);

  /** Mở session trước watch; phản hồi muộn không được gắn phiên cũ vào tài khoản hoặc dự án mới. */
  const startSession = useCallback(async (): Promise<void> => {
    if (session || isStarting) return;
    const auth = readAuthSession();
    const accessToken = auth?.accessToken;
    if (!ownerUserId || auth?.userId !== ownerUserId || !accessToken) {
      setMessage('Bạn cần đăng nhập lại để bắt đầu chuyến thực địa.');
      return;
    }
    const scopeVersion = scopeVersionRef.current;
    setIsStarting(true);
    try {
      const response = await fetchApi<{ fieldSessionId: string; projectId: string; startedAt: string }>(buildSameOriginApiUrl('/api/field-sessions'), {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({ projectId, clientNowMs: Date.now() })
      });
      const nextSession: FieldSessionState = { ...response.data, status: 'ACTIVE', trackPointCount: 0, lastGoodFixAtMs: null };
      if (scopeVersionRef.current !== scopeVersion || readAuthSession()?.userId !== ownerUserId) {
        // Server đã mở phiên: giữ khả năng khôi phục trong namespace cũ, không ghi đè phiên mới hoặc đổi form hiện tại.
        if (!readPersistedSession(storageKey)) localStorage.setItem(storageKey, JSON.stringify(nextSession));
        return;
      }
      localStorage.setItem(storageKey, JSON.stringify(nextSession));
      setSession(nextSession);
      setMessage('Đang ghi track chuyến thực địa.');
    } catch {
      if (scopeVersionRef.current !== scopeVersion || readAuthSession()?.userId !== ownerUserId) return;
      setMessage('Không thể mở phiên khi chưa có mạng; bạn vẫn có thể chụp ảnh nhưng không được hưởng cửa sổ 72 giờ.');
    } finally {
      if (scopeVersionRef.current === scopeVersion) setIsStarting(false);
    }
  }, [isStarting, ownerUserId, projectId, session, storageKey]);

  /** Flush trước khi đóng và kiểm lại scope để callback cũ không đóng hoặc xóa phiên mới. */
  const closeSession = useCallback(async (): Promise<void> => {
    const current = sessionRef.current;
    const auth = readAuthSession();
    const accessToken = auth?.accessToken;
    const scopeVersion = scopeVersionRef.current;
    if (!current || current.projectId !== projectId || !ownerUserId || auth?.userId !== ownerUserId || !accessToken) return;
    try {
      await flushTrackPoints();
      if (scopeVersionRef.current !== scopeVersion || readAuthSession()?.userId !== ownerUserId) return;
      await fetchApi(buildSameOriginApiUrl(`/api/field-sessions/${current.fieldSessionId}/close`), { method: 'POST', headers: { Authorization: `Bearer ${accessToken}` } });
      // Xóa đúng phiên server đã đóng, nhưng không xóa phiên mới được tab khác ghi vào cùng khóa.
      if (readPersistedSession(storageKey)?.fieldSessionId === current.fieldSessionId) localStorage.removeItem(storageKey);
      if (scopeVersionRef.current !== scopeVersion || readAuthSession()?.userId !== ownerUserId) return;
      setSession(null);
      setMessage('Đã đóng chuyến thực địa.');
    } catch {
      if (scopeVersionRef.current === scopeVersion && readAuthSession()?.userId === ownerUserId) {
        setMessage('Chưa thể đóng phiên; track vẫn được giữ trên máy để gửi lại.');
      }
    }
  }, [flushTrackPoints, ownerUserId, projectId, storageKey]);

  return { session, isStarting, message, startSession, closeSession };
}

/** Khôi phục session theo đúng người dùng từ localStorage để đóng tab không làm mất khóa nối lại chuyến thực địa. */
function readPersistedSession(storageKey: string): FieldSessionState | null {
  if (typeof window === 'undefined') return null;
  try {
    const parsed = JSON.parse(localStorage.getItem(storageKey) || 'null') as FieldSessionState | null;
    return parsed?.status === 'ACTIVE' ? parsed : null;
  } catch { return null; }
}
