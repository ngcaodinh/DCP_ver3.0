'use client';

import { useState, type ReactElement } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { signCommitteeGovernanceVote, type CommitteeVoteSignaturePayload } from '../utils/committeeGovernanceSigner';
import { projectActionLabels, projectControlApi, projectControlError, sendProjectDecision, type ProjectDecisionDetail as Detail, type ProjectTransaction } from './projectControlApi';
import { assertProjectDecisionSignaturePayload } from './projectDecisionPayload';

/** Hiển thị hồ sơ canonical, ký bằng ví quản trị và giữ hash để khôi phục bước xác nhận. */
export default function ProjectDecisionDetail({ decisionId, userId, role }: { decisionId: string; userId: string; role: string }): ReactElement {
  const queryClient = useQueryClient();
  const [acknowledged, setAcknowledged] = useState(false);
  const [transactionHash, setTransactionHash] = useState('');
  const detail = useQuery({ queryKey: ['project-controls', userId, 'detail', decisionId], queryFn: () => projectControlApi<Detail>(`/${decisionId}`) });
  const operator = ['admin', 'regulatory', 'executive_chair', 'executive_member'].includes(role);
  const voter = ['executive_chair', 'executive_member'].includes(role);
  const mutation = useMutation({ retry: false, mutationFn: async (action: 'sign' | 'send' | 'confirm') => {
    if (!detail.data) throw new Error('Cần tải hồ sơ trước khi thao tác.');
    const { decision } = detail.data;
    // Mỗi bước phụ thuộc payload server vừa cấp; không tự ghép domain hoặc chữ ký từ UI.
    if (action === 'sign') {
      const payload = await projectControlApi<CommitteeVoteSignaturePayload>(`/${decisionId}/signing-payload`, {});
      assertProjectDecisionSignaturePayload(payload, detail.data);
      const signature = await signCommitteeGovernanceVote(payload);
      await projectControlApi(`/${decisionId}/signature`, signature);
    } else if (action === 'send') {
      const payload = await projectControlApi<ProjectTransaction>(`/${decisionId}/transaction`, {});
      setTransactionHash(await sendProjectDecision(payload, decision));
    } else {
      if (!/^0x[a-fA-F0-9]{64}$/.test(transactionHash)) throw new Error('Transaction hash không hợp lệ.');
      await projectControlApi(`/${decisionId}/confirm`, { transactionHash });
    }
  }, onSuccess: async () => { await queryClient.invalidateQueries({ queryKey: ['project-controls', userId] }); } });
  if (detail.isPending) return <div className="h-48 animate-pulse rounded bg-slate-200" aria-label="Đang tải đề xuất" />;
  if (detail.isError) return <p role="alert">{projectControlError(detail.error)} <button onClick={() => void detail.refetch()} className="underline">Thử lại</button></p>;
  const { decision, actionable, signatures, requiredSignatures } = detail.data;
  return <section className="space-y-3 min-w-0 rounded-2xl border border-emerald-900/10 bg-white shadow-sm p-5">
    <h2 className="text-lg font-semibold">{projectActionLabels[decision.action]}</h2>
    <p className="text-sm text-slate-500">Dự án {decision.projectId} · Mạng {decision.chainId}</p>
    <p className="whitespace-pre-wrap break-words">{decision.reason}</p>
    {decision.action === 'CLOSE_PROJECT' && <p className="font-semibold text-red-700">Hủy dự án là quyết định vĩnh viễn, không thể mở lại tiền đã gây quỹ bằng thao tác gỡ đóng băng.</p>}
    {decision.penalty && <dl className="space-y-1 break-all rounded border p-3 text-sm"><dt>Số cọc bị tịch thu (DCT/VNĐ)</dt><dd>{decision.penalty.amount}</dd><dt>Ví bị phạt</dt><dd className="font-mono">{decision.penalty.staker}</dd><dt>Biên bản</dt><dd>{decision.penalty.fieldReportId}</dd><dt>Mã vụ phạt</dt><dd>{decision.penalty.reasonCode}</dd></dl>}
    {!!decision.evidenceCids.length && <ul className="flex flex-wrap gap-2 text-sm" aria-label="Chứng từ đề xuất">{decision.evidenceCids.map((cid, index) => <li key={cid}><a href={`https://ipfs.io/ipfs/${encodeURIComponent(cid)}`} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-11 items-center rounded-xl border border-emerald-200 px-3 font-medium text-[#0e7c6b] hover:bg-emerald-50">Chứng từ {index + 1}</a></li>)}</ul>}
    <details className="rounded-xl bg-slate-50 p-3 text-sm text-slate-500"><summary className="cursor-pointer">Thông tin đối chiếu</summary><dl className="mt-3 space-y-1 break-all text-xs"><dt>Hợp đồng thực thi</dt><dd className="font-mono">{decision.executorAddress}</dd><dt>Hash nội dung</dt><dd className="font-mono">{decision.reasonHash}</dd>{decision.activeChallengeId && <><dt>Mã khiếu nại liên quan</dt><dd className="font-mono">{decision.activeChallengeId}</dd></>}{decision.lockId !== null && <><dt>Mã khóa chứng từ</dt><dd>{decision.lockId}</dd></>}</dl></details>
    {decision.confirmedTransactionHash ? <p role="status" className="break-all">Đã xác nhận: {decision.confirmedTransactionHash}</p> : <>
      {detail.data.unavailableReason && <p role="status">{detail.data.unavailableReason}</p>}
      {requiredSignatures !== null && <p>Chữ ký hiện hành: {signatures.length}/{requiredSignatures}{requiredSignatures === 3 ? ' (cần Chủ tịch và 2 Ủy viên)' : ' (cần đủ 5 ghế)'}</p>}
      {signatures.length > 0 && <details className="rounded-xl bg-slate-50 px-3 text-sm text-slate-600"><summary className="min-h-11 cursor-pointer py-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600">Xem ví đã ký</summary><ul aria-label="Ví đã ký" className="space-y-2 break-all pb-3 text-xs">{signatures.map(item => <li key={item.signer}>{item.seat === 1 ? 'Chủ tịch' : 'Ủy viên'}: {item.signer}</li>)}</ul></details>}
      {operator && <>
        {actionable && <><label className="flex min-h-11 items-center gap-3 text-sm"><input type="checkbox" disabled={mutation.isPending} checked={acknowledged} onChange={event => setAcknowledged(event.target.checked)} className="h-5 w-5 shrink-0 accent-[#0e7c6b] focus-visible:ring-2 focus-visible:ring-emerald-600" />Tôi đã đọc nội dung và kiểm tra chứng từ của đề xuất này.</label>
          <div className="flex flex-wrap gap-3">{voter && <button disabled={!acknowledged || mutation.isPending} onClick={() => mutation.mutate('sign')} className="min-h-11 rounded-xl border border-emerald-200 px-3 py-2 font-medium text-[#0e7c6b] hover:bg-emerald-50 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200 disabled:opacity-50">Ký bằng ví quản trị</button>}
            <button disabled={!acknowledged || mutation.isPending || !!transactionHash || signatures.length < (requiredSignatures ?? 5)} onClick={() => mutation.mutate('send')} className="min-h-11 rounded-xl bg-[#0e7c6b] hover:bg-[#0a5c50] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200 px-3 py-2 text-white disabled:opacity-50">Gửi quyết định lên chain</button></div></>}
        <details open={!!transactionHash || !actionable} className="rounded-xl border border-slate-200 px-3"><summary className="min-h-11 cursor-pointer py-3 text-sm font-medium text-[#0e7c6b] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600">Xác nhận giao dịch đã gửi từ ví</summary><div className="space-y-3 pb-3">
        <label className="block text-sm">Transaction hash để xác nhận<input disabled={mutation.isPending} value={transactionHash} onChange={event => setTransactionHash(event.target.value.trim())} className="mt-1 min-h-11 w-full rounded-xl border border-slate-300 p-3 font-mono text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600 disabled:opacity-50" /></label>
        {transactionHash && <p role="status" className="text-sm text-amber-800">Đang chờ xác nhận giao dịch.</p>}
        <p className="text-xs text-slate-500">Có thể nhập lại mã giao dịch từ ví để tiếp tục xác nhận.</p>
        <button disabled={mutation.isPending || !/^0x[a-fA-F0-9]{64}$/.test(transactionHash)} onClick={() => mutation.mutate('confirm')} className="min-h-11 rounded-xl border border-emerald-200 px-3 py-2 font-medium text-[#0e7c6b] hover:bg-emerald-50 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200 disabled:opacity-50">Xác nhận giao dịch đã gửi</button>
        </div></details>
      </>}
    </>}
    {mutation.isPending && <p role="status" className="text-sm text-slate-600">{mutation.variables === 'sign' ? 'Đang chờ ký và lưu chữ ký…' : mutation.variables === 'send' ? 'Đang chờ ví gửi giao dịch…' : 'Đang kiểm tra xác nhận giao dịch…'}</p>}
    {mutation.isError && <p role="alert" className="text-red-700">{projectControlError(mutation.error)}</p>}
    <button onClick={() => void detail.refetch()} disabled={mutation.isPending || detail.isFetching} className="min-h-11 rounded-xl px-3 text-sm font-medium text-[#0e7c6b] hover:bg-emerald-50 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200 disabled:opacity-50">{detail.isFetching ? 'Đang làm mới…' : 'Làm mới trạng thái'}</button>
  </section>;
}
