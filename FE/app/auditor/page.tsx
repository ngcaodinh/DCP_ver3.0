import AuditorPortalClient from '../components/governance/AuditorPortalClient';
import { Suspense, type ReactElement } from 'react';

/** Hiển thị cổng nghiệp vụ dành riêng cho Kiểm toán viên. */
export default function AuditorPage(): ReactElement {
  return <Suspense fallback={<div className="m-6 h-64 animate-pulse rounded-2xl bg-slate-100" aria-label="Đang tải cổng kiểm toán viên" />}><AuditorPortalClient /></Suspense>;
}
