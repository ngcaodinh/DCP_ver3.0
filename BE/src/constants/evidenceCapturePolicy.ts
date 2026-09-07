/** Đọc số dương từ môi trường, dùng giá trị mặc định khi cấu hình không hợp lệ. */
export type PositioningSource = 'GNSS' | 'FUSED_UNKNOWN' | 'NETWORK_INFERRED' | 'NONE';

/** Mô tả một ràng buộc vị trí có thể mở rộng ở các giai đoạn bảo chứng sau. */
export interface EvidenceConstraint {
  kind: string;
  capturedAtMs: number;
  params: Record<string, unknown>;
  uncertaintyRadiusMeters: number;
}

export type ConstraintBundle = EvidenceConstraint[];

/** Cố định các mẫu định vị quanh lúc chụp để hậu kiểm có dữ liệu thực thay vì nội suy từ ảnh. */
export interface EvidenceSensorWindowFix {
  latitude: number;
  longitude: number;
  accuracyMeters: number;
  positioningSource: PositioningSource;
  recordedAtMs: number;
}

/** Đọc số dương từ môi trường, dùng giá trị mặc định khi cấu hình không hợp lệ. */
export function readPositiveNumber(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/** Các ngưỡng bảo mật dùng chung khi tiếp nhận ảnh chụp trực tiếp từ camera. */
export const EVIDENCE_CAPTURE_POLICY = {
  maxPhotos: 5,
  minPhotoBytes: 1024,
  maxPhotoBytes: 2 * 1024 * 1024,
  maxTotalBytes: 8 * 1024 * 1024,
  maxAccuracyMeters: readPositiveNumber('EVIDENCE_GPS_ACCURACY_THRESHOLD_METERS', 100),
  maxOverrideAccuracyMeters: 2_000,
  overrideUnlockDelayMs: 45 * 1000,
  maxClockSkewMs: 30 * 60 * 1000,
  maxPhotoAgeMs: 72 * 60 * 60 * 1000,
  maxPhotoAgeWithoutSessionMs: 60 * 60 * 1000,
  maxFuturePhotoAgeMs: 2 * 60 * 1000,
  maxGeolocationTimestampDeltaMs: 2 * 60 * 1000,
  gnssAccuracyThresholdMeters: readPositiveNumber('EVIDENCE_GNSS_ACCURACY_THRESHOLD_METERS', 50),
  networkInferredAccuracyThresholdMeters: readPositiveNumber('EVIDENCE_NETWORK_INFERRED_ACCURACY_THRESHOLD_METERS', 200),
  sensorWindowMs: 30 * 1000
} as const;
