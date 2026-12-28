'use client';

import { useState, type ReactElement } from 'react';
import { ChallengeEvidenceGallery } from '../components/governance/ChallengeEvidenceGallery';
import { OperatingFeeSummaryPanel } from '../components/governance/OperatingFeeSummaryPanel';
import { EmergencyPostAuditForm } from './EmergencyPostAuditForm';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { emergencyApi, emergencyErrorMessage, emergencyStatusLabels, sendEmergencyTransaction, signEmergencyApproval, signEmergencyCancellation, signEmergencyGdacsException, signEmergencyRecovery, type EmergencyDetail, type EmergencySigningPayload, type EmergencyTransaction } from './emergencyApi';

const signerLabels: Record<string, string> = { CHAIR: 'Chủ tịch', MEMBER: 'Ủy viên', REGULATORY: 'Cơ quan giám sát' };
const signatureRoles: Partial<Record<string, string>> = { executive_chair: 'CHAIR', executive_member: 'MEMBER', regulatory: 'REGULATORY' };
const payoutLabels: Record<string, string> = { NOT_STARTED: 'Chưa chi trả', PROCESSING: 'Đang đối soát', SUCCESS: 'Đã chuyển tiền', FAILED: 'Lỗi chi trả · đang đối soát' };
const FIELD_CLASS = 'mt-2 w-full min-w-0 rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-sm outline-none focus:border-emerald-500 focus:ring-4 focus:ring-emerald-50';
const BUTTON_CLASS = 'min-h-11 rounded-xl border border-emerald-200 px-4 py-2 text-sm font-medium text-[#0e7c6b] hover:bg-emerald-50 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200 disabled:cursor-not-allowed disabled:opacity-40';
const PRIMARY_BUTTON_CLASS = 'min-h-11 rounded-xl bg-[#0e7c6b] px-4 py-2 text-sm font-medium text-white hover:bg-[#0a5c50] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200 disabled:cursor-not-allowed disabled:opacity-40';
const SUMMARY_CLASS = 'min-h-11 cursor-pointer rounded-lg py-2 text-sm text-slate-600 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200';

