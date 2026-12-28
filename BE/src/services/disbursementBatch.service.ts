import { Contract, JsonRpcProvider, ZeroAddress, isAddress } from 'ethers';
import { DISBURSEMENT_BASIS_POINTS, FIRST_BATCH_MAX_RAISED_BPS } from '../constants/disbursementBatchPolicy';
import { getCompletedDisbursementSummaryByProjectId } from '../models/disbursementModel';
import { findDisbursementFieldVerification, claimDisbursementFieldVerification } from '../models/disbursementFieldVerificationModel';
import { createDisbursementCreationIntent, type DisbursementCreationIntent, type DisbursementCreationIntentPayload } from '../models/disbursementCreationIntentModel';
import { commitEvidencePhotoReservations } from './evidencePhotoReservation.service';
import { ApplicationError } from '../utils/applicationError';
import { runMongoTransaction } from '../utils/mongoTransaction';

export interface DisbursementBatchEligibility { batchIndex: number; fieldVerificationId: string | null }

/** Đọc tổng quyên góp thô từ đúng chain; không dùng số dư sau khoản giữ lại hoặc dữ liệu cache. */
export async function readRawProjectDonations(projectId: string): Promise<bigint> {
  const rpcUrl = process.env.BLOCKCHAIN_RPC_URL?.trim();
  const address = process.env.DONATION_RANKING_CONTRACT_ADDRESS?.trim() || process.env.DONATION_RANKING_ADDRESS?.trim() || '';
  const expectedChainId = Number(process.env.BLOCKCHAIN_CHAIN_ID);
  if (!rpcUrl || !isAddress(address) || address === ZeroAddress || !Number.isSafeInteger(expectedChainId) || expectedChainId <= 0) {
    throw new ApplicationError('Thiếu cấu hình đọc tổng quyên góp theo đợt.', 503, 'BLOCKCHAIN_UNAVAILABLE');
  }
  if (!/^[1-9]\d*$/.test(projectId)) throw new ApplicationError('Dự án chưa có định danh on-chain hợp lệ.', 409, 'PROJECT_NOT_ON_CHAIN');
  const provider = new JsonRpcProvider(rpcUrl);
  try {
    if ((await provider.getNetwork()).chainId !== BigInt(expectedChainId)) throw new ApplicationError('RPC không đúng chain đã cấu hình.', 503, 'CHAIN_MISMATCH');
    const ranking = new Contract(address, ['function getProjectSnapshot(uint256) view returns (bool exists,uint8 projectStatus,uint256 totalDonationAmount,uint256 donorCount,uint256 donationTransactionCount)'], provider);
    const snapshot = await ranking.getProjectSnapshot(BigInt(projectId));
    if (!snapshot.exists) throw new ApplicationError('Không tìm thấy dự án trên chain.', 409, 'PROJECT_NOT_ON_CHAIN');
    return BigInt(snapshot.totalDonationAmount);
  } finally {
    provider.destroy();
  }
}

/** Chặn đợt đầu vượt 25% raised và đợt sau thiếu biên bản chưa dùng trước mọi side effect. */
export async function ensureDisbursementBatchEligible(projectId: string, amount: number): Promise<DisbursementBatchEligibility> {
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new ApplicationError('Số tiền giải ngân không hợp lệ.', 400, 'VALIDATION_ERROR');
  const { completedCount } = await getCompletedDisbursementSummaryByProjectId(projectId);
  const batchIndex = completedCount + 1;
  if (batchIndex === 1) {
    const raised = await readRawProjectDonations(projectId);
    if (BigInt(amount) * BigInt(DISBURSEMENT_BASIS_POINTS) > raised * BigInt(FIRST_BATCH_MAX_RAISED_BPS)) {
      throw new ApplicationError('Đợt đầu tiên tối đa 25% tổng tiền đã gọi vốn.', 409, 'FIRST_BATCH_CAP_EXCEEDED');
    }
    return { batchIndex, fieldVerificationId: null };
  }
  const verification = await findDisbursementFieldVerification(projectId, batchIndex);
  if (!verification || verification.consumedByDisbursementRequestId !== null) {
    throw new ApplicationError('Đợt này cần Kiểm toán viên xác nhận thực địa trước khi tạo yêu cầu.', 409, 'FIELD_VERIFICATION_REQUIRED');
  }
  return { batchIndex, fieldVerificationId: verification.verificationId };
}

/** Ghi intent và chiếm biên bản nguyên tử; timeout RPC không được tự nhả biên bản để chi lần hai. */
export async function createVerifiedDisbursementIntent(payload: DisbursementCreationIntentPayload): Promise<DisbursementCreationIntent> {
  return runMongoTransaction(async session => {
    await commitEvidencePhotoReservations(payload.evidencePhotos, payload.organizationId, session);
    const intent = await createDisbursementCreationIntent(payload, session);
    if (payload.fieldVerificationId && !await claimDisbursementFieldVerification(payload.fieldVerificationId, intent.intentId, session)) {
      throw new ApplicationError('Biên bản đã được một yêu cầu khác sử dụng.', 409, 'FIELD_VERIFICATION_REQUIRED');
    }
    return intent;
  }, true);
}
