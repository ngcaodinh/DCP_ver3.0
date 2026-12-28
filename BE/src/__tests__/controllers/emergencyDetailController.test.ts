import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApplicationError } from '../../utils/applicationError';

const mocks = vi.hoisted(() => ({ authorize: vi.fn(), execution: vi.fn(), context: vi.fn(), chainRequest: vi.fn() }));
vi.mock('../../services/emergencyWorkflow.service', () => ({ getAuthorizedEmergencyRecord: mocks.authorize, computeEmergencyVendorReference: async () => 'vendor-ref', assertEmergencyChainBinding: vi.fn() }));
vi.mock('../../models/emergencyExecutionModel', () => ({ findEmergencyExecution: mocks.execution }));
vi.mock('../../models/emergencySignatureModel', () => ({ findEmergencySignatures: async () => [] }));
vi.mock('../../services/emergencyChain.service', () => ({ getEmergencyChainContext: mocks.context, readEmergencyChainRequest: mocks.chainRequest }));
vi.mock('../../services/emergencyPayout.service', () => ({}));
vi.mock('../../services/emergencySigning.service', () => ({}));
import { handleGetEmergencyRequest } from '../../controllers/emergencyWorkflowController';

const requestId = '11111111-1111-4111-8111-111111111111';
const record = { emergencyRequestId: requestId, projectId: '123', createdBy: 'org-1', status: 'PAID',
  postAuditEscalation: { openedAt: new Date('2026-09-26T00:00:00Z'), lockId: '0', observedBlock: 100, chainId: 80002, executorAddress: 'internal-address' },
  postAuditNotifiedKey: 'internal-key', postAuditEvidenceCids: [] };
const app = express();
app.get('/:emergencyRequestId', (req, _res, next) => { Object.assign(req, { authenticatedUser: { userId: 'reviewer', role: 'executive_member' } }); next(); }, handleGetEmergencyRequest);

describe('CERF detail post-audit projection', () => {
  beforeEach(() => {
    vi.resetAllMocks(); mocks.execution.mockResolvedValue(null);
    mocks.context.mockResolvedValue({ chainId: 80002, vaultAddress: 'vault' });
    mocks.authorize.mockResolvedValue({ user: { id: 'reviewer', role: 'executive_member' }, record });
  });
  it('chỉ trả thông tin vụ cần hiển thị, không lộ khóa thông báo hoặc metadata vận hành', async () => {
    const response = await request(app).get(`/${requestId}`).expect(200);
    expect(response.body.data.postAuditEscalation).toEqual({ openedAt: '2026-09-26T00:00:00.000Z', lockId: '0' });
    expect(response.body.data.postAuditClearedAt).toBeNull();
    expect(response.body.data).not.toHaveProperty('postAuditNotifiedKey');
    expect(mocks.authorize).toHaveBeenCalledWith('reviewer', requestId);
  });
  it('bản ghi lịch sử chưa có vụ vẫn đọc được', async () => {
    mocks.authorize.mockResolvedValue({ user: { id: 'reviewer', role: 'executive_member' }, record: { ...record, postAuditEscalation: undefined } });
    expect((await request(app).get(`/${requestId}`).expect(200)).body.data.postAuditEscalation).toBeNull();
  });
  it.each([null, `0x${'a'.repeat(64)}`])('trả hash chốt đang chờ %s, không trả metadata ví vận hành', async hash => {
    mocks.execution.mockResolvedValue({ onChainRequestId: '7', finalizationSubmittedHash: hash ?? undefined, privateKey: 'not-a-real-key', finalizeClaimId: 'internal-claim' });
    mocks.chainRequest.mockResolvedValue({ drawBlock: 10n, memberResponseDeadline: 100n, committeeEpoch: 1n, rescheduleCount: 0n });
    const response = await request(app).get(`/${requestId}`).expect(200);
    expect(response.body.data.chain.finalizationSubmittedHash).toBe(hash);
    expect(response.body.data.chain).not.toHaveProperty('privateKey');
    expect(response.body.data.chain).not.toHaveProperty('finalizeClaimId');
  });
  it('từ chối quyền trước khi đọc execution hoặc RPC', async () => {
    mocks.authorize.mockRejectedValue(new ApplicationError('Không có quyền.', 403, 'FORBIDDEN'));
    await request(app).get(`/${requestId}`).expect(403);
    expect(mocks.execution).not.toHaveBeenCalled(); expect(mocks.context).not.toHaveBeenCalled();
  });
});
