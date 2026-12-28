import { Request, Response } from 'express';
import { z } from 'zod';
import {
  getUnifiedTimeline,
  groupTimelineByCorrelation,
  type TimelineEvent
} from '../services/unified-timeline.service';
import { getFoundationKycPublicStatus } from '../services/foundationKycStatus.service';
import { sendErrorFromUnknown, sendSuccessResponse } from '../utils/apiResponse';
import { countActiveAuditors, findUserById, findUsersByIds } from '../models/authModel';
import { findPendingActivationProjectsForPublicFromRepository, findProjectById } from '../repositories/projectRepository';
import { countProjectChallengesByProjectRoundFromRepository, findProjectChallengesFromRepository } from '../repositories/projectChallengeRepository';
import { findAuditorFieldReportByProjectIdFromRepository } from '../repositories/auditorFieldReportRepository';
import { getEmergencyVaultTransparencySnapshot } from '../services/emergencyVaultTransparency.service';

const emergencyVaultQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).optional().default(30)
});

/** Trả snapshot chỉ-đọc của kho ứng khẩn cấp để công chúng tự đối chiếu số dư, drawBlock và transaction hash. */
export async function handleGetEmergencyVaultTransparency(request: Request, response: Response): Promise<void> {
  const parsedQuery = emergencyVaultQuerySchema.safeParse(request.query);
  if (!parsedQuery.success) {
    response.status(400).json({
      success: false,
      message: 'Tham số truy vấn kho ứng khẩn cấp không hợp lệ.',
      errorCode: 'VALIDATION_ERROR',
      details: parsedQuery.error.issues.map(issue => ({ field: issue.path.join('.'), message: issue.message }))
    });
    return;
  }

  try {
    const snapshot = await getEmergencyVaultTransparencySnapshot(parsedQuery.data.limit);
    sendSuccessResponse(response, 200, 'Lấy dữ liệu công khai của kho ứng khẩn cấp thành công.', snapshot);
  } catch (error) {
    sendErrorFromUnknown(response, error, 'Không thể đọc dữ liệu on-chain của kho ứng khẩn cấp.');
  }
}

/** Trả danh sách niêm yết công khai mà không cấp quyền nhận quyên góp. */
export async function handleGetPendingActivationProjects(_request: Request, response: Response): Promise<void> {
  try {
    const [projects, activeAuditorCount] = await Promise.all([findPendingActivationProjectsForPublicFromRepository(50), countActiveAuditors()]);
    const [organizations, challengeCounts] = await Promise.all([
      findUsersByIds(projects.map(project => project.organizationId)),
      countProjectChallengesByProjectRoundFromRepository(projects.map(project => project.projectId))
    ]);
    const organizationById = new Map(organizations.map(organization => [organization.id, organization]));
    const challengeCountByProjectRound = new Map(challengeCounts.map(item => [`${item.projectId}:${item.round}`, item.count]));
    const publicProjects = projects.map(project => {
      const organization = organizationById.get(project.organizationId);
      return {
        projectId: project.projectId, name: project.name, description: project.description, goalAmount: project.goalAmount, deadline: project.deadline,
        organizationName: organization?.organizationName || organization?.fullName || 'Tổ chức chưa xác định', status: project.status,
        listedAt: project.listedAt || null, activationEligibleAt: project.activationEligibleAt || null, milestonePlan: project.milestonePlan || [],
        evidenceCids: project.evidenceCids, challengeCount: challengeCountByProjectRound.get(`${project.projectId}:${Math.max(1, project.listingRound || 1)}`) || 0
      };
    });
    sendSuccessResponse(response, 200, 'Lấy danh sách dự án đang niêm yết thành công.', {
      activeAuditorCount,
      projects: publicProjects
    });
  } catch (error) { sendErrorFromUnknown(response, error, 'Không thể lấy danh sách dự án đang niêm yết.'); }
}

