import { createHash } from 'node:crypto';
import { CERF_GDACS_EVENT_TYPES } from '../constants/cerfPolicy';
import type { GpsCoordinate } from '../models/projectGeofenceModel';
import { isPointInsidePolygon } from '../utils/geoDistance';
import { ApplicationError } from '../utils/applicationError';

const GDACS_API_BASE_URL = 'https://www.gdacs.org/gdacsapi/api';
const GDACS_REQUEST_TIMEOUT_MILLISECONDS = 10_000;
const GDACS_VERIFICATION_TIMEOUT_MILLISECONDS = 30_000;
const GDACS_EVENT_PAGE_SIZE = 100;
const GDACS_MAX_EVENT_PAGES = 10;

/** Dữ liệu sự kiện GDACS tối thiểu cần lưu để kiểm toán quyết định CERF. */
export interface GdacsDisasterEvidence {
  eventType: string;
  eventId: string;
  episodeId: string;
  alertLevel: string | null;
  source: string | null;
  fromAt?: Date;
  toAt?: Date;
  verifiedAt?: Date;
  geometrySha256?: string;
}

interface GdacsEventFeature {
  properties: Record<string, unknown>;
}

interface GdacsGeometryFeature {
  properties: Record<string, unknown>;
  geometry: { type: string; coordinates: unknown } | null;
}

/** Kiểm tra chuỗi định danh GDACS trước khi đưa vào query để client ngoài không biến API public thành SSRF. */
function isSafeGdacsIdentifier(value: unknown): boolean {
  return (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
    || (typeof value === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(value));
}

/** Chuyển response JSON không tin cậy của GDACS thành FeatureCollection tối thiểu, nếu sai shape thì fail closed. */
function getFeatureList(payload: unknown): Array<Record<string, unknown>> {
  const collection = payload as { type?: unknown; features?: unknown } | null;
  if (!collection || collection.type !== 'FeatureCollection' || !Array.isArray(collection.features)
    || collection.features.some(feature => !feature || typeof feature !== 'object' || Array.isArray(feature)
      || !feature.properties || typeof feature.properties !== 'object' || Array.isArray(feature.properties))) {
    throw new ApplicationError('Dữ liệu GDACS không đúng định dạng; chưa thể xác minh vùng thiên tai.', 503, 'GDACS_UNAVAILABLE');
  }
  return collection.features as Array<Record<string, unknown>>;
}

/** Giới hạn cả lượt xác minh để nhiều trang/geometry không kéo dài vô hạn, kể cả lúc đọc response body. */
async function fetchGdacsFeatures(url: string, fetcher: typeof fetch, verificationDeadline: number): Promise<Array<Record<string, unknown>>> {
  const remaining = verificationDeadline - Date.now();
  if (remaining <= 0) throw new ApplicationError('GDACS chưa phản hồi đủ trong thời hạn xác minh. Vui lòng thử lại.', 503, 'GDACS_UNAVAILABLE');
  try {
    const response = await fetcher(url, { signal: AbortSignal.timeout(Math.min(GDACS_REQUEST_TIMEOUT_MILLISECONDS, remaining)), redirect: 'error' });
    if (!response.ok) throw new ApplicationError(`GDACS trả HTTP ${response.status}; chưa thể xác minh vùng thiên tai.`, 503, 'GDACS_UNAVAILABLE');
    const features = getFeatureList(await response.json());
    if (Date.now() >= verificationDeadline) throw new Error('verification deadline');
    return features;
  } catch (error) {
    if (error instanceof ApplicationError) throw error;
    throw new ApplicationError('Không thể đọc đầy đủ dữ liệu GDACS. Vui lòng thử lại.', 503, 'GDACS_UNAVAILABLE');
  }
}

/** GDACS công bố giờ UTC; chuỗi không có hậu tố múi giờ vẫn phải đọc theo UTC thay vì giờ máy chủ. */
function parseGdacsDate(value: unknown): Date {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,7})?(?:Z|[+-]\d{2}:\d{2})?$/.test(value)) return new Date(NaN);
  return new Date(/(?:Z|[+-]\d{2}:\d{2})$/.test(value) ? value : `${value}Z`);
}

