import type { Request, Response } from 'express';
import { z } from 'zod';
import { DisbursementMongoModel } from '../models/disbursementModel';
import { DisbursementQueueExceptionModel, DisbursementQueueBypassModel } from '../models/disbursementQueueExceptionModel';
import { sendErrorFromUnknown, sendSuccessResponse } from '../utils/apiResponse';
import { ApplicationError } from '../utils/applicationError';

const pageSchema = z.coerce.number().int().min(1).max(10_000).default(1);
const PAGE_SIZE = 25;

/** Công khai thành phần điểm và ngoại lệ, chỉ chọn metadata cần thiết thay vì ảnh/ngân hàng/chữ ký. */
export async function handleGetDisbursementQueueTransparency(request: Request, response: Response): Promise<void> {
  try {
    const page = pageSchema.safeParse(request.query.page);
    const exceptionPage = pageSchema.safeParse(request.query.exceptionPage);
    if (!page.success || !exceptionPage.success) throw new ApplicationError('Trang không hợp lệ.', 400, 'VALIDATION_ERROR');
    const [queue, exceptions] = await Promise.all([
      DisbursementMongoModel.find({ status: 'PENDING' }, { _id: 0, requestId: 1, projectId: 1, amount: 1, batchIndex: 1, createdAt: 1, priorityQfTrust: 1, priorityQfRoundId: 1, priorityQfNormalized: 1, priorityMilestoneReadiness: 1, priorityAging: 1, priorityRank: 1, priorityComputedAt: 1, priorityVotingOpenedAt: 1 })
        .sort({ priorityRank: -1, createdAt: 1, requestId: 1 }).skip((page.data - 1) * PAGE_SIZE).limit(PAGE_SIZE + 1).lean().exec(),
      DisbursementQueueExceptionModel.find({}, { _id: 0, exceptionId: 1, requestId: 1, actorUserId: 1, actorRole: 1, reason: 1, month: 1, createdAt: 1, bypassedCount: 1 })
        .sort({ createdAt: -1, exceptionId: 1 }).skip((exceptionPage.data - 1) * PAGE_SIZE).limit(PAGE_SIZE + 1).lean().exec()
    ]);
    response.setHeader('Cache-Control', 'no-store');
    sendSuccessResponse(response, 200, 'Đã lấy hàng đợi ưu tiên công khai.', { queue: queue.slice(0, PAGE_SIZE), exceptions: exceptions.slice(0, PAGE_SIZE), hasMore: queue.length > PAGE_SIZE, hasMoreExceptions: exceptions.length > PAGE_SIZE });
  } catch (error) { sendErrorFromUnknown(response, error, 'Không thể lấy hàng đợi công khai.'); }
}

/** Phân trang đầy đủ các hồ sơ bị vượt của một ngoại lệ, không cắt mất bằng chứng ở hàng đợi lớn. */
export async function handleGetDisbursementQueueBypasses(request: Request, response: Response): Promise<void> {
  try {
    const id = z.string().uuid().safeParse(request.params.exceptionId);
    const page = pageSchema.safeParse(request.query.page);
    if (!id.success || !page.success) throw new ApplicationError('Tham số không hợp lệ.', 400, 'VALIDATION_ERROR');
    const items = await DisbursementQueueBypassModel.find({ exceptionId: id.data }, { _id: 0, requestId: 1, priorityRank: 1 }).sort({ requestId: 1 }).skip((page.data - 1) * PAGE_SIZE).limit(PAGE_SIZE + 1).lean().exec();
    sendSuccessResponse(response, 200, 'Đã lấy các hồ sơ bị vượt.', { items: items.slice(0, PAGE_SIZE), hasMore: items.length > PAGE_SIZE });
  } catch (error) { sendErrorFromUnknown(response, error, 'Không thể lấy dấu vết ngoại lệ.'); }
}
