'use client';

import type { CachedProjectGeofence, CapturedEvidencePhoto, SensorWindowFix } from '@/app/components/common/evidenceCamera/types';

const DATABASE_NAME = 'dcp-evidence-offline';
const DATABASE_VERSION = 2;
const DRAFT_STORE = 'drafts';
const TRACK_STORE = 'track-points';
const GEOFENCE_STORE = 'geofences';

interface OfflineEvidenceDraft extends Omit<CapturedEvidencePhoto, 'contentBase64' | 'previewObjectUrl'> {
  ownerUserId: string;
  projectId: string;
  sessionScope: string;
  imageBlob: Blob;
  expiresAtMs: number;
  retryCount: number;
}

interface OfflineTrackPointBatch {
  id: string;
  ownerUserId: string;
  fieldSessionId: string;
  trackPoints: SensorWindowFix[];
  createdAtMs: number;
}

export interface OfflineDraftListResult {
  drafts: CapturedEvidencePhoto[];
  expiredCount: number;
}

/** Lưu ảnh draft dưới Blob trước khi React state thay đổi để tab bị thu hồi vẫn không làm mất chứng cứ. */
export async function putDraft(ownerUserId: string, projectId: string, photo: CapturedEvidencePhoto, imageBlob: Blob, expiresAtMs: number): Promise<void> {
  if (!ownerUserId) throw new Error('Không thể lưu bằng chứng offline khi chưa xác định người dùng.');
  const database = await openOfflineEvidenceDatabase();
  const { contentBase64, previewObjectUrl, ...metadata } = photo;
  // Không giữ base64 trong IndexedDB vì Blob đã là nguồn ảnh duy nhất và tránh phình thêm 33%.
  void contentBase64;
  void previewObjectUrl;
  const draft: OfflineEvidenceDraft = { ...metadata, ownerUserId, projectId, sessionScope: getSessionScope(photo.fieldSessionId), imageBlob, expiresAtMs, retryCount: 0 };
  await runRequest(database.transaction(DRAFT_STORE, 'readwrite').objectStore(DRAFT_STORE).put(draft));
}

/** Khôi phục draft còn hạn thành shape camera, chỉ tạo object URL tại thời điểm UI cần hiển thị. */
export async function listDrafts(ownerUserId: string, projectId: string): Promise<OfflineDraftListResult> {
  if (!ownerUserId) return { drafts: [], expiredCount: 0 };
  const database = await openOfflineEvidenceDatabase();
  const allDrafts = await runRequest<OfflineEvidenceDraft[]>(database.transaction(DRAFT_STORE, 'readonly').objectStore(DRAFT_STORE).index('byOwnerProjectSession').getAll(IDBKeyRange.bound([ownerUserId, projectId, ''], [ownerUserId, projectId, '\uffff'])));
  const now = Date.now();
  const validDrafts = allDrafts.filter(draft => draft.expiresAtMs >= now);
  const expiredDrafts = allDrafts.filter(draft => draft.expiresAtMs < now);
  await Promise.all(expiredDrafts.map(draft => removeDraft(draft.localId)));
  const drafts = await Promise.all(validDrafts.map(async draft => {
    const { ownerUserId: storedOwnerUserId, projectId: storedProjectId, sessionScope, imageBlob, expiresAtMs, retryCount, ...metadata } = draft;
    void storedOwnerUserId;
    void storedProjectId;
    void sessionScope;
    void expiresAtMs;
    void retryCount;
    return {
    ...metadata,
    contentBase64: await blobToBase64(draft.imageBlob),
    previewObjectUrl: URL.createObjectURL(draft.imageBlob)
    };
  }));
  return { drafts, expiredCount: expiredDrafts.length };
}

/** Xóa draft đã nộp hoặc quá hạn để IndexedDB trên thiết bị tầm thấp không phình vô hạn. */
export async function removeDraft(localId: string): Promise<void> {
  const database = await openOfflineEvidenceDatabase();
  await runRequest(database.transaction(DRAFT_STORE, 'readwrite').objectStore(DRAFT_STORE).delete(localId));
}

/** Ghi batch track khi mất mạng; ID tự sinh giúp cùng lần flush không tạo trùng server-side. */
export async function putTrackPoints(ownerUserId: string, fieldSessionId: string, trackPoints: SensorWindowFix[]): Promise<void> {
  if (!trackPoints.length) return;
  if (!ownerUserId) throw new Error('Không thể lưu track offline khi chưa xác định người dùng.');
  const database = await openOfflineEvidenceDatabase();
  const batch: OfflineTrackPointBatch = { id: crypto.randomUUID(), ownerUserId, fieldSessionId, trackPoints, createdAtMs: Date.now() };
  await runRequest(database.transaction(TRACK_STORE, 'readwrite').objectStore(TRACK_STORE).put(batch));
}

