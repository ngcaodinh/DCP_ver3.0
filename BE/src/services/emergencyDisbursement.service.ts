import { randomUUID } from 'node:crypto';
import { CERF_VENDOR_WHITELIST_WAIT_DAYS, type CerfLifeSavingCategory } from '../constants/cerfPolicy';
import { createEmergencyDisbursement, hasOverdueEmergencyPostAudit, markEmergencyDisbursementPaid, type EmergencyDisbursementRecord, type EmergencyGdacsException } from '../models/emergencyDisbursementModel';
import { createEmergencyVendor, findEmergencyVendorById, type EmergencyVendorRecord } from '../models/emergencyVendorModel';
import {
  createEmergencyVndmsAttestation,
  findEmergencyVndmsAttestationById,
  type EmergencyVndmsAttestationRecord
} from '../models/emergencyVndmsAttestationModel';
import { findGeofenceByProjectId } from '../models/projectGeofenceModel';
import { findProjectByProjectId } from '../models/projectModel';
import { findUserById } from '../models/authModel';
import { findActiveGdacsEvidenceForProject, type GdacsDisasterEvidence } from './gdacsDisaster.service';
import { ApplicationError } from '../utils/applicationError';
import { calculateCerfPostAuditDeadline, ensureCerfTimeCriticalWindow } from '../utils/cerfPolicy';
import { ensureEmergencyBudget } from './emergencyChain.service';
import { ensureEmergencyGdacsQuorum } from './emergencyGdacsException.service';
import { emergencyGeofenceCommitment, emergencyVendorCommitment } from '../utils/emergencyEvidenceCommitment';

const VNDMS_AUTHORITY_HOSTNAMES = new Set(['vndms.dmc.gov.vn', 'vndms.gov.vn', 'phongchongthientai.mard.gov.vn']);

/** Kiểm tra vendor đã qua thời gian chờ trước thiên tai để không thể thêm tài khoản mới ngay lúc rút tiền. */
export function isEmergencyVendorEligible(vendor: EmergencyVendorRecord, now: Date = new Date()): boolean {
  const eligibleAt = vendor.verifiedAt.getTime() + CERF_VENDOR_WHITELIST_WAIT_DAYS * 24 * 60 * 60 * 1000;
  return vendor.isActive && eligibleAt <= now.getTime();
}

/** Bắt buộc vendor được thẩm định trước lúc thiên tai bắt đầu; thiếu mốc sự kiện thì không đủ bằng chứng chi. */
export function ensureEmergencyVendorPredatesDisaster(vendor: EmergencyVendorRecord, fromAt: Date | undefined): void {
  if (!fromAt || !Number.isFinite(fromAt.getTime()) || !Number.isFinite(vendor.verifiedAt.getTime()) || vendor.verifiedAt >= fromAt) {
    throw new ApplicationError('Nhà cung cấp phải được thẩm định trước thời điểm bắt đầu thiên tai.', 409, 'VENDOR_INELIGIBLE');
  }
}

/** Xác minh lại đúng sự kiện đã chọn và geofence hiện tại trước khi phát khoản chi mới, không áp dụng cho đối soát khoản đã chi. */
export async function ensureEmergencyDisasterEligibility(record: EmergencyDisbursementRecord): Promise<void> {
  const [project, geofence, vendor] = await Promise.all([
    findProjectByProjectId(record.projectId), findGeofenceByProjectId(record.projectId), findEmergencyVendorById(record.vendorId)
  ]);
  if (!project || project.status !== 'ACTIVE' || project.organizationId !== record.createdBy || !geofence) throw new ApplicationError('Dự án không còn đủ điều kiện CERF.', 409, 'PROJECT_NOT_ACTIVE');
  if (!vendor || !isEmergencyVendorEligible(vendor)) throw new ApplicationError('Nhà cung cấp không còn đủ điều kiện nhận tiền.', 409, 'VENDOR_INELIGIBLE');
  ensureEmergencyVendorPredatesDisaster(vendor, record.gdacsEvidence?.fromAt || record.gdacsException?.disasterFromAt);
  let current: GdacsDisasterEvidence | null;
  try {
    current = await findActiveGdacsEvidenceForProject(geofence.centroid, new Date(), fetch, record.gdacsEvidence || undefined);
  } catch (error) {
    if (!(error instanceof ApplicationError) || error.errorCode !== 'GDACS_UNAVAILABLE' || !record.gdacsException) throw error;
    await ensureEmergencyGdacsQuorum(record);
    return;
  }
  if (!current) throw new ApplicationError('Sự kiện GDACS của hồ sơ không còn hiệu lực hoặc không phủ vùng dự án.', 409, 'CONFLICT');
  ensureEmergencyVendorPredatesDisaster(vendor, current.fromAt);
  if (record.gdacsException) await ensureEmergencyGdacsQuorum(record);
}

