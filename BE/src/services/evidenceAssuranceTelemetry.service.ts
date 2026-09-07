import { EVIDENCE_ASSURANCE_POLICY, type AssuranceResult } from '../constants/evidenceAssurancePolicy';
import type { ConstraintBundle, PositioningSource } from '../constants/evidenceCapturePolicy';
import type { EvidencePhotoModule } from '../models/evidencePhotoRegistryModel';
import type { ProjectGeofenceRecord } from '../models/projectGeofenceModel';
import { upsertEvidenceAssuranceTelemetry } from '../models/evidenceAssuranceTelemetryModel';

/** Ghi lại đầy đủ đầu vào chấm mức chỉ khi shadow mode đang bật để phục vụ hiệu chuẩn, không ảnh hưởng kết quả upload. */
export async function recordEvidenceAssuranceTelemetry(input: {
  photoContentSha256: string;
  projectId?: string;
  module: EvidencePhotoModule;
  positioningSource: PositioningSource;
  accuracyMeters: number | null;
  fieldSessionId: string | null;
  isLowAccuracyOverride: boolean;
  constraintBundle: ConstraintBundle;
  geofence: ProjectGeofenceRecord | null;
  assurance: AssuranceResult;
}): Promise<void> {
  if (!EVIDENCE_ASSURANCE_POLICY.shadowMode) return;
  await upsertEvidenceAssuranceTelemetry({
    photoContentSha256: input.photoContentSha256,
    projectId: input.projectId || null,
    module: input.module,
    positioningSource: input.positioningSource,
    accuracyMeters: input.accuracyMeters,
    fieldSessionId: input.fieldSessionId,
    isLowAccuracyOverride: input.isLowAccuracyOverride,
    constraintBundle: input.constraintBundle,
    geofenceSnapshot: input.geofence ? {
      projectId: input.geofence.projectId,
      polygon: input.geofence.polygon,
      centroid: input.geofence.centroid,
      radiusMeters: input.geofence.radiusMeters,
      updatedAt: input.geofence.updatedAt.toISOString()
    } : null,
    assuranceLevel: input.assurance.assuranceLevel,
    assuranceConflict: input.assurance.conflict,
    uncertaintyRadiusMeters: input.assurance.uncertaintyRadiusMeters,
    createdAt: new Date()
  });
}