/** Trả biên bản công khai với GPS và định danh auditor đã được loại bỏ. */
/** Trả chi tiết niêm yết mà vẫn ẩn định danh thật của auditor trước công chúng. */
export async function handleGetPendingActivationProjectDetail(request: Request, response: Response): Promise<void> {
  const projectId = String(request.params.projectId || '').trim();
  if (!projectId) { response.status(400).json({ success: false, message: 'projectId là bắt buộc.', errorCode: 'VALIDATION_ERROR', details: [] }); return; }
  try {
    const project = await findProjectById(projectId);
    if (!project || !['PENDING_ACTIVATION', 'DISPUTED'].includes(project.status)) { response.status(404).json({ success: false, message: 'Không tìm thấy dự án niêm yết.', errorCode: 'NOT_FOUND', details: [] }); return; }
    const [organization, challenges] = await Promise.all([
      findUserById(project.organizationId),
      findProjectChallengesFromRepository(project.projectId, Math.max(1, project.listingRound || 1))
    ]);
    sendSuccessResponse(response, 200, 'Lấy chi tiết dự án niêm yết thành công.', {
      projectId: project.projectId, name: project.name, description: project.description, goalAmount: project.goalAmount, deadline: project.deadline,
      organizationName: organization?.organizationName || organization?.fullName || 'Tổ chức chưa xác định', status: project.status,
      listedAt: project.listedAt || null, activationEligibleAt: project.activationEligibleAt || null, milestonePlan: project.milestonePlan || [],
      evidenceCids: project.evidenceCids, evidenceFiles: project.evidenceFiles,
      challenges: challenges.map(challenge => ({ challengerLabel: `Kiểm toán viên #${challenge.challengerUserId.slice(-6)}`, reason: challenge.reason, submittedAt: challenge.submittedAt }))
    });
  } catch (error) { sendErrorFromUnknown(response, error, 'Không thể lấy chi tiết dự án niêm yết.'); }
}

export async function handleGetPublicFieldReport(request: Request, response: Response): Promise<void> {
  const projectId = String(request.query.projectId || '').trim();
  if (!projectId) { response.status(400).json({ success: false, message: 'projectId là bắt buộc.', errorCode: 'VALIDATION_ERROR', details: [] }); return; }
  try {
    const report = await findAuditorFieldReportByProjectIdFromRepository(projectId);
    if (!report) { sendSuccessResponse(response, 200, 'Dự án chưa có biên bản hiện trường.', null); return; }
    sendSuccessResponse(response, 200, 'Lấy biên bản hiện trường thành công.', {
      auditorLabel: `Kiểm toán viên #${report.auditorUserId.slice(-6)}`,
      note: report.note,
      verifiedMilestoneIndexes: report.verifiedMilestoneIndexes,
      submittedAt: report.submittedAt,
      photos: report.photos.map(photo => ({ cid: photo.cid, fileName: photo.fileName, mimeType: photo.mimeType, hasGps: Boolean(photo.gps), capturedAt: photo.capturedAt }))
    });
  } catch (error) { sendErrorFromUnknown(response, error, 'Không thể lấy biên bản hiện trường.'); }
}

/**
 * Schema Zod cho query params của unified timeline endpoint.
 *
 * F9 — Threat model cho public endpoint:
 * Endpoint này là PUBLIC vì dữ liệu transaction và địa chỉ ví
 * KHÔNG được xem là PII nhạy cảm theo threat model hiện tại
 * (blockchain transactions are public by design).
 * Tuy nhiên, response vẫn bao gồm metadata nội bộ như payosOrderCode,
 * payosTransactionId, payosRecordId — có thể bị xem là nhạy cảm theo
 * một số threat model. Xem redactPayosMetadata để ẩn các trường này.
 *
 * TODO(threat-model): confirm with data owner which fields are public.
 */
const unifiedTimelineQuerySchema = z.object({
  projectId: z.string().optional(),
  walletAddress: z.string().regex(/^0x[a-fA-F0-9]{40}$/).optional(),
  startDate: z.string().datetime().optional(),
  endDate: z.string().datetime().optional(),
  pageSize: z.coerce.number().int().min(1).max(50).optional().default(50),
  cursor: z.string().optional(),
  redactPayosMetadata: z.coerce.boolean().optional().default(false)
});

