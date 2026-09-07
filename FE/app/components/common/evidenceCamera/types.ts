export type PositioningSource = 'GNSS' | 'FUSED_UNKNOWN' | 'NETWORK_INFERRED' | 'NONE';

export interface ConstraintBundleItem { kind: string; capturedAtMs: number; params: Record<string, unknown>; uncertaintyRadiusMeters: number; }

export interface SensorWindowFix { latitude: number; longitude: number; accuracyMeters: number; positioningSource: PositioningSource; recordedAtMs: number; }

export interface CachedProjectGeofence { projectId: string; updatedAt: string; polygon: Array<{ lat: number; lng: number }>; centroid: { lat: number; lng: number }; }

export interface CapturedEvidencePhoto { localId: string; contentBase64: string; mimeType: 'image/jpeg'; fileName: string; previewObjectUrl: string; gps: { latitude: number; longitude: number } | null; accuracyMeters: number | null; positioningSource?: PositioningSource; fieldSessionId?: string | null; qrAnchorWindowId?: string | null; constraintBundle?: ConstraintBundleItem[]; sensorWindow?: SensorWindowFix[]; capturedAtClient: string; geolocationTimestamp: string; lowAccuracyOverride: boolean; overrideUnlockedAfterMs: number | null; lowAccuracyReason: string | null; }
export type GeolocationGateState = 'IDLE' | 'UNSUPPORTED' | 'PERMISSION_DENIED' | 'CAPTURE_ERROR' | 'ACQUIRING' | 'LOW_ACCURACY' | 'READY' | 'OVERRIDE_AVAILABLE';
