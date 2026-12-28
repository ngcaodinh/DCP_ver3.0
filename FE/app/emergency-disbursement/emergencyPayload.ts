import { Interface, getAddress, id, isAddress } from 'ethers';
import type { EmergencyDetail, EmergencySigningPayload, EmergencyTransaction } from './emergencyApi';

const APPROVAL_FIELDS = [
  ['requestId', 'uint256'], ['projectId', 'uint256'], ['amount', 'uint256'], ['vendorRef', 'bytes32'],
  ['drawnMember', 'address'], ['committeeEpoch', 'uint64'], ['nonce', 'uint256'], ['deadline', 'uint256']
] as const;
const CANCELLATION_FIELDS = [...APPROVAL_FIELDS.slice(0, 6), ['reasonHash', 'bytes32'], ...APPROVAL_FIELDS.slice(6)];
const RECOVERY_FIELDS = [...APPROVAL_FIELDS.slice(0, 5), ['approvalCommitteeEpoch', 'uint64'], ['recoveryCommitteeEpoch', 'uint64'], ['reasonHash', 'bytes32'], ...APPROVAL_FIELDS.slice(6)];
const GDACS_FIELDS = [['requestId', 'bytes32'], ['projectId', 'uint256'], ['amount', 'uint256'], ['vendorRef', 'bytes32'], ['evidenceHash', 'bytes32'], ['committeeEpoch', 'uint64'], ['nonce', 'uint256'], ['deadline', 'uint256']];
const TRANSACTION_ABI = new Interface([
  'function createEmergencyRequest(uint256,uint256,bytes32)', 'function drawMember(uint256)',
  'function rescheduleDraw(uint256)', 'function expireEmergencyRequest(uint256)',
  'function finalizeEmergencyRequest(uint256,uint256)',
  'function cancelApprovedEmergency(uint256,bytes32,(address signer,uint256 nonce,uint256 deadline,bytes signature),(address signer,uint256 nonce,uint256 deadline,bytes signature),(address signer,uint256 nonce,uint256 deadline,bytes signature))',
  'function recoverApprovedEmergency(uint256,bytes32,(address signer,uint256 nonce,uint256 deadline,bytes signature)[],(address signer,uint256 nonce,uint256 deadline,bytes signature))',
  'function approveEmergency(uint256,(address signer,uint256 nonce,uint256 deadline,bytes signature),(address signer,uint256 nonce,uint256 deadline,bytes signature),(address signer,uint256 nonce,uint256 deadline,bytes signature))'
]);
const METHODS: Record<string, string> = { CREATE: 'createEmergencyRequest', DRAW: 'drawMember', RESCHEDULE: 'rescheduleDraw', EXPIRE: 'expireEmergencyRequest', APPROVE: 'approveEmergency', FINALIZE: 'finalizeEmergencyRequest', CANCEL: 'cancelApprovedEmergency', RECOVER: 'recoverApprovedEmergency' };

/** Kiểm deployment so với hồ sơ đang hiển thị trước khi yêu cầu truy cập ví. */
function assertDeployment(chainId: number, address: string, detail: EmergencyDetail): void {
  if (chainId !== detail.deployment.chainId || !isAddress(address) || getAddress(address) !== getAddress(detail.deployment.vaultAddress)) throw new Error('Payload CERF không khớp mạng hoặc Vault của hồ sơ.');
}

/** Kiểm domain/schema ngoại lệ, mã hồ sơ, căn cứ và hạn trước khi mở ví Chair/Member. */
export function assertEmergencyGdacsPayload(payload: EmergencySigningPayload, detail: EmergencyDetail): void {
  assertDeployment(payload.domain.chainId, payload.domain.verifyingContract, detail);
  assertTimeCriticalWindow(detail);
  const evidence = detail.gdacsException;
  const fields = payload.types.GdacsException;
  if (!evidence || evidence.paused || detail.gdacsEvidence || !['PENDING_APPROVAL', 'APPROVED'].includes(detail.status) || detail.chain?.expired || detail.chain?.executed
    || payload.domain.name !== 'DcpCerfGdacsException' || payload.domain.version !== '1' || !isAddress(payload.signer)
    || Object.keys(payload.types).length !== 1 || fields?.length !== GDACS_FIELDS.length
    || GDACS_FIELDS.some(([name, type], index) => fields[index].name !== name || fields[index].type !== type)) throw new Error('Payload ngoại lệ GDACS không hợp lệ.');
  const expected = { requestId: id(detail.emergencyRequestId), projectId: detail.projectId, amount: String(detail.amount), vendorRef: detail.vendorRef,
    evidenceHash: evidence.evidenceHash, committeeEpoch: evidence.committeeEpoch };
  if (Object.keys(payload.value).length !== GDACS_FIELDS.length || Object.entries(expected).some(([key, value]) => String(payload.value[key]).toLowerCase() !== value.toLowerCase())) throw new Error('Ngoại lệ GDACS không khớp nội dung hồ sơ.');
  const deadline = Number(payload.value.deadline);
  if (!Number.isSafeInteger(deadline) || deadline <= Math.floor(Date.now() / 1000) || deadline > Math.floor(Date.now() / 1000) + 3600
    || deadline > Math.floor(new Date(detail.timeCriticalAt).getTime() / 1000) || !/^\d+$/.test(payload.value.nonce) || BigInt(payload.value.nonce) >= 2n ** 256n) throw new Error('Nonce hoặc hạn ký ngoại lệ không hợp lệ.');
}