/** Lấy các batch track chưa gửi của một phiên theo thứ tự để caller flush tuần tự và không đảo thời gian. */
export async function listTrackPointBatches(ownerUserId: string, fieldSessionId: string): Promise<OfflineTrackPointBatch[]> {
  if (!ownerUserId) return [];
  const database = await openOfflineEvidenceDatabase();
  const items = await runRequest<OfflineTrackPointBatch[]>(database.transaction(TRACK_STORE, 'readonly').objectStore(TRACK_STORE).index('byOwnerSession').getAll(IDBKeyRange.only([ownerUserId, fieldSessionId])));
  return items.sort((left, right) => left.createdAtMs - right.createdAtMs);
}

/** Xóa đúng batch đã được server xác nhận để retry không gửi track lặp vô hạn. */
export async function removeTrackPointBatch(id: string): Promise<void> {
  const database = await openOfflineEvidenceDatabase();
  await runRequest(database.transaction(TRACK_STORE, 'readwrite').objectStore(TRACK_STORE).delete(id));
}

/** Cache geofence chỉ gồm vùng dự án, tuyệt đối không lưu dữ liệu người thụ hưởng ở thiết bị. */
export async function putCachedGeofence(geofence: CachedProjectGeofence): Promise<void> {
  const database = await openOfflineEvidenceDatabase();
  await runRequest(database.transaction(GEOFENCE_STORE, 'readwrite').objectStore(GEOFENCE_STORE).put(geofence));
}

/** Đọc geofence cache để preview assurance vẫn hoạt động ở vùng mất mạng. */
export async function getCachedGeofence(projectId: string): Promise<CachedProjectGeofence | null> {
  const database = await openOfflineEvidenceDatabase();
  return (await runRequest<CachedProjectGeofence | undefined>(database.transaction(GEOFENCE_STORE, 'readonly').objectStore(GEOFENCE_STORE).get(projectId))) || null;
}

/** Mở schema IndexedDB có chỉ mục theo người dùng để ảnh Blob và track không lộ giữa các phiên đăng nhập trên cùng thiết bị. */
function openOfflineEvidenceDatabase(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') return Promise.reject(new Error('Trình duyệt không hỗ trợ IndexedDB.'));
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.onerror = () => reject(request.error || new Error('Không thể mở kho offline.'));
    request.onsuccess = () => resolve(request.result);
    request.onupgradeneeded = () => {
      const database = request.result;
      const upgradeTransaction = request.transaction;
      const draftStore = database.objectStoreNames.contains(DRAFT_STORE)
        ? upgradeTransaction?.objectStore(DRAFT_STORE)
        : database.createObjectStore(DRAFT_STORE, { keyPath: 'localId' });
      const trackStore = database.objectStoreNames.contains(TRACK_STORE)
        ? upgradeTransaction?.objectStore(TRACK_STORE)
        : database.createObjectStore(TRACK_STORE, { keyPath: 'id' });
      if (draftStore && !draftStore.indexNames.contains('byOwnerProjectSession')) draftStore.createIndex('byOwnerProjectSession', ['ownerUserId', 'projectId', 'sessionScope']);
      if (trackStore && !trackStore.indexNames.contains('byOwnerSession')) trackStore.createIndex('byOwnerSession', ['ownerUserId', 'fieldSessionId']);
      if (!database.objectStoreNames.contains(GEOFENCE_STORE)) database.createObjectStore(GEOFENCE_STORE, { keyPath: 'projectId' });
    };
  });
}

/** Chuẩn hóa session rỗng thành khóa IndexedDB hợp lệ để query compound index xác định và không dùng null. */
function getSessionScope(fieldSessionId: string | null | undefined): string {
  return fieldSessionId || 'no-session';
}

/** Chuyển lời gọi IndexedDB dạng event sang Promise để API store không rò callback ra component. */
function runRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onerror = () => reject(request.error || new Error('Thao tác kho offline thất bại.'));
    request.onsuccess = () => resolve(request.result);
  });
}

/** Đổi Blob JPEG thành base64 ngay lúc khôi phục vì payload API hiện tại vẫn nhận base64. */
function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error || new Error('Không thể đọc ảnh offline.'));
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      resolve(dataUrl.includes(',') ? dataUrl.slice(dataUrl.indexOf(',') + 1) : dataUrl);
    };
    reader.readAsDataURL(blob);
  });
}
