import type { Response } from 'express';
import { z } from 'zod';
import { listQfRounds } from '../models/qfRoundModel';
import { listQfSnapshots } from '../models/qfSnapshotModel';
import type { AuthenticatedRequest } from '../middleware/authenticationMiddleware';
import { sendErrorResponse, sendErrorFromUnknown, sendSuccessResponse } from '../utils/apiResponse';
import {
  closeQfRound,
  createDraftQfRound,
  isAllowedManualQfRoundTransition,
  openQfRound,
  settleQfRound
} from '../services/qfMatching.service';

const createQfRoundSchema = z.object({
  roundId: z.string().trim().min(1).max(120),
  name: z.string().trim().min(1).max(200),
  startAt: z.coerce.date(),
  endAt: z.coerce.date(),
  matchingPoolAmount: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
}).strict();

const qfRoundStatusSchema = z.object({
  status: z.enum(['OPEN', 'CLOSED'])
}).strict();

/** Công khai danh sách vòng đối ứng có phân trang để FE không cần biết trước roundId. */
export async function handleListQfRounds(request: AuthenticatedRequest, response: Response): Promise<void> {
  const page = z.coerce.number().int().min(1).max(10000).default(1).safeParse(request.query.page);
  if (!page.success) { sendErrorResponse(response, 400, 'Trang không hợp lệ.', 'VALIDATION_ERROR'); return; }
  try { sendSuccessResponse(response, 200, 'Đã lấy các vòng QF.', await listQfRounds(page.data)); }
  catch (error) { sendErrorFromUnknown(response, error, 'Không thể lấy các vòng QF.'); }
}

/** Tạo QF Round ở trạng thái DRAFT sau khi kiểm tra cửa sổ thời gian và dung lượng Matching Pool. */
export async function handleCreateQfRound(request: AuthenticatedRequest, response: Response): Promise<void> {
  const parsedPayload = createQfRoundSchema.safeParse(request.body);
  if (!parsedPayload.success) {
    sendErrorResponse(response, 400, 'Dữ liệu QF Round không hợp lệ.', 'VALIDATION_ERROR');
    return;
  }
  if (parsedPayload.data.startAt >= parsedPayload.data.endAt) {
    sendErrorResponse(response, 400, 'Thời điểm kết thúc Round phải sau thời điểm bắt đầu.', 'VALIDATION_ERROR');
    return;
  }
  try {
    const round = await createDraftQfRound(parsedPayload.data);
    sendSuccessResponse(response, 201, 'Tạo QF Round nháp thành công.', round);
  } catch (error) {
    sendErrorFromUnknown(response, error, 'Không thể tạo QF Round.');
  }
}

/** Chuyển Round DRAFT sang OPEN hoặc OPEN sang CLOSED, không cho client chạm trạng thái SETTLED. */
export async function handleTransitionQfRound(request: AuthenticatedRequest, response: Response): Promise<void> {
  const roundId = String(request.params.roundId || '').trim();
  const parsedPayload = qfRoundStatusSchema.safeParse(request.body);
  if (!roundId || !parsedPayload.success || !isAllowedManualQfRoundTransition(parsedPayload.data.status)) {
    sendErrorResponse(response, 400, 'Yêu cầu chuyển trạng thái QF Round không hợp lệ.', 'VALIDATION_ERROR');
    return;
  }
  try {
    const round = parsedPayload.data.status === 'OPEN'
      ? await openQfRound(roundId)
      : await closeQfRound(roundId);
    sendSuccessResponse(response, 200, 'Chuyển trạng thái QF Round thành công.', round);
  } catch (error) {
    sendErrorFromUnknown(response, error, 'Không thể chuyển trạng thái QF Round.');
  }
}

/** Chốt Matching Pool của Round CLOSED thành snapshot bất biến và công bố số tiền chưa phân bổ do trần 10%. */
export async function handleSettleQfRound(request: AuthenticatedRequest, response: Response): Promise<void> {
  const roundId = String(request.params.roundId || '').trim();
  if (!roundId) {
    sendErrorResponse(response, 400, 'roundId là bắt buộc.', 'VALIDATION_ERROR');
    return;
  }
  try {
    const result = await settleQfRound(roundId);
    sendSuccessResponse(response, 200, 'Chốt Matching Pool thành công.', {
      round: result.round,
      snapshots: result.snapshots,
      undistributedAmount: result.allocation.undistributedAmount
    });
  } catch (error) {
    sendErrorFromUnknown(response, error, 'Không thể chốt Matching Pool.');
  }
}

/** Trả snapshot công khai của Round để người dùng kiểm tra điểm QF, matching và phần bị trần cắt. */
export async function handleGetQfRoundSnapshots(request: AuthenticatedRequest, response: Response): Promise<void> {
  const roundId = String(request.params.roundId || '').trim();
  if (!roundId) {
    sendErrorResponse(response, 400, 'roundId là bắt buộc.', 'VALIDATION_ERROR');
    return;
  }
  try {
    const page = z.coerce.number().int().min(1).max(10000).default(1).safeParse(request.query.page);
    if (!page.success) { sendErrorResponse(response, 400, 'Trang không hợp lệ.', 'VALIDATION_ERROR'); return; }
    const result = await listQfSnapshots(roundId, page.data);
    sendSuccessResponse(response, 200, 'Lấy snapshot QF Round thành công.', { roundId, ...result });
  } catch (error) {
    sendErrorFromUnknown(response, error, 'Không thể lấy snapshot QF Round.');
  }
}
