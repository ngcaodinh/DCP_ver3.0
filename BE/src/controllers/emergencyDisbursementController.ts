import type { Response } from 'express';
import { z } from 'zod';
import { CERF_LIFE_SAVING_CATEGORIES } from '../constants/cerfPolicy';
import type { AuthenticatedRequest } from '../middleware/authenticationMiddleware';
import {
  createEmergencyDisbursementRequest,
  registerEmergencyVendor,
  registerEmergencyVndmsAttestation
} from '../services/emergencyDisbursement.service';
import { submitEmergencyPostAuditEvidence } from '../services/emergencyPostAudit.service';
import { emergencyPostAuditSchema } from '../validators/emergencyPostAuditValidator';
import { sendErrorFromUnknown, sendErrorResponse, sendSuccessResponse } from '../utils/apiResponse';

const registerEmergencyVendorSchema = z.object({
  legalName: z.string().trim().min(1).max(200),
  taxIdentificationNumber: z.string().trim().min(1).max(50),
  bankCode: z.string().trim().min(1).max(30),
  bankAccountNumber: z.string().trim().min(1).max(80),
  accountHolderName: z.string().trim().min(1).max(200),
  vendorType: z.string().trim().min(1).max(100)
});

const createEmergencyDisbursementSchema = z.object({
  projectId: z.string().trim().min(1).max(120),
  vendorId: z.string().uuid(),
  amount: z.coerce.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  timeCriticalAt: z.coerce.date(),
  timeCriticalBasis: z.string().trim().min(1).max(2_000),
  category: z.enum(CERF_LIFE_SAVING_CATEGORIES),
  vndmsAttestationId: z.string().uuid(),
  gdacsFallbackReason: z.string().trim().min(20).max(2000).optional(),
  disasterFromAt: z.coerce.date().optional()
}).refine(value => Boolean(value.gdacsFallbackReason) === Boolean(value.disasterFromAt), { message: 'Ngoại lệ cần lý do và thời điểm bắt đầu thiên tai.' });

const registerEmergencyVndmsAttestationSchema = z.object({
  projectId: z.string().trim().min(1).max(120),
  publicationUrl: z.string().url().max(2_000),
  evidenceCid: z.string().trim().min(1).max(300)
});

/** Đăng ký vendor chỉ qua quản trị, giữ tài khoản ngân hàng ngoài input của hồ sơ CERF. */
export async function handleRegisterEmergencyVendor(request: AuthenticatedRequest, response: Response): Promise<void> {
  const parsedPayload = registerEmergencyVendorSchema.safeParse(request.body);
  if (!parsedPayload.success || !request.authenticatedUser) {
    sendErrorResponse(response, 400, 'Thông tin vendor không hợp lệ.', 'VALIDATION_ERROR');
    return;
  }
  try {
    const vendor = await registerEmergencyVendor({
      ...parsedPayload.data,
      verifiedBy: request.authenticatedUser.userId,
      verifiedAt: new Date()
    });
    sendSuccessResponse(response, 201, 'Đăng ký vendor khẩn cấp thành công.', { vendorId: vendor.vendorId, verifiedAt: vendor.verifiedAt });
  } catch (error) {
    sendErrorFromUnknown(response, error, 'Không thể đăng ký vendor khẩn cấp.');
  }
}

/** Regulatory ghi nhận công bố VNDMS bằng identity phiên đăng nhập, không tin actor ID do client tự khai. */
export async function handleRegisterEmergencyVndmsAttestation(request: AuthenticatedRequest, response: Response): Promise<void> {
  const parsedPayload = registerEmergencyVndmsAttestationSchema.safeParse(request.body);
  if (!parsedPayload.success || !request.authenticatedUser) {
    sendErrorResponse(response, 400, 'Thông tin chứng thực VNDMS không hợp lệ.', 'VALIDATION_ERROR');
    return;
  }
  try {
    const attestation = await registerEmergencyVndmsAttestation({
      ...parsedPayload.data,
      attachedBy: request.authenticatedUser.userId
    });
    sendSuccessResponse(response, 201, 'Đã chứng thực độc lập công bố VNDMS.', {
      attestationId: attestation.attestationId,
      projectId: attestation.projectId,
      attachedAt: attestation.attachedAt
    });
  } catch (error) {
    sendErrorFromUnknown(response, error, 'Không thể chứng thực công bố VNDMS.');
  }
}

/** Tạo hồ sơ CERF của tổ chức sau khi hệ thống kiểm tra cả bốn điều kiện bắt buộc. */
export async function handleCreateEmergencyDisbursement(request: AuthenticatedRequest, response: Response): Promise<void> {
  const parsedPayload = createEmergencyDisbursementSchema.safeParse(request.body);
  if (!parsedPayload.success || !request.authenticatedUser) {
    sendErrorResponse(response, 400, 'Hồ sơ giải ngân khẩn cấp không hợp lệ.', 'VALIDATION_ERROR');
    return;
  }
  try {
    const emergencyRequest = await createEmergencyDisbursementRequest({
      ...parsedPayload.data,
      createdBy: request.authenticatedUser.userId
    });
    sendSuccessResponse(response, 201, emergencyRequest.gdacsException ? 'Hồ sơ chờ Chair và hai Member ký ngoại lệ GDACS trước khi duyệt chi.' : 'Hồ sơ giải ngân khẩn cấp đã qua các cổng CERF và đang chờ ký.', {
      emergencyRequestId: emergencyRequest.emergencyRequestId,
      status: emergencyRequest.status,
      gdacsEvidence: emergencyRequest.gdacsEvidence,
      requiresGdacsException: Boolean(emergencyRequest.gdacsException)
    });
  } catch (error) {
    sendErrorFromUnknown(response, error, 'Không thể tạo hồ sơ giải ngân khẩn cấp.');
  }
}

/** Nhận chứng từ hậu kiểm từ tổ chức sở hữu hồ sơ mà không cho client tự đánh dấu mở khóa on-chain. */
export async function handleSubmitEmergencyPostAudit(request: AuthenticatedRequest, response: Response): Promise<void> {
  const parsedPayload = emergencyPostAuditSchema.safeParse(request.body);
  const emergencyRequestId = String(request.params.emergencyRequestId || '').trim();
  if (!parsedPayload.success || !request.authenticatedUser || !emergencyRequestId) {
    sendErrorResponse(response, 400, 'Dữ liệu hậu kiểm CERF không hợp lệ.', 'VALIDATION_ERROR');
    return;
  }
  try {
    const record = await submitEmergencyPostAuditEvidence({
      emergencyRequestId,
      organizationUserId: request.authenticatedUser.userId,
      ...parsedPayload.data
    });
    sendSuccessResponse(response, 200, 'Đã ghi nhận chứng từ hậu kiểm; quyết định mở khóa vẫn cần chữ ký on-chain hợp lệ.', {
      emergencyRequestId: record.emergencyRequestId,
      status: record.status,
      postAuditDeadline: record.postAuditDeadline
    });
  } catch (error) {
    sendErrorFromUnknown(response, error, 'Không thể nộp chứng từ hậu kiểm CERF.');
  }
}