/** Chỉ mở ví ký hủy khi hồ sơ đang giữ khóa trước chi và lý do khớp nội dung người dùng đang xem. */
export function assertEmergencyCancellationPayload(payload: EmergencySigningPayload, detail: EmergencyDetail): void {
  assertEmergencyReleasePayload(payload, detail, false);
}

/** Recovery cần đúng schema hai epoch và hồ sơ đã chuyển sang chờ đủ sáu ví. */
export function assertEmergencyRecoveryPayload(payload: EmergencySigningPayload, detail: EmergencyDetail): void {
  assertEmergencyReleasePayload(payload, detail, true);
}

/** Kiểm chung tuple hủy nhưng tách tuyệt đối schema và chế độ cancellation/recovery. */
function assertEmergencyReleasePayload(payload: EmergencySigningPayload, detail: EmergencyDetail, recovery: boolean): void {
  assertDeployment(payload.domain.chainId, payload.domain.verifyingContract, detail);
  const chain = detail.chain;
  const fields = payload.types[recovery ? 'EmergencyRecovery' : 'EmergencyCancellation'];
  const schema = recovery ? RECOVERY_FIELDS : CANCELLATION_FIELDS;
  if (!chain || !chain.approved || chain.executed || chain.expired || chain.payoutStartedAt || chain.payoutStatus !== 'NOT_STARTED'
    || !detail.cancellation || detail.cancellation.transactionHash || payload.domain.name !== 'EmergencyReserveVault' || payload.domain.version !== '1'
    || Boolean(detail.cancellation.recovery) !== recovery || detail.cancellation.recovery?.paused
    || !isAddress(payload.signer) || Object.keys(payload.types).length !== 1 || fields?.length !== schema.length
    || schema.some(([name, type], index) => fields[index].name !== name || fields[index].type !== type)) throw new Error('Hồ sơ hoặc payload không đủ điều kiện ký hủy.');
  const epochs: Record<string, string> = recovery ? { approvalCommitteeEpoch: chain.committeeEpoch, recoveryCommitteeEpoch: detail.cancellation.recovery!.committeeEpoch } : { committeeEpoch: chain.committeeEpoch };
  const expected = { requestId: chain.requestId, projectId: detail.projectId, amount: String(detail.amount), vendorRef: detail.vendorRef,
    drawnMember: chain.drawnMember, ...epochs, reasonHash: detail.cancellation.reasonHash };
  if (Object.keys(payload.value).length !== schema.length || Object.entries(expected).some(([key, value]) => String(payload.value[key]).toLowerCase() !== value.toLowerCase())) throw new Error('Payload hủy không khớp hồ sơ hoặc lý do đang xem.');
  const deadline = Number(payload.value.deadline);
  if (!Number.isSafeInteger(deadline) || deadline <= Math.floor(Date.now() / 1000) || deadline > Math.floor(Date.now() / 1000) + 3600
    || !/^\d+$/.test(payload.value.nonce) || BigInt(payload.value.nonce) >= 2n ** 256n) throw new Error('Nonce hoặc hạn ký hủy không hợp lệ.');
}

/** Chặn payload tạo/duyệt mới khi mốc cứu sinh không hợp lệ hoặc đã qua; không cản đối soát khoản đã chi. */
function assertTimeCriticalWindow(detail: EmergencyDetail): void {
  const deadline = new Date(detail.timeCriticalAt).getTime();
  if (!Number.isFinite(deadline) || deadline <= Date.now()) throw new Error('Mốc cứu sinh đã qua hoặc không hợp lệ. Vui lòng tải lại hồ sơ.');
}