/** Kiểm tra event còn hiệu lực và thuộc một loại thiên tai được phép dùng cho cửa sổ cứu sinh 72 giờ. */
function isActiveEligibleEvent(properties: Record<string, unknown>, now: Date): boolean {
  const eventType = properties.eventtype;
  const fromDate = parseGdacsDate(properties.fromdate);
  const toDate = parseGdacsDate(properties.todate);
  return typeof eventType === 'string'
    && (CERF_GDACS_EVENT_TYPES as readonly string[]).includes(eventType)
    && properties.iscurrent === true
    && Number.isFinite(fromDate.getTime())
    && Number.isFinite(toDate.getTime())
    && fromDate <= now
    && now <= toDate
    && isSafeGdacsIdentifier(properties.eventid)
    && isSafeGdacsIdentifier(properties.episodeid);
}

/** Đọc event list GDACS từ endpoint cố định, với timeout để lỗi mạng không treo tạo hồ sơ CERF. */
async function fetchGdacsEventFeatures(fetcher: typeof fetch, pageNumber: number, verificationDeadline: number): Promise<GdacsEventFeature[]> {
  const query = new URLSearchParams({
    eventlist: CERF_GDACS_EVENT_TYPES.join(';'),
    alertlevel: 'Green;Orange;Red',
    country: 'Vietnam', pageSize: String(GDACS_EVENT_PAGE_SIZE), pageNumber: String(pageNumber)
  });
  const features = await fetchGdacsFeatures(`${GDACS_API_BASE_URL}/events/geteventlist/SEARCH?${query.toString()}`, fetcher, verificationDeadline);
  if (features.length > GDACS_EVENT_PAGE_SIZE) throw new ApplicationError('GDACS trả trang vượt giới hạn đã yêu cầu.', 503, 'GDACS_UNAVAILABLE');
  return features.map(feature => ({
    properties: (feature.properties && typeof feature.properties === 'object') ? feature.properties as Record<string, unknown> : {}
  }));
}

/** Đọc geometry một event qua endpoint cố định; không tin URL trả về trong payload GDACS để giảm bề mặt SSRF. */
async function fetchGdacsGeometryFeatures(
  eventType: string,
  eventId: string,
  episodeId: string,
  fetcher: typeof fetch,
  verificationDeadline: number
): Promise<GdacsGeometryFeature[]> {
  const query = new URLSearchParams({ eventtype: eventType, eventid: eventId, episodeid: episodeId });
  const features = await fetchGdacsFeatures(`${GDACS_API_BASE_URL}/polygons/getgeometry?${query.toString()}`, fetcher, verificationDeadline);
  return features.map(feature => ({
    properties: (feature.properties && typeof feature.properties === 'object') ? feature.properties as Record<string, unknown> : {},
    geometry: feature.geometry && typeof feature.geometry === 'object'
      ? feature.geometry as GdacsGeometryFeature['geometry']
      : null
  }));
}

/** Chuyển một GeoJSON ring [lng, lat] thành polygon nội bộ và loại tọa độ lỗi trước khi ray-casting. */
function toGpsPolygon(value: unknown): GpsCoordinate[] {
  if (!Array.isArray(value) || value.length < 4) return [];
  const polygon: GpsCoordinate[] = [];
  for (const coordinate of value) {
    if (!Array.isArray(coordinate) || coordinate.length < 2) return [];
    const [lng, lat] = coordinate;
    if (typeof lat !== 'number' || typeof lng !== 'number' || !Number.isFinite(lat) || !Number.isFinite(lng)
      || lat < -90 || lat > 90 || lng < -180 || lng > 180) return [];
    polygon.push({ lat, lng });
  }
  const first = polygon[0];
  const last = polygon[polygon.length - 1];
  if (first.lat !== last.lat || first.lng !== last.lng) return [];
  return polygon;
}

/** Kiểm tra một GeoJSON Polygon gồm outer ring và các hole để không cấp CERF cho vùng bị loại trừ. */
function isPointWithinGdacsPolygon(point: GpsCoordinate, polygonRings: unknown[]): boolean {
  const [outerRing, ...interiorRings] = polygonRings;
  const outerPolygon = toGpsPolygon(outerRing);
  if (outerPolygon.length < 3 || !isPointInsidePolygon(point, outerPolygon)) return false;
  return !interiorRings.some(ring => {
    const holePolygon = toGpsPolygon(ring);
    return holePolygon.length < 4 || isPointInsidePolygon(point, holePolygon);
  });
}

