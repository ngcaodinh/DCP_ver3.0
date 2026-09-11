import type { ReactElement } from 'react';
import { CertificateSigningPortal } from '@/app/components/certificateSigning/CertificateSigningPortal';

/** Cổng ký của DAO; backend giới hạn lại cho admin/chair trước mọi thao tác. */
export default function ExecutiveChairSigningPage(): ReactElement { return <CertificateSigningPortal role="FUND_ISSUER" />; }
