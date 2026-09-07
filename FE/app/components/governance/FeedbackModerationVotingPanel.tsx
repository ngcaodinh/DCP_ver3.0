'use client';

import type { ReactElement } from 'react';
import { useCallback, useEffect, useState } from 'react';
import { buildSameOriginApiUrl, fetchApi, getApiErrorMessage } from '@/app/utils/apiClient';
import { readAuthSession } from '@/app/utils/authSession';
import {
  signFeedbackModerationVote,
  type FeedbackModerationVoteSignaturePayload
} from '@/app/utils/feedbackModerationSigner';

type FeedbackModerationAction = 'FLAG' | 'UNFLAG' | 'DELETE' | 'RESTORE';
type FeedbackModerationDecision = 'APPROVE' | 'REJECT';
type PendingFeedbackModerationCase = {
  committeeCase: {
    decisionId: string;
    feedbackId: string;
    action: FeedbackModerationAction;
    proposalReason: string;
    deadlineAt: string;
    votes: Array<{ voterRole: 'executive_chair' | 'executive_member'; decision: FeedbackModerationDecision }>;
  };
  feedback: {
    feedbackId: string;
    projectId: string;
    rating: number;
    comment: string;
    riskScore: number;
    isFlagged: boolean;
    source: 'batch' | 'public';
    deletedAt: string | null;
  } | null;
};

const actionLabel: Record<FeedbackModerationAction, string> = {
  FLAG: 'Gắn cờ',
  UNFLAG: 'Gỡ cờ',
  DELETE: 'Xoá mềm',
  RESTORE: 'Khôi phục'
};

/** Đọc access token ngay trước request để một phiên đã bị thu hồi không được dùng cho phiếu mới. */
function getVotingHeaders(): HeadersInit {
  const token = readAuthSession().accessToken;
  return token ? { Authorization: 'Bearer ' + token } : {};
}

/** Hiển thị số phiếu cho từng phía mà không suy diễn quorum chỉ từ tổng số phiếu. */
function getVoteCount(caseItem: PendingFeedbackModerationCase, decision: FeedbackModerationDecision): {
  chair: number;
  member: number;
} {
  const votes = caseItem.committeeCase.votes.filter(vote => vote.decision === decision);
  return {
    chair: votes.filter(vote => vote.voterRole === 'executive_chair').length,
    member: votes.filter(vote => vote.voterRole === 'executive_member').length
  };
}