/** Hiển thị hồ sơ và thao tác ký/đối soát; hash được giữ lại để không phải gửi lại giao dịch khi xác nhận chậm. */
export function EmergencyDetailPanel({ requestId, userId }: { requestId: string; userId: string }): ReactElement {
  const queryClient = useQueryClient();
  const [transactionHash, setTransactionHash] = useState('');
  const [stage, setStage] = useState('CREATE');
  const [notice, setNotice] = useState('');
  const [cancellationReason, setCancellationReason] = useState('');
  const detail = useQuery({ queryKey: ['cerf', userId, requestId], queryFn: () => emergencyApi<EmergencyDetail>(`/${requestId}`), refetchInterval: 15_000 });
  const mutation = useMutation({
    retry: false,
    mutationFn: async ({ action }: { action: string }) => {
      setNotice('');
      if (!detail.data) throw new Error('Cần tải hồ sơ trước khi thao tác.');
      if (action === 'SIGN_GDACS') {
        const payload = await emergencyApi<EmergencySigningPayload>(`/${requestId}/gdacs-exception/signing-payload`, {});
        const signed = await signEmergencyGdacsException(payload, detail.data);
        await emergencyApi(`/${requestId}/gdacs-exception/signatures`, signed);
        setNotice('Đã ghi nhận chữ ký ngoại lệ GDACS.');
      } else if (action === 'START_CANCEL') {
        await emergencyApi(`/${requestId}/cancellation`, { reason: cancellationReason.trim() });
        setNotice('Đã giữ khoản chi. Cần ba ví đã phê duyệt ký hủy.');
      } else if (action === 'START_RECOVERY') {
        await emergencyApi(`/${requestId}/recovery`, {});
        setNotice('Đã chuyển sang khôi phục bằng 5/5 Ủy ban và Regulatory.');
      } else if (action === 'SIGN_RECOVERY') {
        const payload = await emergencyApi<EmergencySigningPayload>(`/${requestId}/recovery/signing-payload`, {});
        const signed = await signEmergencyRecovery(payload, detail.data);
        await emergencyApi(`/${requestId}/recovery/signatures`, signed);
        setNotice('Đã ghi nhận chữ ký khôi phục.');
      } else if (action === 'SIGN_CANCEL') {
        const payload = await emergencyApi<EmergencySigningPayload>(`/${requestId}/cancellation/signing-payload`, {});
        const signed = await signEmergencyCancellation(payload, detail.data);
        await emergencyApi(`/${requestId}/cancellation/signatures`, signed);
        setNotice('Đã ghi nhận chữ ký hủy.');
      } else if (action === 'SIGN') {
        const payload = await emergencyApi<EmergencySigningPayload>(`/${requestId}/signing-payload`, {});
        const signed = await signEmergencyApproval(payload, detail.data);
        await emergencyApi(`/${requestId}/signatures`, signed);
        setNotice('Đã ghi nhận chữ ký.');
      } else if (action === 'CONFIRM') {
        await emergencyApi(`/${requestId}/confirm`, { stage, transactionHash });
        setNotice('Đã xác nhận giao dịch.');
        setTransactionHash('');
      } else {
        const payload = await emergencyApi<EmergencyTransaction>(`/${requestId}/transaction`, { action });
        if (transactionHash) throw new Error('Cần xác nhận giao dịch đã gửi trước khi gửi giao dịch tiếp theo.');
        const hash = await sendEmergencyTransaction(payload, detail.data, action);
        setTransactionHash(hash);
        setStage(action);
        setNotice('Đã gửi giao dịch. Chờ đủ xác nhận rồi bấm “Xác nhận giao dịch”; không gửi lại.');
      }
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['cerf'] }),
    onError: () => { void queryClient.invalidateQueries({ queryKey: ['cerf'] }); }
  });
  /** Nút thao tác dùng chung khóa pending để người dùng không gửi hai yêu cầu cùng lúc. */
  function actionButton(action: string, label: string, disabled = false): ReactElement {
    const primary = ['CREATE', 'SIGN', 'APPROVE', 'FINALIZE', 'CONFIRM'].includes(action);
    return <button type="button" className={primary ? PRIMARY_BUTTON_CLASS : BUTTON_CLASS} disabled={disabled || mutation.isPending || detail.isError || (!!transactionHash && !['CONFIRM', 'SIGN'].includes(action))} onClick={() => mutation.mutate({ action })}>{mutation.isPending && mutation.variables?.action === action ? 'Đang xử lý…' : label}</button>;
  }
  if (detail.isPending) return <div className="h-40 animate-pulse rounded-xl bg-slate-100" aria-label="Đang tải hồ sơ" />;
  const loadError = detail.isError && <div className="rounded-xl border border-red-100 bg-red-50 p-4">
    <p role="alert" className="text-sm text-red-700">{emergencyErrorMessage(detail.error)}</p>
    <button type="button" className={`${BUTTON_CLASS} mt-3`} disabled={detail.isFetching} onClick={() => void detail.refetch()}>{detail.isFetching ? 'Đang tải lại…' : 'Thử lại'}</button>
  </div>;
  // Lỗi mạng được giữ bản đọc cũ; lỗi quyền hoặc hồ sơ đã mất phải ẩn dữ liệu đã lưu.
  const unavailable = detail.error && 'statusCode' in detail.error && [401, 403, 404].includes(Number(detail.error.statusCode));
  if (!detail.data || unavailable) return <section aria-label="Chi tiết hồ sơ CERF">{loadError}</section>;
  const record = detail.data;
  const chain = record.chain;
  const pendingFinalizationHash = !chain?.finalizedTransactionHash ? chain?.finalizationSubmittedHash : null;
  const hasDrawnMember = Boolean(chain && chain.drawnMember !== '0x0000000000000000000000000000000000000000');
  const responseExpired = Boolean(chain && hasDrawnMember && Number(chain.memberResponseDeadline) * 1000 <= Date.now());
  const isOpen = Boolean(chain && !chain.approved && !chain.executed && !chain.expired);
  const signatureRole = signatureRoles[record.role];
  const hasAllSignatures = ['CHAIR', 'MEMBER', 'REGULATORY'].every(role => chain?.signedRoles.includes(role));
  const gdacsReady = !record.gdacsException || (!record.gdacsException.paused && record.gdacsException.chairSigned && record.gdacsException.memberSigners.length >= 2);
  return <section className="space-y-4 min-w-0 rounded-2xl border border-emerald-900/10 bg-white shadow-sm p-4 sm:p-5">
    <h2 className="text-xl font-semibold">Hồ sơ dự án {record.projectId}</h2>
    {loadError}
    {record.postAuditEscalation && !record.postAuditClearedAt && <section aria-label="Hậu kiểm quá hạn" className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-slate-800"><h3 className="font-semibold">Hậu kiểm quá hạn · chờ Ủy ban</h3><p className="mt-1">Dự án còn khóa chứng từ. Cần đủ 5/5 chữ ký để duyệt và gỡ khóa.</p><a href={`/project-controls?projectId=${encodeURIComponent(record.projectId)}`} className="mt-2 inline-flex min-h-11 items-center rounded-lg px-2 font-medium text-[#0e7c6b] underline focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200">Xem quyết định của Ủy ban</a></section>}
    {record.postAuditClearedAt && <p role="status" className="rounded-xl bg-emerald-50 p-3 text-sm text-[#0e7c6b]">Đã xác nhận gỡ khóa chứng từ hậu kiểm.</p>}
    <dl className="grid gap-2 text-sm sm:grid-cols-2">
      <div><dt>Số tiền</dt><dd className="font-semibold">{record.amount.toLocaleString('vi-VN')} VNĐ</dd></div>
      <div><dt>Trạng thái</dt><dd>{chain?.expired ? 'Đã đóng hồ sơ' : emergencyStatusLabels[record.status] || 'Đang cập nhật'}</dd></div>
      <div><dt>Mốc cứu sinh</dt><dd>{new Date(record.timeCriticalAt).toLocaleString('vi-VN')}</dd></div>
      {record.postAuditDeadline && <div><dt>Hạn hậu kiểm</dt><dd>{new Date(record.postAuditDeadline).toLocaleString('vi-VN')}</dd></div>}
      {chain?.evidenceLockId != null && <div><dt>Mã khóa chứng từ</dt><dd className="break-all font-mono">{chain.evidenceLockId}</dd>{(!record.postAuditEscalation || record.postAuditClearedAt) && <dd><a href={`/project-controls?projectId=${encodeURIComponent(record.projectId)}`} className="inline-flex min-h-11 items-center text-[#0e7c6b] underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500">Xem quyết định hậu kiểm</a></dd>}</div>}
    </dl>
    {((record.isOwner && record.role === 'organizations') || record.role === 'admin') && <OperatingFeeSummaryPanel requestId={requestId} userId={userId} />}
    <section aria-label="Căn cứ cứu trợ" className="space-y-1 border-t border-slate-100 pt-4">
      <h3 className="text-sm font-semibold text-slate-700">Căn cứ cứu trợ</h3>
      <p className="whitespace-pre-wrap break-words text-sm text-slate-600">{record.timeCriticalBasis}</p>
      <div className="flex flex-wrap gap-x-4 text-sm">
        <a className="inline-flex min-h-11 items-center rounded-lg text-[#0e7c6b] underline focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200" href={record.vndmsPublicationUrl} target="_blank" rel="noopener noreferrer">Công bố VNDMS<span className="sr-only"> (mở tab mới)</span></a>
        {record.gdacsEvidence && <a className="inline-flex min-h-11 items-center rounded-lg text-[#0e7c6b] underline focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200" href={`https://www.gdacs.org/report.aspx?eventtype=${encodeURIComponent(record.gdacsEvidence.eventType)}&eventid=${encodeURIComponent(record.gdacsEvidence.eventId)}`} target="_blank" rel="noopener noreferrer">Bản tin GDACS<span className="sr-only"> (mở tab mới)</span></a>}
      </div>
      {record.gdacsException && <div className="space-y-2 rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm">
        <h4 className="font-semibold">{gdacsReady ? 'Đã đủ chữ ký ngoại lệ GDACS' : 'Chờ ký ngoại lệ GDACS'}</h4>
        <p className="whitespace-pre-wrap break-words">{record.gdacsException.reason}</p>
        <p>Thiên tai bắt đầu: {new Date(record.gdacsException.disasterFromAt).toLocaleString('vi-VN')}</p>
        <p>Chair {record.gdacsException.chairSigned ? 'đã ký' : 'chưa ký'} · {record.gdacsException.memberSigners.length}/2 Member cần thiết.</p>
        <p className="text-slate-600">Ngoại lệ chỉ thay kiểm chứng GDACS lúc lỗi nguồn. Khoản chi vẫn cần ba chữ ký CERF.</p>
        {record.gdacsException.paused && <p role="status">Ủy ban đang tạm dừng ký ngoại lệ.</p>}
        {['executive_chair', 'executive_member'].includes(record.role) && ['PENDING_APPROVAL', 'APPROVED'].includes(record.status) && !chain?.expired && !chain?.executed && actionButton('SIGN_GDACS', 'Ký ngoại lệ GDACS bằng MetaMask', record.gdacsException.paused)}
      </div>}
    </section>
    {chain && <div className="space-y-2 rounded-xl bg-slate-50 p-3 text-sm">
      <p className="font-semibold text-slate-700">Đã ký: {chain.signedRoles.map(role => signerLabels[role] || role).join(', ') || 'Chưa có'}</p>
      <p>Chi trả: {payoutLabels[chain.payoutStatus] || 'Đang cập nhật'}</p>
      {chain.payoutStatus === 'SUCCESS' && !chain.finalizedTransactionHash && !['PAID', 'POST_AUDIT_SUBMITTED'].includes(record.status) && <p role="status" className="text-[#0e7c6b]">{chain.executed ? 'Đã chốt on-chain · đang đồng bộ hồ sơ.' : 'Đã chuyển tiền · đang chờ chốt on-chain.'}</p>}
      {pendingFinalizationHash && <details><summary className={SUMMARY_CLASS}>Giao dịch chốt đang đối soát</summary>
        <p className="break-all font-mono text-xs text-slate-600">{pendingFinalizationHash}</p>
        {record.role === 'admin' && <button type="button" className={`${BUTTON_CLASS} mt-2`} disabled={mutation.isPending || detail.isError || Boolean(transactionHash && transactionHash !== pendingFinalizationHash)} onClick={() => { setStage('FINALIZE'); setTransactionHash(pendingFinalizationHash); }}>Dùng mã này để đối soát</button>}
      </details>}
      {['PROCESSING', 'FAILED'].includes(chain.payoutStatus) && <p>Đang kiểm tra kết quả ngân hàng. Không tạo lệnh chuyển tiền thay thế.</p>}
      {isOpen && hasDrawnMember && <p>{responseExpired ? 'Đã hết thời gian ký. Mở phần khôi phục để kiểm tra lượt bốc tiếp theo.' : `Hạn ký: ${new Date(Number(chain.memberResponseDeadline) * 1000).toLocaleString('vi-VN')}`}</p>}
      <details className="text-slate-500"><summary className={SUMMARY_CLASS}>Thông tin đối chiếu</summary><dl className="mt-3 space-y-1 break-all text-xs"><dt>Mã hồ sơ</dt><dd className="font-mono">{record.emergencyRequestId}</dd><dt>Mạng · Mã yêu cầu</dt><dd>{chain.chainId} · {chain.requestId}</dd><dt>Ví Ủy viên được chọn</dt><dd className="font-mono">{chain.drawnMember === '0x0000000000000000000000000000000000000000' ? 'Chưa bốc thăm' : chain.drawnMember}</dd></dl></details>
    </div>}
    <div className="flex flex-wrap gap-2">
      {!chain && record.role === 'admin' && actionButton('CREATE', 'Đưa hồ sơ lên Vault', !gdacsReady)}
      {isOpen && chain && <>
        {!hasDrawnMember && actionButton('DRAW', 'Bốc Ủy viên')}
        {hasDrawnMember && !responseExpired && signatureRole && !chain.signedRoles.includes(signatureRole) && actionButton('SIGN', 'Ký phê duyệt bằng MetaMask', !gdacsReady)}
        {hasDrawnMember && !responseExpired && hasAllSignatures && actionButton('APPROVE', 'Gửi ba chữ ký lên chuỗi', !gdacsReady)}
      </>}
      {chain?.approved && !chain.executed && !chain.expired && record.role === 'admin' && actionButton('FINALIZE', 'Chốt khoản chi đã đối soát', chain.payoutStatus !== 'SUCCESS' || Boolean(pendingFinalizationHash))}
    </div>
    {notice && <p role="status" className="rounded-xl bg-emerald-50 p-3 text-sm text-[#0e7c6b]">{notice}</p>}
    {mutation.isError && <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-700">{emergencyErrorMessage(mutation.error)}</p>}
    {chain?.approved && !chain.executed && !chain.expired && (record.role === 'admin' || record.cancellation) && <details open={Boolean(record.cancellation)}>
      <summary className={SUMMARY_CLASS}>Hủy khoản chưa chi</summary>
      <div className="space-y-3 rounded-xl border border-slate-200 p-3 text-sm">
        {chain.payoutStartedAt || chain.payoutStatus !== 'NOT_STARTED' ? <p>Khoản chi đang đối soát ngân hàng. Chưa đủ điều kiện hủy.</p> : record.cancellation ? <>
          <p className="whitespace-pre-wrap break-words">{record.cancellation.reason}</p>
          {record.cancellation.recovery ? <>
            <p>Khôi phục: {record.cancellation.recovery.committeeSigners.length}/5 thành viên · Regulatory {record.cancellation.recovery.regulatorySigned ? 'đã ký' : 'chưa ký'}.</p>
            <p className="text-slate-600">Cần đủ năm ghế hiện tại và Regulatory độc lập. Thay đổi nhiệm kỳ phải ký lại.</p>
            {record.cancellation.recovery.paused && <p role="status">Ủy ban đang tạm dừng khôi phục.</p>}
            <div className="flex flex-wrap gap-2">
              {signatureRole && actionButton('SIGN_RECOVERY', 'Ký khôi phục bằng MetaMask', record.cancellation.recovery.paused)}
              {record.role === 'admin' && actionButton('RECOVER', 'Gửi giao dịch khôi phục', record.cancellation.recovery.paused || record.cancellation.recovery.committeeSigners.length !== 5 || !record.cancellation.recovery.regulatorySigned)}
            </div>
          </> : <>
          <p>Đã ký hủy: {record.cancellation.signedRoles.map(role => signerLabels[role] || role).join(', ') || 'Chưa có'}</p>
          <p className="text-slate-600">Khoản chi đang được giữ. Cần ba ví đã duyệt ký hủy để giải phóng hạn mức.</p>
          <div className="flex flex-wrap gap-2">
            {signatureRole && actionButton('SIGN_CANCEL', record.cancellation.signedRoles.includes(signatureRole) ? 'Ký lại yêu cầu hủy' : 'Ký hủy bằng MetaMask')}
            {record.role === 'admin' && actionButton('CANCEL', 'Gửi giao dịch hủy', !['CHAIR', 'MEMBER', 'REGULATORY'].every(role => record.cancellation?.signedRoles.includes(role)))}
          </div>
          {record.role === 'admin' && <details><summary className={SUMMARY_CLASS}>Không thể dùng đủ ba ví cũ</summary><p className="mb-2 text-slate-600">Chuyển sang 5/5 Ủy ban hiện tại và Regulatory để khôi phục. Khoản chi tiếp tục được giữ.</p>{actionButton('START_RECOVERY', 'Chuyển sang khôi phục 5/5')}</details>}
          </>}
        </> : <>
          <p className="text-slate-600">Mở yêu cầu sẽ giữ khoản chi để ba ví đã duyệt ký hủy. Lý do không thể thay đổi sau bước này.</p>
          <label className="block">Lý do hủy<textarea className={FIELD_CLASS} minLength={20} maxLength={1000} rows={3} value={cancellationReason} disabled={mutation.isPending || detail.isError} onChange={event => setCancellationReason(event.target.value)} /></label>
          {actionButton('START_CANCEL', 'Giữ khoản chi và yêu cầu hủy', cancellationReason.trim().length < 20)}
        </>}
      </div>
    </details>}
    {record.cancellation?.transactionHash && <p role="status" className="rounded-xl bg-emerald-50 p-3 text-sm text-[#0e7c6b]">Đã xác nhận hủy khoản chi.</p>}
    {isOpen && chain && <details><summary className={SUMMARY_CLASS}>Khôi phục lượt bốc thăm</summary><div className="space-y-2 pt-2"><p className="text-sm text-slate-600">Dùng khi lượt bốc hết hạn, thành viên quá hạn ký hoặc Ủy ban thay đổi.</p>{chain.rescheduleCount < 2 ? actionButton('RESCHEDULE', 'Bốc lại Ủy viên') : actionButton('EXPIRE', 'Đóng hồ sơ hết lượt bốc')}</div></details>}
    <details open={Boolean(transactionHash)}><summary className={SUMMARY_CLASS}>Xác nhận hoặc khôi phục giao dịch đã gửi</summary>
      <fieldset className="mt-2 min-w-0 space-y-2" disabled={mutation.isPending} aria-busy={mutation.isPending}>
        <label className="block text-sm">Bước giao dịch<select className={FIELD_CLASS} value={stage} onChange={event => setStage(event.target.value)}><option value="CREATE">Đưa hồ sơ lên chuỗi</option><option value="DRAW">Bốc Ủy viên</option><option value="RESCHEDULE">Bốc lại Ủy viên</option><option value="EXPIRE">Đóng hồ sơ hết lượt bốc</option><option value="APPROVE">Duyệt giữ chỗ</option><option value="FINALIZE">Chốt khoản chi</option><option value="CANCEL">Hủy khoản chưa chi</option><option value="RECOVER">Khôi phục 5/5 và Regulatory</option></select></label>
        <label className="block text-sm">Mã giao dịch<input className={`${FIELD_CLASS} font-mono`} value={transactionHash} onChange={event => setTransactionHash(event.target.value.trim())} spellCheck={false} autoComplete="off" /></label>
        {actionButton('CONFIRM', 'Xác nhận giao dịch', !/^0x[\da-fA-F]{64}$/.test(transactionHash))}
      </fieldset>
    </details>
    {record.isOwner && record.status === 'PAID' && !record.postAuditClearedAt && <EmergencyPostAuditForm requestId={requestId} projectId={record.projectId} />}
    {record.postAuditNote && <section className="space-y-2 border-t border-slate-100 pt-4"><h3 className="font-semibold">Kết quả hậu kiểm</h3><p className="whitespace-pre-wrap break-words text-sm text-slate-700">{record.postAuditNote}</p></section>}
    {!!record.postAuditPhotos?.length && <ChallengeEvidenceGallery photos={record.postAuditPhotos} emptyMessage="Chưa có ảnh hậu kiểm." />}
    {record.postAuditEvidenceCids.length > 0 && <details><summary className={SUMMARY_CLASS}>Chứng từ đã nộp ({record.postAuditEvidenceCids.length})</summary><ul className="space-y-1 break-all text-xs font-mono">{record.postAuditEvidenceCids.map(cid => <li key={cid}>{cid}</li>)}</ul></details>}
  </section>;
}
