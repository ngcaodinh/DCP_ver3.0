import type { Metadata } from 'next';
import { Suspense } from 'react';
import TransparencyDashboardClient from '../components/transparency/TransparencyDashboardClient';
import { PublicCommitteeDecisionFeed } from '../components/governance/PublicCommitteeGovernanceFeed';
import { EmergencyVaultTransparencyPanel } from '../components/transparency/EmergencyVaultTransparencyPanel';
import { DisbursementQueuePanel } from '../components/transparency/DisbursementQueuePanel';
import { QfMatchingPanel } from '../components/transparency/QfMatchingPanel';
import { TreasuryReconciliationPanel } from '../components/transparency/TreasuryReconciliationPanel';

export const metadata: Metadata = {
  title: 'Minh bạch dòng tiền',
  description:
    'Theo dõi dòng tiền minh bạch trên DCP: nạp VND, phát hành token, quyên góp và giải ngân, đối soát on-chain theo thời gian thực.',
  alternates: {
    canonical: '/transparency'
  },
  openGraph: {
    title: 'Minh bạch dòng tiền | DCP',
    description:
      'Theo dõi dòng tiền minh bạch trên DCP: nạp VND, phát hành token, quyên góp và giải ngân, đối soát on-chain theo thời gian thực.',
    url: '/transparency'
  }
};

/**
 * Hàm trang Minh bạch dòng tiền.
 * Mục đích: render bảng minh bạch (timeline + donut) qua component client cô lập.
 */
export default function TransparencyPage() {
  return <><TransparencyDashboardClient /><PublicCommitteeDecisionFeed /><Suspense fallback={<div className="mx-auto my-8 h-40 max-w-7xl animate-pulse rounded-2xl bg-slate-100" aria-label="Đang tải hàng đợi" />}><DisbursementQueuePanel /></Suspense><Suspense fallback={<div className="mx-auto my-8 h-40 max-w-7xl animate-pulse rounded-2xl bg-slate-100" aria-label="Đang tải quỹ đối ứng" />}><QfMatchingPanel /></Suspense><TreasuryReconciliationPanel /><EmergencyVaultTransparencyPanel /></>;
}
