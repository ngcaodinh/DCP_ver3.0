import type { ReactElement } from 'react';

type AssuranceLevel = 'L0' | 'L1' | 'L2' | 'L3' | 'L4';

/** Hiển thị mức bảo chứng do backend công bố, không tự chấm lại hoặc thay đổi quyết định nghiệp vụ ở client. */
export function EvidenceAssuranceBadge(props: { assuranceLevel?: AssuranceLevel | null; assuranceConflict?: 'CONSTRAINT_CONFLICT' | null; uncertaintyRadiusMeters?: number | null }): ReactElement | null {
  if (props.assuranceConflict) return <span className="inline-flex rounded-full border border-rose-300 bg-rose-50 px-2.5 py-1 text-xs font-semibold text-rose-900">Ràng buộc vị trí mâu thuẫn</span>;
  if (!props.assuranceLevel) return null;
  const labelByLevel: Record<AssuranceLevel, string> = {
    L0: 'L0 — chưa xác thực vị trí',
    L1: 'L1 — định vị suy luận',
    L2: 'L2 — vị trí suy luận',
    L3: 'L3 — GNSS + phiên thực địa',
    L4: 'L4 — neo QR đã xác minh'
  };
  const radiusText = props.uncertaintyRadiusMeters === null || props.uncertaintyRadiusMeters === undefined
    ? ''
    : ` · ±${Math.round(props.uncertaintyRadiusMeters)} m`;
  return <span className="inline-flex rounded-full border border-indigo-200 bg-indigo-50 px-2.5 py-1 text-xs font-semibold text-indigo-900">{labelByLevel[props.assuranceLevel]}{radiusText}</span>;
}
