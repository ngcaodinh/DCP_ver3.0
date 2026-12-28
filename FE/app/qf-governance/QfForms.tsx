'use client';

import { useState, type FormEvent, type ReactElement } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { qfApi, qfError, type QfAdvance, type QfRound } from './qfApi';

const inputClass = 'mt-2 block w-full rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-sm outline-none focus:border-emerald-500 focus:ring-4 focus:ring-emerald-50';
const buttonClass = 'min-h-11 rounded-xl bg-[#0e7c6b] hover:bg-[#0a5c50] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200 px-4 py-2 font-medium text-white disabled:opacity-50';

/** Tạo vòng nháp với thời gian địa phương được chuyển sang ISO rõ ràng trước khi gửi. */
export function QfRoundForm({ userId, disabled = false }: { userId: string; disabled?: boolean }): ReactElement {
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const mutation = useMutation({ mutationFn: (payload: unknown) => qfApi<QfRound>('/qf-rounds', 'POST', payload),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['qf-governance', userId, 'rounds'] }) });
  /** Kiểm tra đơn vị tiền nguyên và thứ tự mốc thời gian trước khi tạo vòng. */
  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (disabled || mutation.isPending) return;
    const form = new FormData(event.currentTarget);
    const startAt = new Date(String(form.get('startAt')));
    const endAt = new Date(String(form.get('endAt')));
    const matchingPoolAmount = Number(form.get('matchingPoolAmount'));
    if (!Number.isFinite(startAt.getTime()) || !Number.isFinite(endAt.getTime()) || startAt >= endAt || !Number.isSafeInteger(matchingPoolAmount) || matchingPoolAmount < 0) {
      setError('Kiểm tra lại thời gian và số tiền nguyên VNĐ.'); return;
    }
    setError(null);
    mutation.mutate({ roundId: String(form.get('roundId')).trim(), name: String(form.get('name')).trim(), startAt: startAt.toISOString(), endAt: endAt.toISOString(), matchingPoolAmount });
  }
  return <form onSubmit={submit} className="space-y-3 min-w-0 rounded-2xl border border-emerald-900/10 bg-white shadow-sm p-5">
    <fieldset disabled={disabled || mutation.isPending} aria-busy={mutation.isPending} className="space-y-3 min-w-0">
    <h2 className="text-lg font-semibold">Tạo vòng đối ứng</h2>
    <label className="block text-sm">Mã vòng<input name="roundId" required maxLength={120} className={inputClass} /></label>
    <label className="block text-sm">Tên vòng<input name="name" required maxLength={200} className={inputClass} /></label>
    <label className="block text-sm">Bắt đầu (giờ địa phương)<input name="startAt" type="datetime-local" required className={inputClass} /></label>
    <label className="block text-sm">Kết thúc (giờ địa phương)<input name="endAt" type="datetime-local" required className={inputClass} /></label>
    <label className="block text-sm">Quỹ đối ứng (VNĐ)<input name="matchingPoolAmount" type="number" min={0} step={1} max={Number.MAX_SAFE_INTEGER} required className={inputClass} /></label>
    {(error || mutation.isError) && <p role="alert" className="text-sm text-red-700">{error || qfError(mutation.error)}</p>}
    {mutation.isSuccess && <p role="status" className="text-sm text-emerald-700">Đã tạo vòng nháp {mutation.data.roundId}. Chọn vòng trong danh sách để mở.</p>}
    <button className={buttonClass} disabled={mutation.isPending}>Tạo vòng nháp</button>
    </fieldset>
  </form>;
}

/** Ghi nhận khoản ứng đã kiểm tra bảo lãnh; màn hình này không tự thực hiện chuyển tiền. */
export function QfAdvanceForm({ userId, round, disabled = false }: { userId: string; round: QfRound; disabled?: boolean }): ReactElement {
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const mutation = useMutation({ mutationFn: (payload: unknown) => qfApi<QfAdvance>('/qf-advances', 'POST', payload),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['qf-governance', userId, 'advances', round.roundId] }) });
  /** Gửi danh tính pháp nhân và chứng từ đã xác nhận để backend kiểm trần cùng transaction. */
  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (disabled || mutation.isPending || mutation.isSuccess) return;
    const form = new FormData(event.currentTarget);
    const amount = Number(form.get('amount'));
    const guaranteedAmount = Number(form.get('guaranteedAmount'));
    const expiresAt = new Date(String(form.get('expiresAt')));
    if (!Number.isSafeInteger(amount) || amount <= 0 || !Number.isSafeInteger(guaranteedAmount) || guaranteedAmount < amount || !Number.isFinite(expiresAt.getTime()) || expiresAt <= new Date()) {
      setError('Số tiền phải là VNĐ nguyên dương, bảo lãnh còn hạn và đủ giá trị.'); return;
    }
    setError(null);
    mutation.mutate({ roundId: round.roundId, projectId: String(form.get('projectId')).trim(), beneficiaryLegalEntityId: String(form.get('beneficiaryLegalEntityId')).trim(), amount,
      collateral: { guarantorLegalEntityId: String(form.get('guarantorLegalEntityId')).trim(), agreementNumber: String(form.get('agreementNumber')).trim(), documentCid: String(form.get('documentCid')).trim(), guaranteedAmount, expiresAt: expiresAt.toISOString() } });
  }
  return <form onSubmit={submit} className="space-y-3 min-w-0 rounded-2xl border border-emerald-900/10 bg-white shadow-sm p-5">
    <fieldset disabled={disabled || mutation.isPending || mutation.isSuccess} aria-busy={mutation.isPending} className="space-y-3 min-w-0">
    <h2 className="text-lg font-semibold">Ghi nhận khoản tạm ứng</h2>
    <p className="text-sm text-slate-600">Dùng cho khoản ứng đã chi và đã xác minh bảo lãnh pháp nhân. Thao tác này ghi sổ để cấn trừ matching, không chuyển khoản ngân hàng. Tổng dư nợ không vượt 50% matching của vòng trước.</p>
    {(['projectId', 'beneficiaryLegalEntityId', 'guarantorLegalEntityId', 'agreementNumber', 'documentCid'] as const).map((name, index) => <label key={name} className="block text-sm">{['Mã dự án', 'Mã pháp nhân chủ dự án', 'Mã pháp nhân bảo lãnh', 'Số văn bản bảo lãnh', 'CID văn bản bảo lãnh'][index]}<input name={name} required maxLength={name === 'documentCid' ? 300 : 120} className={inputClass} /></label>)}
    <label className="block text-sm">Số tiền ứng (VNĐ)<input name="amount" type="number" min={1} step={1} required className={inputClass} /></label>
    <label className="block text-sm">Giá trị bảo lãnh (VNĐ)<input name="guaranteedAmount" type="number" min={1} step={1} required className={inputClass} /></label>
    <label className="block text-sm">Bảo lãnh hết hạn (giờ địa phương)<input name="expiresAt" type="datetime-local" required className={inputClass} /></label>
    <label className="flex gap-2 text-sm"><input type="checkbox" required />Tôi đã đối chiếu khoản chi và văn bản bảo lãnh của pháp nhân độc lập.</label>
    {(error || mutation.isError) && <p role="alert" className="text-sm text-red-700">{error || qfError(mutation.error)}</p>}
    {mutation.isSuccess && <p role="status" className="text-sm text-emerald-700">Đã ghi sổ khoản ứng {mutation.data.advanceId}.</p>}
    <button className={buttonClass} disabled={mutation.isPending || mutation.isSuccess}>Ghi sổ khoản ứng</button>
    </fieldset>
  </form>;
}
