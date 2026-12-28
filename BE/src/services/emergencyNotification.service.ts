import { id, isAddress, ZeroAddress } from 'ethers';
import { findUsersByRole } from '../models/authModel';
import { findEmergencyDisbursementById } from '../models/emergencyDisbursementModel';
import { updateEmergencyExecution, type EmergencyExecutionRecord } from '../models/emergencyExecutionModel';
import { ensureEmergencyChainUnpaused, getEmergencyChainContext, readEmergencyChainRequest } from './emergencyChain.service';
import { assertEmergencyChainBinding } from './emergencyWorkflow.service';
import { createUserNotification, findNotificationById } from './notificationService';

/** Gửi ba link opaque sau khi bốc được xác nhận; không gửi cho ba Ủy viên không được chọn. */
export async function notifyEmergencySigners(execution: EmergencyExecutionRecord): Promise<void> {
  await updateEmergencyExecution(execution.emergencyRequestId, {});
  const record = await findEmergencyDisbursementById(execution.emergencyRequestId);
  if (!record || record.timeCriticalAt <= new Date()) return;
  const context = await getEmergencyChainContext();
  const request = await readEmergencyChainRequest(context, execution.onChainRequestId);
  assertEmergencyChainBinding(context, execution, request, record);
  if (request.approved || request.executed || request.expired || request.drawnMember === ZeroAddress || request.memberResponseDeadline <= BigInt(Math.floor(Date.now() / 1000))) return;
  await ensureEmergencyChainUnpaused(context);
  const [users, seats, epoch] = await Promise.all([findUsersByRole(['executive_chair', 'executive_member', 'regulatory']), context.governance.getSeats(), context.governance.committeeEpoch()]);
  if (BigInt(epoch) !== request.committeeEpoch) return;
  const eligibleUsers = users.filter(user => user.accountStatus === 'ACTIVE' && !user.isSybil && isAddress(user.governanceWalletAddress || ''));
  const addresses = Array.from(seats[0] as string[], address => address.toLowerCase());
  const chairAddress = addresses.find((_, index) => BigInt(seats[1][index]) === 1n);
  const chairs = eligibleUsers.filter(user => user.role === 'executive_chair' && user.governanceWalletAddress?.toLowerCase() === chairAddress);
  const members = eligibleUsers.filter(user => user.role === 'executive_member' && user.governanceWalletAddress?.toLowerCase() === request.drawnMember.toLowerCase());
  const memberIndex = addresses.indexOf(request.drawnMember.toLowerCase());
  if (chairs.length !== 1 || members.length !== 1 || memberIndex < 0 || BigInt(seats[1][memberIndex]) !== 2n) throw new Error('CERF chưa ánh xạ duy nhất hai ghế Ủy ban hiện hành.');
  const [chair] = chairs;
  const [member] = members;
  const candidates = eligibleUsers.filter(user => user.role === 'regulatory' && user.governanceWalletAddress && !addresses.includes(user.governanceWalletAddress.toLowerCase())).sort((a, b) => a.id.localeCompare(b.id));
  let regulatory = null;
  for (const candidate of candidates) {
    // Chỉ chọn một người giám sát có role thật; dừng ở người hợp lệ đầu tiên theo thứ tự ổn định.
    if (await context.vault.hasRole(id('REGULATORY_APPROVER_ROLE'), candidate.governanceWalletAddress)) { regulatory = candidate; break; }
  }
  if (!regulatory || new Set([chair.id, member.id, regulatory.id]).size !== 3) throw new Error('CERF chưa ánh xạ đủ ba ví vào tài khoản đang hoạt động.');
  const drawKey = id([request.committeeEpoch, request.drawBlock, chair.id, member.id, regulatory.id].join(':'));
  if (execution.notifiedDrawKey === drawKey) {
    // Bản cũ ghi khóa ngay khi enqueue; đối chiếu delivery để không bỏ sót email chưa gửi.
    const existing = await Promise.all([chair, member, regulatory].map(user => findNotificationById(`CERF-SIGN:${record.emergencyRequestId}:${drawKey}:${user.id}`)));
    if (existing.every(notification => notification && notification.channels.every(channel => ['SENT', 'SKIPPED'].includes(notification.deliveryStatus[channel])))) return;
  }
  if (process.env.NODE_ENV === 'production' && !process.env.FRONTEND_URL) throw new Error('Thiếu FRONTEND_URL cho email CERF.');
  const origin = new URL(process.env.FRONTEND_URL || 'http://localhost:3000');
  if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password || (process.env.NODE_ENV === 'production' && origin.protocol !== 'https:')) throw new Error('FRONTEND_URL không hợp lệ cho email CERF.');
  const actionUrl = new URL(`/emergency-disbursement?requestId=${encodeURIComponent(record.emergencyRequestId)}`, origin).toString();
  const expiresAt = new Date(Math.min(record.timeCriticalAt.getTime(), Number(request.memberResponseDeadline) * 1000)).toISOString();
  const notifications = await Promise.all([chair, member, regulatory].map(user => createUserNotification({
    userId: user.id, notificationType: 'CERF_SIGNATURE_REQUIRED', priority: 'CRITICAL', channels: ['IN_APP', 'EMAIL'],
    title: 'CERF: cần chữ ký cứu trợ khẩn cấp', content: 'Bạn được yêu cầu kiểm tra hồ sơ cứu trợ và ký phê duyệt bằng ví MetaMask đã liên kết.',
    metadata: { actionUrl, emergencyRequestId: record.emergencyRequestId, expiresAt },
    deduplicationKey: `CERF-SIGN:${record.emergencyRequestId}:${drawKey}:${user.id}`
  })));
  // Queue nhận job chưa phải email đã gửi; giữ polling để phục hồi lỗi enqueue/retry.
  if (notifications.every(notification => notification && notification.channels.every(channel => ['SENT', 'SKIPPED'].includes(notification.deliveryStatus[channel])))) {
    await updateEmergencyExecution(record.emergencyRequestId, { notifiedDrawKey: drawKey });
  }
}
