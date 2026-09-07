import type { GpsCoordinate } from '../models/projectGeofenceModel';

/** Tính khoảng cách hai tọa độ bằng Haversine, dùng chung cho Oracle lịch sử và portal Ủy ban. */
export function haversineDistance(a: GpsCoordinate, b: GpsCoordinate): number {
  const earthRadiusMeters = 6_371_000;
  const toRadians = (degrees: number): number => (degrees * Math.PI) / 180;
  const latitudeDelta = toRadians(b.lat - a.lat);
  const longitudeDelta = toRadians(b.lng - a.lng);
  const h = Math.sin(latitudeDelta / 2) ** 2
    + Math.cos(toRadians(a.lat)) * Math.cos(toRadians(b.lat)) * Math.sin(longitudeDelta / 2) ** 2;
  return 2 * earthRadiusMeters * Math.asin(Math.sqrt(h));
}

/** Kiểm tra điểm có nằm trong polygon bằng ray-casting trên hệ tọa độ nhỏ của geofence. */
export function isPointInsidePolygon(point: GpsCoordinate, polygon: GpsCoordinate[]): boolean {
  if (polygon.length < 3) return false;
  if (polygon.some((start, index) => {
    const end = polygon[(index + 1) % polygon.length];
    return Boolean(end && isPointOnSegment(point, start, end));
  })) return true;
  let isInside = false;
  for (let index = 0, previousIndex = polygon.length - 1; index < polygon.length; previousIndex = index, index += 1) {
    const current = polygon[index];
    const previous = polygon[previousIndex];
    if (!current || !previous) continue;
    const crossesLatitude = (current.lat > point.lat) !== (previous.lat > point.lat);
    const intersectionLongitude = ((previous.lng - current.lng) * (point.lat - current.lat))
      / (previous.lat - current.lat) + current.lng;
    if (crossesLatitude && point.lng < intersectionLongitude) isInside = !isInside;
  }
  return isInside;
}

/** Trả điểm gần nhất trên một cạnh theo phép chiếu phẳng cục bộ, rồi đo thật bằng Haversine. */
function nearestPointOnSegment(point: GpsCoordinate, start: GpsCoordinate, end: GpsCoordinate): GpsCoordinate {
  const metersPerLatitudeDegree = 111_320;
  const metersPerLongitudeDegree = metersPerLatitudeDegree * Math.cos((point.lat * Math.PI) / 180);
  const endX = (end.lng - start.lng) * metersPerLongitudeDegree;
  const endY = (end.lat - start.lat) * metersPerLatitudeDegree;
  const pointX = (point.lng - start.lng) * metersPerLongitudeDegree;
  const pointY = (point.lat - start.lat) * metersPerLatitudeDegree;
  const squaredLength = endX * endX + endY * endY;
  const ratio = squaredLength === 0 ? 0 : Math.max(0, Math.min(1, (pointX * endX + pointY * endY) / squaredLength));
  return {
    lat: start.lat + ((end.lat - start.lat) * ratio),
    lng: start.lng + ((end.lng - start.lng) * ratio)
  };
}

/** Kiểm tra điểm nằm trên cạnh polygon để biên geofence được coi là hợp lệ như quy tắc Oracle lịch sử. */
function isPointOnSegment(point: GpsCoordinate, start: GpsCoordinate, end: GpsCoordinate): boolean {
  return haversineDistance(point, nearestPointOnSegment(point, start, end)) <= 0.05;
}

/** Tính khoảng cách tới mép polygon, bằng 0 với điểm bên trong. */
export function distanceFromPointToPolygonMeters(point: GpsCoordinate, polygon: GpsCoordinate[]): number {
  if (polygon.length < 3) return 0;
  if (isPointInsidePolygon(point, polygon)) return 0;
  return minimumDistanceToPolygonEdgeMeters(point, polygon);
}

/** Tính khoảng cách thực đến cạnh gần nhất cho cả điểm trong và ngoài polygon để hàm signed distance giữ được dấu âm. */
function minimumDistanceToPolygonEdgeMeters(point: GpsCoordinate, polygon: GpsCoordinate[]): number {
  let minDistanceMeters = Number.POSITIVE_INFINITY;
  for (let index = 0; index < polygon.length; index += 1) {
    const start = polygon[index];
    const end = polygon[(index + 1) % polygon.length];
    if (!start || !end) continue;
    minDistanceMeters = Math.min(minDistanceMeters, haversineDistance(point, nearestPointOnSegment(point, start, end)));
  }
  return Number.isFinite(minDistanceMeters) ? minDistanceMeters : 0;
}

/** Trả khoảng cách có dấu tới biên polygon: âm khi trong vùng, dương khi ngoài vùng. */
export function signedDistanceToPolygonMeters(point: GpsCoordinate, polygon: GpsCoordinate[]): number {
  if (polygon.length < 3) return Number.POSITIVE_INFINITY;
  const distanceMeters = minimumDistanceToPolygonEdgeMeters(point, polygon);
  if (distanceMeters === 0) return 0;
  return isPointInsidePolygon(point, polygon) ? -distanceMeters : distanceMeters;
}

/** Kiểm tra bao tròn nằm trọn trong polygon bằng khoảng cách chính xác tới biên, không phụ thuộc số điểm lấy mẫu. */
export function isCircleInsidePolygon(center: GpsCoordinate, radiusMeters: number, polygon: GpsCoordinate[]): boolean {
  if (polygon.length < 3) return false;
  if (radiusMeters < 0) return false;
  return signedDistanceToPolygonMeters(center, polygon) <= -radiusMeters;
}

/** Kiểm tra elip khả đạt theo bao tròn ngoại tiếp để không nâng mức từ một biên cong lấy mẫu thiếu. */
export function isEllipseInsidePolygon(
  focus1: GpsCoordinate,
  focus2: GpsCoordinate,
  majorAxisMeters: number,
  polygon: GpsCoordinate[]
): boolean {
  const focusDistanceMeters = haversineDistance(focus1, focus2);
  if (majorAxisMeters < focusDistanceMeters || polygon.length < 3) return false;
  const center = { lat: (focus1.lat + focus2.lat) / 2, lng: (focus1.lng + focus2.lng) / 2 };
  const semiMajorMeters = majorAxisMeters / 2;
  return isCircleInsidePolygon(center, semiMajorMeters, polygon);
}

/** Kiểm tra một tọa độ có thuộc elip khả đạt bằng tổng khoảng cách tới hai tiêu điểm, không thay bằng vòng bao lỏng hơn. */
export function isPointInsideReachabilityEllipse(
  point: GpsCoordinate,
  focus1: GpsCoordinate,
  focus2: GpsCoordinate | null,
  majorAxisMeters: number
): boolean {
  if (!Number.isFinite(majorAxisMeters) || majorAxisMeters < 0) return false;
  if (!focus2) return haversineDistance(point, focus1) <= majorAxisMeters + 0.05;
  return haversineDistance(point, focus1) + haversineDistance(point, focus2) <= majorAxisMeters + 0.05;
}

/** Trả bán kính bao tròn của elip để UI không hiển thị độ chắc chắn lớn hơn dữ liệu hình học. */
export function ellipseBoundingRadiusMeters(focus1: GpsCoordinate, focus2: GpsCoordinate, majorAxisMeters: number): number {
  const focusDistanceMeters = haversineDistance(focus1, focus2);
  return majorAxisMeters < focusDistanceMeters ? Number.POSITIVE_INFINITY : majorAxisMeters / 2;
}