/** Đối chiếu toàn bộ tuple và schema EIP-712; không ký domain/type tùy ý từ response. */
export function assertEmergencyApprovalPayload(payload: EmergencySigningPayload, detail: EmergencyDetail): void {
  assertDeployment(payload.domain.chainId, payload.domain.verifyingContract, detail);
  assertTimeCriticalWindow(detail);
  const chain = detail.chain;
  const fields = payload.types.EmergencyApproval;
  if (!chain || chain.approved || chain.executed || chain.expired || payload.domain.name !== 'EmergencyReserveVault' || payload.domain.version !== '1'
    || !isAddress(payload.signer) || Object.keys(payload.types).length !== 1 || fields?.length !== APPROVAL_FIELDS.length
    || APPROVAL_FIELDS.some(([name, type], index) => fields[index].name !== name || fields[index].type !== type)) throw new Error('Payload ký CERF không hợp lệ hoặc hồ sơ không còn mở ký.');
  const expected = { requestId: chain.requestId, projectId: detail.projectId, amount: String(detail.amount), vendorRef: detail.vendorRef, drawnMember: chain.drawnMember, committeeEpoch: chain.committeeEpoch };
  if (Object.entries(expected).some(([key, value]) => String(payload.value[key]).toLowerCase() !== value.toLowerCase())) throw new Error('Payload ký CERF không khớp nội dung hồ sơ đang xem.');
  const deadline = Number(payload.value.deadline);
  if (!Number.isSafeInteger(deadline) || deadline <= Math.floor(Date.now() / 1000) || deadline > Number(chain.memberResponseDeadline)
    || deadline > Math.floor(new Date(detail.timeCriticalAt).getTime() / 1000) || !/^\d+$/.test(payload.value.nonce) || BigInt(payload.value.nonce) >= 2n ** 256n) throw new Error('Nonce hoặc hạn ký CERF không hợp lệ.');
}

/** Chỉ gửi đúng hàm người dùng vừa chọn và đúng request; CREATE còn ràng buộc amount/vendor. */
export function assertEmergencyTransactionPayload(payload: EmergencyTransaction, detail: EmergencyDetail, action: string): void {
  assertDeployment(payload.chainId, payload.to, detail);
  if (action === 'CREATE' || action === 'APPROVE') assertTimeCriticalWindow(detail);
  if (payload.value !== '0') throw new Error('Giao dịch CERF không được gửi native token.');
  if (action === 'FINALIZE' && detail.chain?.finalizationSubmittedHash && !detail.chain.finalizedTransactionHash) {
    throw new Error('Đã gửi giao dịch chốt; hãy đối soát hash đang chờ, không ký thêm.');
  }
  const transaction = TRANSACTION_ABI.parseTransaction({ data: payload.data });
  if (!METHODS[action] || transaction?.name !== METHODS[action]) throw new Error('Giao dịch CERF không khớp thao tác vừa chọn.');
  if (action === 'CREATE') {
    if (detail.chain || String(transaction.args[0]) !== detail.projectId || String(transaction.args[1]) !== String(detail.amount) || String(transaction.args[2]).toLowerCase() !== detail.vendorRef.toLowerCase()) throw new Error('Giao dịch tạo CERF không khớp dự án, số tiền hoặc vendor.');
  } else if (!detail.chain || String(transaction.args[0]) !== detail.chain.requestId) throw new Error('Giao dịch CERF trỏ tới request khác.');
  if (['CANCEL', 'RECOVER'].includes(action) && (!detail.cancellation || detail.cancellation.transactionHash || !detail.chain?.approved || detail.chain.executed || detail.chain.expired
    || Boolean(detail.cancellation.recovery) !== (action === 'RECOVER') || detail.cancellation.recovery?.paused
    || detail.chain.payoutStartedAt || detail.chain.payoutStatus !== 'NOT_STARTED' || String(transaction.args[1]).toLowerCase() !== detail.cancellation.reasonHash.toLowerCase())) throw new Error('Giao dịch hủy không khớp lý do hoặc khoản chi đang đối soát.');
  if (action === 'RECOVER') {
    const committee = Array.from(transaction.args[2] as Array<{ signer: string; deadline: bigint }>);
    const regulatory = transaction.args[3] as { signer: string; deadline: bigint };
    if (committee.length !== 5 || new Set([...committee.map(item => item.signer.toLowerCase()), regulatory.signer.toLowerCase()]).size !== 6
      || [...committee, regulatory].some(item => item.deadline <= BigInt(Math.floor(Date.now() / 1000)))) throw new Error('Recovery cần đủ sáu ví độc lập với chữ ký còn hạn.');
  }
}