/** Kiểm tra URL công bố VNDMS thuộc đúng cơ quan nhà nước thay vì chỉ là liên kết bất kỳ do người tạo tự đưa. */
function ensureVndmsPublicationUrl(publicationUrl: string): void {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(publicationUrl);
  } catch {
    throw new ApplicationError('Liên kết công bố VNDMS không hợp lệ.', 400, 'VALIDATION_ERROR');
  }
  if (parsedUrl.protocol !== 'https:' || parsedUrl.username || parsedUrl.password || parsedUrl.port
    || !VNDMS_AUTHORITY_HOSTNAMES.has(parsedUrl.hostname.toLowerCase())) {
    throw new ApplicationError('Công bố thiên tai phải thuộc nguồn VNDMS hoặc cơ quan phòng chống thiên tai Việt Nam.', 400, 'VALIDATION_ERROR');
  }
}

/** Thêm vendor whitelist bằng tài khoản quản trị; dữ liệu tài khoản chỉ được đọc lại từ collection này khi PayOS chuyển tiền. */
export async function registerEmergencyVendor(payload: Omit<EmergencyVendorRecord, 'vendorId' | 'createdAt' | 'updatedAt' | 'isActive'>): Promise<EmergencyVendorRecord> {
  return createEmergencyVendor({
    ...payload,
    vendorId: randomUUID(),
    isActive: true
  });
}

/** Tạo chứng thực từ Regulatory hiện hành và độc lập; retry cùng người/nội dung giữ mã chứng thực ban đầu. */
export async function registerEmergencyVndmsAttestation(payload: {
  projectId: string;
  publicationUrl: string;
  evidenceCid: string;
  attachedBy: string;
}): Promise<EmergencyVndmsAttestationRecord> {
  ensureVndmsPublicationUrl(payload.publicationUrl);
  const [project, user] = await Promise.all([findProjectByProjectId(payload.projectId), findUserById(payload.attachedBy)]);
  if (!user || user.role !== 'regulatory' || user.accountStatus !== 'ACTIVE' || user.isSybil) throw new ApplicationError('Chỉ Cơ quan giám sát đang hoạt động được chứng thực VNDMS.', 403, 'FORBIDDEN');
  if (!project) throw new ApplicationError('Không tìm thấy dự án để đính kèm công bố VNDMS.', 404, 'PROJECT_NOT_FOUND');
  if (project.organizationId === payload.attachedBy) throw new ApplicationError('Người chứng thực VNDMS phải độc lập với tổ chức dự án.', 403, 'FORBIDDEN');
  try {
    return await createEmergencyVndmsAttestation({
      projectId: payload.projectId,
      publicationUrl: new URL(payload.publicationUrl.trim()).toString(),
      evidenceCid: payload.evidenceCid.trim(),
      attachedBy: payload.attachedBy,
      attachedAt: new Date()
    });
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 11000) throw new ApplicationError('Công bố này đã được người khác chứng thực cho dự án. Hãy dùng mã chứng thực hiện có.', 409, 'DUPLICATE_SUBMISSION');
    throw error;
  }
}

