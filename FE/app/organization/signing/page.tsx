import type { ReactElement } from 'react';
import { CertificateSigningPortal } from '@/app/components/certificateSigning/CertificateSigningPortal';

/** Cổng ký của organization; API chỉ trả chứng từ snapshot thuộc chính organization đăng nhập. */
export default function OrganizationSigningPage(): ReactElement { return <CertificateSigningPortal role="IMPLEMENTING_ORG" />; }
