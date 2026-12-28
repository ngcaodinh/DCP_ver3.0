import { Suspense, type ReactElement } from 'react';
import ProjectControlsWorkspace from './ProjectControlsWorkspace';

export const metadata = { title: 'Quyết định dự án | DCP' };

/** Bao Suspense cho mã dự án và phân trang lưu trong URL. */
export default function ProjectControlsPage(): ReactElement {
  return <Suspense fallback={<div className="m-8 h-48 animate-pulse bg-slate-100" aria-label="Đang tải quyết định dự án" />}><ProjectControlsWorkspace /></Suspense>;
}