/** Tạo hồ sơ CERF fail-closed khi thiếu bất kỳ điều kiện: thời hạn, danh mục, VNDMS, GDACS/geofence hoặc vendor. */
export async function createEmergencyDisbursementRequest(payload: {
  projectId: string;
  createdBy: string;
  vendorId: string;
  amount: number;
  timeCriticalAt: Date;
  timeCriticalBasis: string;
  category: CerfLifeSavingCategory;
  vndmsAttestationId: string;
  gdacsFallbackReason?: string;
  disasterFromAt?: Date;
}): Promise<EmergencyDisbursementRecord> {
  if (!Number.isSafeInteger(payload.amount) || payload.amount <= 0 || !payload.timeCriticalBasis.trim()) {
    throw new ApplicationError('Hồ sơ CERF có số tiền hoặc cơ sở Time-Critical không hợp lệ.', 400, 'VALIDATION_ERROR');
  }
  ensureCerfTimeCriticalWindow(payload.timeCriticalAt);

  const [project, geofence, vendor, vndmsAttestation] = await Promise.all([
    findProjectByProjectId(payload.projectId),
    findGeofenceByProjectId(payload.projectId),
    findEmergencyVendorById(payload.vendorId),
    findEmergencyVndmsAttestationById(payload.vndmsAttestationId)
  ]);
  if (!project) throw new ApplicationError('Không tìm thấy dự án.', 404, 'PROJECT_NOT_FOUND');
  if (project.organizationId !== payload.createdBy) throw new ApplicationError('Không có quyền tạo hồ sơ khẩn cấp cho dự án này.', 403, 'FORBIDDEN');
  if (await hasOverdueEmergencyPostAudit(payload.createdBy)) throw new ApplicationError('Tổ chức cần nộp chứng từ CERF đã quá hạn trước khi tạo hồ sơ khẩn cấp mới.', 409, 'POST_AUDIT_OVERDUE');
  if (project.status !== 'ACTIVE') throw new ApplicationError('Chỉ dự án đang hoạt động được tạo hồ sơ CERF.', 409, 'PROJECT_NOT_ACTIVE');
  if (!geofence) throw new ApplicationError('Dự án chưa có geofence để kiểm chứng vùng thiên tai.', 409, 'CONFLICT');
  if (!vendor || !isEmergencyVendorEligible(vendor)) {
    throw new ApplicationError('Nhà cung cấp chưa được whitelist đủ thời gian hoặc đã bị vô hiệu hoá.', 409, 'CONFLICT');
  }
  if (!vndmsAttestation || vndmsAttestation.projectId !== payload.projectId || vndmsAttestation.attachedBy === payload.createdBy) {
    throw new ApplicationError('Công bố VNDMS chưa được Regulatory chứng thực độc lập cho đúng dự án.', 409, 'CONFLICT');
  }
  ensureVndmsPublicationUrl(vndmsAttestation.publicationUrl);

  const emergencyRequestId = randomUUID();
  let gdacsEvidence: GdacsDisasterEvidence | null = null;
  let gdacsException: EmergencyGdacsException | null = null;
  try { gdacsEvidence = await findActiveGdacsEvidenceForProject(geofence.centroid); }
  catch (error) {
    // Chỉ lỗi nguồn do adapter nhận diện mới mở đề nghị; lỗi khác hoặc ngoài vùng không được bỏ qua.
    if (!(error instanceof ApplicationError) || error.errorCode !== 'GDACS_UNAVAILABLE' || !payload.gdacsFallbackReason || !payload.disasterFromAt) throw error;
    if (payload.gdacsFallbackReason.trim().length < 20 || payload.gdacsFallbackReason.trim().length > 2000
      || !Number.isFinite(payload.disasterFromAt.getTime()) || payload.disasterFromAt > new Date()) throw new ApplicationError('Lý do ngoại lệ hoặc thời điểm bắt đầu thiên tai không hợp lệ.', 400, 'VALIDATION_ERROR');
    const regulatory = await findUserById(vndmsAttestation.attachedBy);
    if (!regulatory || regulatory.role !== 'regulatory' || regulatory.accountStatus !== 'ACTIVE' || regulatory.isSybil) throw new ApplicationError('Cần chứng thực VNDMS từ Regulatory đang hoạt động.', 409, 'CONFLICT');
    gdacsException = { reason: payload.gdacsFallbackReason.trim(), disasterFromAt: payload.disasterFromAt, outageObservedAt: new Date(),
      geofenceHash: emergencyGeofenceCommitment(geofence), vendorRef: emergencyVendorCommitment(emergencyRequestId, vendor) };
  }
  if (!gdacsEvidence && !gdacsException) {
    throw new ApplicationError('Không tìm thấy sự kiện GDACS đang hiệu lực phủ vùng dự án.', 409, 'CONFLICT');
  }
  ensureEmergencyVendorPredatesDisaster(vendor, gdacsEvidence?.fromAt || gdacsException?.disasterFromAt);
  // Đọc số dư sau các cổng chứng từ; thiếu RPC không được biến thành chấp thuận giải ngân.
  await ensureEmergencyBudget(payload.projectId, payload.amount);
  // GDACS/RPC có thể trả chậm đến sau mốc cứu sinh; kiểm lại trước khi lưu hồ sơ mới.
  ensureCerfTimeCriticalWindow(payload.timeCriticalAt);
  const { gdacsFallbackReason: _fallbackReason, disasterFromAt: _disasterFromAt, ...requestPayload } = payload;
  try {
    return await createEmergencyDisbursement({
      emergencyRequestId,
      ...requestPayload,
      timeCriticalBasis: payload.timeCriticalBasis.trim(),
      vndmsPublicationUrl: vndmsAttestation.publicationUrl,
      vndmsEvidenceCid: vndmsAttestation.evidenceCid,
      vndmsAttachedBy: vndmsAttestation.attachedBy,
      gdacsEvidence,
      ...(gdacsException ? { gdacsException } : {}),
      status: 'PENDING_APPROVAL',
      postAuditDeadline: null,
      paidAt: null,
      postAuditEvidenceCids: []
    });
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 11000) throw new ApplicationError('Chứng thực VNDMS đã được dùng cho một hồ sơ CERF. Kiểm tra danh sách hồ sơ trước khi tạo lại.', 409, 'DUPLICATE_SUBMISSION');
    throw error;
  }
}

/** Ghi dấu event chi tiền thành công và tạo hạn hậu kiểm 14 ngày từ chính thời điểm chi. */
export async function recordEmergencyDisbursementPaid(emergencyRequestId: string, paidAt: Date): Promise<EmergencyDisbursementRecord | null> {
  return markEmergencyDisbursementPaid(
    emergencyRequestId,
    paidAt,
    calculateCerfPostAuditDeadline(paidAt)
  );
}