/** Cổng bỏ phiếu EIP-712 riêng cho moderation feedback; chỉ case thuộc snapshot của người dùng mới được backend trả về. */
export function FeedbackModerationVotingPanel(): ReactElement {
  const [cases, setCases] = useState<PendingFeedbackModerationCase[]>([]);
  const [reasonByDecisionId, setReasonByDecisionId] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState('');
  const [isLoading, setIsLoading] = useState(true);
  const [submittingDecisionId, setSubmittingDecisionId] = useState<string | null>(null);

  /** Tải lại hàng đợi sau mỗi phiếu để loại case đã được quorum khỏi màn hình. */
  const loadCases = useCallback(async (): Promise<void> => {
    setIsLoading(true);
    try {
      const response = await fetchApi<PendingFeedbackModerationCase[]>(
        buildSameOriginApiUrl('/api/feedback/executive/pending?limit=20'),
        { headers: getVotingHeaders() }
      );
      setCases(response.data || []);
    } catch (error) {
      setNotice(getApiErrorMessage(error, 'Không thể tải hàng chờ kiểm duyệt phản hồi.'));
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => { void loadCases(); }, [loadCases]);

  /** Xin payload server-issued, ký MetaMask rồi gửi cùng một lý do bất biến để backend ecrecover. */
  const vote = async (caseItem: PendingFeedbackModerationCase, decision: FeedbackModerationDecision): Promise<void> => {
    const reason = (reasonByDecisionId[caseItem.committeeCase.decisionId] || '').trim();
    if (reason.length < 10) {
      setNotice('Lý do biểu quyết phải có ít nhất 10 ký tự.');
      return;
    }
    setSubmittingDecisionId(caseItem.committeeCase.decisionId);
    try {
      const signingPayloadResponse = await fetchApi<FeedbackModerationVoteSignaturePayload>(
        buildSameOriginApiUrl('/api/feedback/executive/' + encodeURIComponent(caseItem.committeeCase.decisionId) + '/signing-payload'),
        { method: 'POST', headers: getVotingHeaders(), body: JSON.stringify({ decision, reason }) }
      );
      const eip712Signature = await signFeedbackModerationVote(signingPayloadResponse.data);
      await fetchApi(
        buildSameOriginApiUrl('/api/feedback/executive/' + encodeURIComponent(caseItem.committeeCase.decisionId) + '/vote'),
        { method: 'POST', headers: getVotingHeaders(), body: JSON.stringify({ decision, reason, eip712Signature }) }
      );
      setNotice('Đã ghi nhận phiếu có chữ ký. Hành động chỉ được chấp hành khi Chủ tịch và ít nhất hai Ủy viên cùng phía.');
      await loadCases();
    } catch (error) {
      setNotice(getApiErrorMessage(error, 'Không thể ghi nhận phiếu kiểm duyệt phản hồi.'));
    } finally {
      setSubmittingDecisionId(null);
    }
  };

  return <section aria-labelledby="feedback-moderation-title" className="min-w-0 rounded-3xl border border-slate-200/80 bg-white/90 p-4 shadow-[0_16px_35px_-28px_rgba(15,23,42,0.45)] backdrop-blur sm:p-6">
    <header className="flex flex-col gap-4 border-b border-slate-100 pb-4 sm:flex-row sm:items-end sm:justify-between">
      <div>
        <p className="text-xs font-bold uppercase tracking-[0.16em] text-[#0E7C6B]">Hàng chờ quyết định</p>
        <h2 id="feedback-moderation-title" className="mt-1 text-2xl font-bold tracking-tight text-slate-950">Kiểm duyệt phản hồi</h2>
        <p className="mt-1 max-w-2xl text-sm leading-6 text-slate-600">Xem phản hồi bị gắn cờ hoặc rủi ro cao và ký EIP-712 cho quyết định gắn cờ, gỡ cờ, xoá mềm hay khôi phục.</p>
      </div>
      <span className="inline-flex w-fit items-center gap-2 rounded-full bg-emerald-50 px-3 py-1.5 text-sm font-semibold text-[#0A5C50]"><span className="h-2 w-2 rounded-full bg-[#0E7C6B]" />{isLoading ? 'Đang đồng bộ' : cases.length + ' hồ sơ chờ'}</span>
    </header>

    <p className="mt-4 rounded-2xl border border-emerald-100 bg-emerald-50 p-3 text-sm leading-6 text-emerald-950 sm:p-4"><strong>Quy tắc cố định:</strong> một phía cần chữ ký Chủ tịch và ít nhất 2/4 Ủy viên trong snapshot 5 ghế. Admin chỉ có thể đề xuất, không thể tự thay đổi trạng thái feedback.</p>
    {notice ? <p role="status" className="mt-4 rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm leading-6 text-amber-950">{notice}</p> : null}

    {isLoading ? <div aria-label="Đang tải hàng chờ kiểm duyệt phản hồi" className="mt-5 space-y-4">
      {Array.from({ length: 2 }).map((_, index) => <div key={index} className="animate-pulse rounded-2xl border border-slate-100 p-4"><div className="h-5 w-40 rounded bg-slate-200" /><div className="mt-3 h-4 w-2/3 rounded bg-slate-200" /><div className="mt-4 h-24 rounded-xl bg-slate-100" /></div>)}
    </div> : null}

    {!isLoading && cases.length === 0 ? <div className="mt-5 rounded-2xl border border-dashed border-emerald-200 bg-emerald-50/60 px-5 py-10 text-center">
      <div aria-hidden="true" className="mx-auto grid h-11 w-11 place-items-center rounded-2xl bg-white text-[#0E7C6B] shadow-sm">✓</div>
      <h3 className="mt-3 font-semibold text-slate-900">Không có phản hồi cần biểu quyết</h3>
      <p className="mx-auto mt-1 max-w-md text-sm leading-6 text-slate-600">Chỉ các hồ sơ trong snapshot của bạn và còn trong hạn bảy ngày mới xuất hiện tại đây.</p>
    </div> : null}

    {!isLoading ? <div className="mt-5 space-y-4">{cases.map(caseItem => {
      const approveVotes = getVoteCount(caseItem, 'APPROVE');
      const rejectVotes = getVoteCount(caseItem, 'REJECT');
      const isSubmitting = submittingDecisionId === caseItem.committeeCase.decisionId;
      return <article key={caseItem.committeeCase.decisionId} className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm sm:p-5">
        <div className="flex flex-col gap-3 border-b border-slate-100 pb-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2"><span className="rounded-full bg-amber-100 px-2.5 py-1 text-xs font-bold text-amber-900">{actionLabel[caseItem.committeeCase.action]}</span><span className="rounded-full bg-slate-100 px-2.5 py-1 text-xs font-semibold text-slate-600">{caseItem.feedback?.source === 'batch' ? 'Tổ chức báo cáo' : 'Người thụ hưởng tự gửi'}</span></div>
            <h3 className="mt-3 break-all text-base font-bold text-slate-950 sm:break-words">Feedback {caseItem.committeeCase.feedbackId}</h3>
            <p className="mt-1 text-sm leading-6 text-slate-600">Đề xuất: {caseItem.committeeCase.proposalReason}</p>
            <p className="mt-2 text-xs font-medium text-amber-800">Hạn biểu quyết: {new Date(caseItem.committeeCase.deadlineAt).toLocaleString('vi-VN')}</p>
          </div>
          <span className="w-fit shrink-0 rounded-xl bg-slate-100 px-3 py-2 text-xs font-bold text-slate-700">Rủi ro {caseItem.feedback?.riskScore ?? 'không còn dữ liệu'}</span>
        </div>

        {caseItem.feedback ? <div className="mt-4 rounded-xl bg-slate-50 p-3 text-sm leading-6 text-slate-700"><p className="font-semibold text-slate-900">{caseItem.feedback.rating}/5 sao · Dự án {caseItem.feedback.projectId}</p><p className="mt-2 whitespace-pre-wrap">{caseItem.feedback.comment}</p></div> : <p className="mt-4 rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-950">Bản ghi feedback không còn tồn tại; hồ sơ sẽ không thể được chấp hành.</p>}

        <dl className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
          <div className="rounded-xl bg-emerald-50 p-2.5"><dt className="text-[11px] text-emerald-700">Đồng ý · Chủ tịch</dt><dd className="mt-1 font-bold text-emerald-950">{approveVotes.chair}/1</dd></div>
          <div className="rounded-xl bg-emerald-50 p-2.5"><dt className="text-[11px] text-emerald-700">Đồng ý · Ủy viên</dt><dd className="mt-1 font-bold text-emerald-950">{approveVotes.member}/2</dd></div>
          <div className="rounded-xl bg-rose-50 p-2.5"><dt className="text-[11px] text-rose-700">Từ chối · Chủ tịch</dt><dd className="mt-1 font-bold text-rose-950">{rejectVotes.chair}/1</dd></div>
          <div className="rounded-xl bg-rose-50 p-2.5"><dt className="text-[11px] text-rose-700">Từ chối · Ủy viên</dt><dd className="mt-1 font-bold text-rose-950">{rejectVotes.member}/2</dd></div>
        </dl>

        <label className="mt-4 block text-sm font-bold text-slate-800">Lý do biểu quyết
          <textarea aria-label={'Lý do cho ' + caseItem.committeeCase.decisionId} value={reasonByDecisionId[caseItem.committeeCase.decisionId] || ''} onChange={event => setReasonByDecisionId(current => ({ ...current, [caseItem.committeeCase.decisionId]: event.target.value }))} className="mt-2 min-h-24 w-full rounded-xl border border-slate-200 bg-white p-3 text-base font-normal leading-6 outline-none transition-colors placeholder:text-slate-400 focus:border-[#0E7C6B] focus:ring-2 focus:ring-emerald-100" placeholder="Nêu căn cứ biểu quyết (ít nhất 10 ký tự)" maxLength={1_000} />
        </label>
        <div className="mt-4 grid grid-cols-1 gap-2 sm:flex">
          <button type="button" disabled={isSubmitting || !caseItem.feedback} onClick={() => void vote(caseItem, 'APPROVE')} className="min-h-11 rounded-xl bg-emerald-700 px-4 py-2 text-sm font-bold text-white transition-colors hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-60">{isSubmitting ? 'Đang gửi phiếu…' : 'Đồng ý ' + actionLabel[caseItem.committeeCase.action].toLowerCase()}</button>
          <button type="button" disabled={isSubmitting || !caseItem.feedback} onClick={() => void vote(caseItem, 'REJECT')} className="min-h-11 rounded-xl bg-rose-700 px-4 py-2 text-sm font-bold text-white transition-colors hover:bg-rose-800 disabled:cursor-not-allowed disabled:opacity-60">{isSubmitting ? 'Đang gửi phiếu…' : 'Từ chối đề xuất'}</button>
        </div>
      </article>;
    })}</div> : null}
  </section>;
}
