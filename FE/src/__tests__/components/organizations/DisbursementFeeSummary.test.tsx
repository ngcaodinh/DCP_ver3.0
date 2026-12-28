import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { DisbursementResult } from '@/app/components/organizations/types';
import { fetchApi } from '@/app/utils/apiClient';

vi.mock('@/app/components/common/IpfsEvidencePreviewCard', () => ({ default: () => null }));
vi.mock('@/app/utils/authSession', () => ({ readAuthSession: () => ({ userId: 'org-1', accessToken: 'token' }) }));
vi.mock('@/app/utils/apiClient', () => ({ buildApiUrl: (path: string) => path, fetchApi: vi.fn() }));
import { DisbursementSection } from '@/app/components/organizations/OrganizationsSections';

it('tổ chức mở thông tin phí từ lịch sử giải ngân thường', async () => {
  const record: DisbursementResult = { requestId: 'normal-1', onChainRequestId: 1, projectId: 'project-1', beneficiaryWalletAddress: '0x1',
    beneficiaryBankAccount: { bankName: 'MB', bankAccountNumber: 'fixture', accountHolderName: 'Fixture' },
    requestMode: 'NORMAL', emergencyReason: null, requiredApprovals: 3, raisedRatioBpsAtCreation: 5000, amount: 1000000,
    usagePurpose: 'Mua vật tư cứu trợ', evidenceCid: 'fixture', status: 'COMPLETED', approvals: [], rejection: null,
    timeoutDeadline: null, payosTransferId: 'provider-1', payosTransferStatus: 'SUCCESS',
    createdAt: '2026-10-10T00:00:00Z', updatedAt: '2026-10-10T00:00:00Z', expiredAt: null, completedAt: '2026-10-10T00:00:00Z' };
  vi.mocked(fetchApi).mockResolvedValue({ success: true, data: { requestId: 'normal-1', status: 'UNVERIFIED',
    actualFeeVnd: null, refundedFeeVnd: null, organization: null, system: null } } as never);
  render(<DisbursementSection activeDisbursementTab="history" onChangeDisbursementTab={vi.fn()} disbursements={[record]} onOpenCreateDisbursementModal={vi.fn()} />);
  expect(fetchApi).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Phí chuyển tiền'));
  expect(await screen.findByText('Chưa xác định')).toBeInTheDocument();
  expect(fetchApi).toHaveBeenCalledWith('/api/disbursement/operating-fees/normal-1', expect.any(Object));
});