/** Kiểm tra centroid dự án thuộc Polygon hoặc MultiPolygon Affected của GDACS, không dùng polygon quốc gia. */
export function isPointWithinGdacsAffectedGeometry(point: GpsCoordinate, geometry: GdacsGeometryFeature['geometry']): boolean {
  if (!Number.isFinite(point.lat) || !Number.isFinite(point.lng) || Math.abs(point.lat) > 90 || Math.abs(point.lng) > 180) return false;
  if (!geometry || !Array.isArray(geometry.coordinates)) return false;
  if (geometry.type === 'Polygon') {
    return isPointWithinGdacsPolygon(point, geometry.coordinates);
  }
  if (geometry.type !== 'MultiPolygon') return false;
  return geometry.coordinates.some(polygon => Array.isArray(polygon) && isPointWithinGdacsPolygon(point, polygon));
}

/** Xác minh dự án nằm trong Poly_Affected của một sự kiện GDACS đang hiệu lực và trả evidence tối thiểu để lưu audit. */
export async function findActiveGdacsEvidenceForProject(
  projectCentroid: GpsCoordinate,
  now: Date = new Date(),
  fetcher: typeof fetch = fetch,
  expectedEvent?: Pick<GdacsDisasterEvidence, 'eventType' | 'eventId'>
): Promise<GdacsDisasterEvidence | null> {
  const verificationDeadline = Date.now() + GDACS_VERIFICATION_TIMEOUT_MILLISECONDS;
  const seenPages = new Set<string>();
  const seenEvents = new Set<string>();
  for (let pageNumber = 1; pageNumber <= GDACS_MAX_EVENT_PAGES; pageNumber++) {
    const eventFeatures = await fetchGdacsEventFeatures(fetcher, pageNumber, verificationDeadline);
    const pageHash = createHash('sha256').update(JSON.stringify(eventFeatures)).digest('hex');
    if (seenPages.has(pageHash)) throw new ApplicationError('GDACS lặp trang dữ liệu; chưa thể xác minh đầy đủ vùng thiên tai.', 503, 'GDACS_UNAVAILABLE');
    seenPages.add(pageHash);
    // Duyệt tuần tự để dừng ngay khi có bằng chứng phù hợp, không phát hàng loạt request geometry.
    for (const eventFeature of eventFeatures) {
      if (!isActiveEligibleEvent(eventFeature.properties, now)) continue;
      const eventType = String(eventFeature.properties.eventtype);
      const eventId = String(eventFeature.properties.eventid);
      if (expectedEvent && (eventType !== expectedEvent.eventType || eventId !== expectedEvent.eventId)) continue;
      const episodeId = String(eventFeature.properties.episodeid);
      const eventKey = `${eventType}:${eventId}:${episodeId}`;
      if (seenEvents.has(eventKey)) continue;
      seenEvents.add(eventKey);
      const geometryFeatures = await fetchGdacsGeometryFeatures(eventType, eventId, episodeId, fetcher, verificationDeadline);
      const affectedGeometries = geometryFeatures.filter(feature => feature.properties.name === 'Poly_Affected').map(feature => feature.geometry);
      if (!affectedGeometries.some(geometry => isPointWithinGdacsAffectedGeometry(projectCentroid, geometry))) continue;
      return {
        eventType,
        eventId,
        episodeId,
        alertLevel: typeof eventFeature.properties.alertlevel === 'string' ? eventFeature.properties.alertlevel : null,
        source: typeof eventFeature.properties.source === 'string' ? eventFeature.properties.source : null,
        fromAt: parseGdacsDate(eventFeature.properties.fromdate),
        toAt: parseGdacsDate(eventFeature.properties.todate),
        verifiedAt: now,
        geometrySha256: createHash('sha256').update(JSON.stringify(affectedGeometries)).digest('hex')
      };
    }
    if (eventFeatures.length < GDACS_EVENT_PAGE_SIZE) return null;
  }
  throw new ApplicationError('Danh sách GDACS chưa được đọc hết trong giới hạn xác minh. Vui lòng thử lại.', 503, 'GDACS_UNAVAILABLE');
}