/**
 * Hàm redact metadata nội bộ của PayOS từ TimelineEvent.
 * Mục đích: cho phép public endpoint trả về event mà không lộ metadata nội bộ
 * (payosOrderCode, payosTransactionId, payosRecordId) nếu threat model yêu cầu.
 *
 * TODO(threat-model): confirm with data owner before exposing full metadata publicly.
 */
function redactTimelineEvent(event: TimelineEvent): TimelineEvent {
  return {
    ...event,
    payosOrderCode: null
  };
}

function normalizePageSize(value: unknown, defaultValue: number, maxValue: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return defaultValue;
  return Math.min(maxValue, Math.max(1, Math.floor(parsed)));
}

function parseDateParam(value: unknown): string | undefined {
  if (!value || typeof value !== 'string') return undefined;
  const parsed = new Date(value);
  if (isNaN(parsed.getTime())) return undefined;
  return value;
}

/**
 * Xử lý GET /api/transparency/unified-timeline.
 *
 * Endpoint này là public vì dữ liệu transaction và địa chỉ ví
 * không được xem là PII nhạy cảm — chỉ là thông tin công khai trên blockchain.
 * Trả về unified timeline với cursor-based pagination.
 * Cache: Redis TTL 2 phút.
 *
 * Query params:
 * - projectId (optional): filter theo dự án
 * - walletAddress (optional): filter theo ví
 * - startDate (optional): ISO date string
 * - endDate (optional): ISO date string
 * - pageSize (optional): số bản ghi mỗi trang (default 50, max 50)
 * - cursor (optional): cursor cho trang tiếp theo
 *
 * Response:
 * - timeline: mảng event
 * - nextCursor: cursor cho trang tiếp theo (null nếu hết)
 * - cached: true nếu từ cache
 * - grouped: events đã group theo correlationId
 * - count: số lượng event trong response
 */
export async function handleGetUnifiedTimeline(
  request: Request,
  response: Response
): Promise<void> {
  // Validate query params với Zod schema
  const parseResult = unifiedTimelineQuerySchema.safeParse(request.query);

  if (!parseResult.success) {
    const errors = parseResult.error.errors.map(err => ({
      field: err.path.join('.'),
      message: err.message
    }));
    response.status(400).json({
      error: 'Validation failed',
      details: errors
    });
    return;
  }

  const {
    projectId,
    walletAddress,
    startDate,
    endDate,
    pageSize,
    cursor,
    redactPayosMetadata
  } = parseResult.data;

  const queryParams = {
    projectId:
      projectId && projectId.trim()
        ? projectId.trim()
        : undefined,
    walletAddress:
      walletAddress && walletAddress.trim()
        ? walletAddress.trim()
        : undefined,
    startDate: parseDateParam(startDate),
    endDate: parseDateParam(endDate)
  };

  const normalizedPageSize = normalizePageSize(pageSize, 50, 50);
  const safeCursor =
    cursor && cursor.trim() ? cursor.trim() : undefined;

  try {
    const result = await getUnifiedTimeline(
      queryParams,
      normalizedPageSize,
      safeCursor
    );

    const grouped = groupTimelineByCorrelation(result.timeline);

    // F9 fix: redact metadata nội bộ nếu client yêu cầu
    const safeTimeline = redactPayosMetadata
      ? result.timeline.map(redactTimelineEvent)
      : result.timeline;

    response.status(200).json({
      timeline: safeTimeline,
      nextCursor: result.nextCursor,
      cached: result.cached,
      grouped: Object.fromEntries(grouped),
      count: safeTimeline.length,
      fallbackMode: result.fallbackMode ?? false
    });
  } catch {
    response.status(500).json({
      error: 'Internal server error'
    });
  }
}

/** Xử lý GET status KYC FOUNDATION public và chỉ trả về ba trường đã được whitelist. */
export async function handleGetFoundationKycStatus(
  _request: Request,
  response: Response
): Promise<void> {
  try {
    const publicStatus = await getFoundationKycPublicStatus();
    sendSuccessResponse(response, 200, 'Lấy trạng thái KYC FOUNDATION thành công.', publicStatus);
  } catch (error) {
    sendErrorFromUnknown(response, error, 'Không thể tải trạng thái KYC FOUNDATION.');
  }
}
