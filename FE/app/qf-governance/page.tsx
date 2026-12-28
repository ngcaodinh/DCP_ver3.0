import { Suspense, type ReactElement } from 'react';
import QfWorkspace from './QfWorkspace';

export const metadata = { title: 'Quản trị QF | DCP' };

/** Bao Suspense cho bộ lọc URL của cổng vận hành QF. */
export default function QfGovernancePage(): ReactElement {
  return <Suspense fallback={<div className="m-8 h-48 animate-pulse rounded bg-slate-100" aria-label="Đang tải quản trị QF" />}><QfWorkspace /></Suspense>;
}
