import { Suspense, type ReactElement } from 'react';
import EmergencyWorkspace from './EmergencyWorkspace';

export const metadata = { title: 'Giải ngân khẩn cấp CERF | DCP' };

/** Bọc bộ lọc URL bằng Suspense để trang có thể render trong Next App Router. */
export default function EmergencyPage(): ReactElement {
  return <Suspense fallback={<div className="m-8 h-48 animate-pulse rounded bg-slate-100" aria-label="Đang tải CERF" />}><EmergencyWorkspace /></Suspense>;
}
