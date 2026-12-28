import { getLogger } from '../config/logger';
import { runWithWorkerContext } from '../config/requestContext';

const logger = getLogger();

/**
 * Worker cũ chỉ còn là compatibility shim và tuyệt đối không ký hay broadcast giao dịch giải ngân.
 * Mục đích: mọi chữ ký mở dòng tiền phải do ví MetaMask của đúng người có thẩm quyền tạo ra.
 */
export async function runDisbursementOnChainSignerCycle(): Promise<void> {
  await runWithWorkerContext('retired-disbursement-onchain-signer', async () => {
    logger.warn('Worker ký giải ngân bằng khóa dịch vụ đã bị vô hiệu hóa vĩnh viễn. Dùng luồng chữ ký EIP-712 từ MetaMask và relayer chỉ trả gas.');
  });
}

/**
 * Giữ API khởi động cũ không gây side effect để deploy cũ không thể vô tình ký thay thành viên Ủy ban.
 */
export function startDisbursementOnChainSignerWorker(): void {
  void runDisbursementOnChainSignerCycle();
}

/**
 * Compatibility shim vì worker đã không còn giữ timer hoặc lease nào.
 */
export function stopDisbursementOnChainSignerWorker(): void {
  // Không có tài nguyên nền cần dọn dẹp sau khi loại bỏ worker ký thay.
}
