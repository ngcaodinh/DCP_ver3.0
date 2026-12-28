import { getAddress, id, isAddress } from 'ethers';
import { findUsersByRole } from '../models/authModel';
import { findEmergencyExecution } from '../models/emergencyExecutionModel';
import { findEmergencyPostAuditsForEscalation, markEmergencyPostAuditCleared, markEmergencyPostAuditNotified,
  openEmergencyPostAuditEscalation, touchEmergencyPostAuditCheck, type EmergencyDisbursementRecord } from '../models/emergencyDisbursementModel';
import { getLogger } from '../config/logger';
import { ApplicationError } from '../utils/applicationError';
import { getEmergencyChainContext, type EmergencyChainContext, type EmergencyChainRequest } from './emergencyChain.service';
import { assertEmergencyChainBinding } from './emergencyWorkflow.service';
import { createUserNotification } from './notificationService';

/** Lưu thông báo trong ứng dụng cho đúng năm ghế hiện hành; ghế mới nhận vụ còn mở ở lượt sau. */
async function notifyPostAuditCommittee(record: EmergencyDisbursementRecord, context: EmergencyChainContext): Promise<void> {
  const [seats, users] = await Promise.all([context.governance.getSeats(), findUsersByRole(['executive_chair', 'executive_member'])]);
  const addresses = Array.from(seats[0] as string[], address => getAddress(address));
  const roles = Array.from(seats[1] as bigint[], Number);
  if (addresses.length !== 5 || new Set(addresses).size !== 5 || roles.filter(role => role === 1).length !== 1 || roles.filter(role => role === 2).length !== 4) {
    throw new ApplicationError('Ủy ban chưa đủ năm ghế để nhận vụ hậu kiểm.', 409, 'CONFLICT');
  }
  const recipients = addresses.map((address, index) => {
    const candidates = users.filter(user => user.accountStatus === 'ACTIVE' && !user.isSybil
      && user.role === (roles[index] === 1 ? 'executive_chair' : 'executive_member')
      && isAddress(user.governanceWalletAddress || '') && getAddress(user.governanceWalletAddress!) === address);
    if (candidates.length !== 1) throw new ApplicationError('Ghế hậu kiểm chưa ánh xạ duy nhất với tài khoản hợp lệ.', 409, 'CONFLICT');
    return candidates[0];
  });
  if (new Set(recipients.map(user => user.id)).size !== 5) throw new ApplicationError('Danh tính năm ghế hậu kiểm bị trùng.', 409, 'CONFLICT');
  const notifiedKey = id(recipients.map(user => user.id).sort().join(':'));
  if (record.postAuditNotifiedKey === notifiedKey) return;
  // Ghi trong ứng dụng bằng luồng directInsert hiện hữu; không phụ thuộc SMTP/Redis hoặc phát chữ ký tự động.
  const notifications = await Promise.all(recipients.map(user => createUserNotification({ userId: user.id, notificationType: 'CERF_POST_AUDIT_OVERDUE',
    title: 'Hậu kiểm CERF quá hạn', content: 'Hồ sơ cần Ủy ban xem xét theo Luồng 4. Gỡ khóa chứng từ cần đủ 5/5 chữ ký.',
    channels: ['IN_APP'], priority: 'CRITICAL', directInsert: true,
    metadata: { emergencyRequestId: record.emergencyRequestId, kind: 'CERF_POST_AUDIT_OVERDUE' },
    deduplicationKey: `CERF-POST-AUDIT:${record.emergencyRequestId}:${user.id}`
  })));
  if (notifications.some(notification => !notification)) throw new Error('Chưa lưu đủ thông báo hậu kiểm CERF.');
  await markEmergencyPostAuditNotified(record.emergencyRequestId, notifiedKey);
}

/** Đối chiếu cùng một block đã xác nhận trước khi mở/đóng vụ; chỉ đọc chain, không gửi giao dịch. */
export async function reconcileEmergencyPostAudit(record: EmergencyDisbursementRecord): Promise<void> {
  await touchEmergencyPostAuditCheck(record.emergencyRequestId);
  const execution = await findEmergencyExecution(record.emergencyRequestId);
  if (!execution?.finalizedTransactionHash || execution.evidenceLockId == null || !/^\d+$/.test(execution.evidenceLockId) || execution.payoutStatus !== 'SUCCESS') return;
  const context = await getEmergencyChainContext();
  const blockTag = Math.max(0, await context.provider.getBlockNumber() - context.confirmations + 1);
  const [block, request, lock, executorAddress] = await Promise.all([
    context.provider.getBlock(blockTag), context.vault.getRequest(execution.onChainRequestId, { blockTag }) as Promise<EmergencyChainRequest>,
    context.executor.getEvidenceLock(record.projectId, execution.evidenceLockId, { blockTag }), context.executor.getAddress()
  ]);
  assertEmergencyChainBinding(context, execution, request, record);
  if (!block || !request.executed || BigInt(lock.amount) !== BigInt(record.amount)
    || !record.postAuditDeadline || BigInt(lock.deadline) * 1000n !== BigInt(record.postAuditDeadline.getTime())) {
    throw new ApplicationError('Khóa hậu kiểm không khớp khoản CERF đã chi.', 409, 'CHAIN_BINDING_MISMATCH');
  }
  if (record.postAuditEscalation && (record.postAuditEscalation.chainId !== context.chainId
    || record.postAuditEscalation.executorAddress.toLowerCase() !== executorAddress.toLowerCase()
    || record.postAuditEscalation.lockId !== execution.evidenceLockId)) {
    throw new ApplicationError('Vụ hậu kiểm không khớp triển khai hiện hành.', 409, 'CHAIN_BINDING_MISMATCH');
  }
  if (lock.cleared) {
    await markEmergencyPostAuditCleared(record.emergencyRequestId, new Date(block.timestamp * 1000));
    return;
  }
  if (BigInt(block.timestamp) <= BigInt(lock.deadline)) return;
  const updated = await openEmergencyPostAuditEscalation(record.emergencyRequestId, {
    openedAt: new Date(), observedBlock: blockTag, chainId: context.chainId, executorAddress: executorAddress.toLowerCase(), lockId: execution.evidenceLockId
  });
  if (!updated?.postAuditEscalation || updated.postAuditClearedAt) return;
  if (updated.postAuditEscalation.chainId !== context.chainId || updated.postAuditEscalation.executorAddress.toLowerCase() !== executorAddress.toLowerCase()
    || updated.postAuditEscalation.lockId !== execution.evidenceLockId) throw new ApplicationError('Vụ hậu kiểm vừa được gắn với khóa khác.', 409, 'CHAIN_BINDING_MISMATCH');
  await notifyPostAuditCommittee(updated, context);
}

/** Quét có giới hạn và cô lập lỗi từng hồ sơ để tiếp tục chuyển các vụ khác tới Ủy ban. */
export async function reconcileEmergencyPostAudits(): Promise<void> {
  const records = await findEmergencyPostAuditsForEscalation(new Date());
  for (const record of records) {
    try { await reconcileEmergencyPostAudit(record); }
    catch { getLogger().warn('Chưa đối soát được hậu kiểm CERF quá hạn.', { emergencyRequestId: record.emergencyRequestId }); }
  }
}
