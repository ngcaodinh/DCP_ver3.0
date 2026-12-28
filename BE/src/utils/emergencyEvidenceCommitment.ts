import { id } from 'ethers';
import type { EmergencyVendorRecord } from '../models/emergencyVendorModel';
import type { ProjectGeofenceRecord } from '../models/projectGeofenceModel';
import type { EmergencyDisbursementRecord } from '../models/emergencyDisbursementModel';

/** Cùng commitment vendor cho tạo hồ sơ, ngoại lệ GDACS và request on-chain. */
export function emergencyVendorCommitment(emergencyRequestId: string, vendor: EmergencyVendorRecord): string {
  return id(JSON.stringify(['DCP:CERF:V1', emergencyRequestId, vendor.vendorId, vendor.bankCode, vendor.bankAccountNumber, vendor.accountHolderName, vendor.taxIdentificationNumber]));
}

/** Giữ nguyên ranh giới và centroid đã trình người duyệt; thay geofence phải tạo hồ sơ mới. */
export function emergencyGeofenceCommitment(geofence: ProjectGeofenceRecord): string {
  return id(JSON.stringify(['DCP:CERF:GEOFENCE:V1', geofence.projectId, geofence.centroid.lat, geofence.centroid.lng, geofence.polygon.map(point => [point.lat, point.lng]), geofence.radiusMeters]));
}

/** Ràng buộc toàn bộ căn cứ ngoại lệ, danh mục cứu sinh và VNDMS vào một hash có thể ký bằng ví. */
export function emergencyGdacsEvidenceCommitment(record: EmergencyDisbursementRecord): string {
  const evidence = record.gdacsException;
  if (!evidence) throw new Error('Hồ sơ không có ngoại lệ GDACS.');
  return id(JSON.stringify(['DCP:CERF:GDACS:V1', record.emergencyRequestId, record.projectId, record.createdBy, record.amount,
    record.vendorId, evidence.vendorRef, record.category, record.timeCriticalAt.toISOString(), record.timeCriticalBasis,
    record.vndmsAttestationId, record.vndmsPublicationUrl, record.vndmsEvidenceCid, record.vndmsAttachedBy,
    evidence.reason, evidence.disasterFromAt.toISOString(), evidence.outageObservedAt.toISOString(), evidence.geofenceHash]));
}
