import type { Request, Response } from 'express';
import { getPublicTreasuryReconciliationSnapshot } from '../services/treasuryReconciliationSnapshot.service';
import { sendErrorFromUnknown, sendSuccessResponse } from '../utils/apiResponse';

/** Chỉ đọc read model đã làm sạch; khách public không kích hoạt RPC hoặc truy vấn ngân hàng. */
export async function handleGetTreasuryReconciliation(_request: Request, response: Response): Promise<void> {
  response.setHeader('Cache-Control', 'no-store');
  try { sendSuccessResponse(response, 200, 'Trạng thái đối soát nguồn tiền.', await getPublicTreasuryReconciliationSnapshot()); }
  catch (error) { sendErrorFromUnknown(response, error, 'Không thể tải trạng thái đối soát nguồn tiền.'); }
}
