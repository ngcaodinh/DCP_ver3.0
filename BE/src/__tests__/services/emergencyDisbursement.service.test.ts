import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  createEmergencyDisbursement: vi.fn(),
  overdue: vi.fn(),
  findProjectByProjectId: vi.fn(),
  findGeofenceByProjectId: vi.fn(),
  findEmergencyVendorById: vi.fn(),
  findEmergencyVndmsAttestationById: vi.fn(),
  findActiveGdacsEvidenceForProject: vi.fn()
}));

vi.mock('../../models/emergencyDisbursementModel', () => ({
  createEmergencyDisbursement: mocks.createEmergencyDisbursement,
  hasOverdueEmergencyPostAudit: mocks.overdue,
  markEmergencyDisbursementPaid: vi.fn()
}));
vi.mock('../../models/emergencyVendorModel', () => ({ createEmergencyVendor: vi.fn(), findEmergencyVendorById: mocks.findEmergencyVendorById }));
vi.mock('../../models/emergencyVndmsAttestationModel', () => ({
  createEmergencyVndmsAttestation: vi.fn(),
  findEmergencyVndmsAttestationById: mocks.findEmergencyVndmsAttestationById
}));
vi.mock('../../models/projectGeofenceModel', () => ({ findGeofenceByProjectId: mocks.findGeofenceByProjectId }));
vi.mock('../../models/projectModel', () => ({ findProjectByProjectId: mocks.findProjectByProjectId }));
vi.mock('../../services/gdacsDisaster.service', () => ({ findActiveGdacsEvidenceForProject: mocks.findActiveGdacsEvidenceForProject }));
vi.mock('../../services/emergencyChain.service', () => ({ ensureEmergencyBudget: vi.fn().mockResolvedValue(undefined) }));

import { createEmergencyDisbursementRequest } from '../../services/emergencyDisbursement.service';

describe('createEmergencyDisbursementRequest', () => {
  afterEach(() => vi.useRealTimers());
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.overdue.mockResolvedValue(false);
    mocks.findProjectByProjectId.mockResolvedValue({ projectId: 'project-1', organizationId: 'organization-1', status: 'ACTIVE' });
    mocks.findGeofenceByProjectId.mockResolvedValue({ centroid: { lat: 20.5, lng: 105.5 } });
    mocks.findEmergencyVendorById.mockResolvedValue({
      vendorId: 'vendor-1', isActive: true, verifiedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)
    });
    mocks.findActiveGdacsEvidenceForProject.mockResolvedValue({ eventType: 'FL', eventId: 'event-1', episodeId: 'episode-1', alertLevel: 'Red', source: 'GDACS', fromAt: new Date(Date.now() - 24 * 60 * 60 * 1000) });
  });

  /** Tạo hồ sơ có mốc cứu sinh còn trong cửa sổ cho từng ca kiểm thử. */
  function createEmergencyPayload() {
    return {
      projectId: 'project-1',
      createdBy: 'organization-1',
      vendorId: 'vendor-1',
      amount: 1_000_000,
      timeCriticalAt: new Date(Date.now() + 60 * 60 * 1000),
      timeCriticalBasis: 'Nhu cầu sơ cứu trong vùng lũ.',
      category: 'MEDICAL_EMERGENCY' as const,
      vndmsAttestationId: 'attestation-1'
    };
  }

  it('từ chối attestation bị creator giả danh dù có user ID khác trong lịch sử', async () => {
    mocks.findEmergencyVndmsAttestationById.mockResolvedValue({
      attestationId: 'attestation-1', projectId: 'project-1', attachedBy: 'organization-1',
      publicationUrl: 'https://vndms.gov.vn/disaster/1', evidenceCid: 'bafy-vndms'
    });

    await expect(createEmergencyDisbursementRequest(createEmergencyPayload()))
      .rejects.toMatchObject({ errorCode: 'CONFLICT', statusCode: 409 });

    expect(mocks.createEmergencyDisbursement).not.toHaveBeenCalled();
  });

  it('chỉ lưu dữ liệu VNDMS được Regulatory attestation server-side xác nhận', async () => {
    mocks.findEmergencyVndmsAttestationById.mockResolvedValue({
      attestationId: 'attestation-1', projectId: 'project-1', attachedBy: 'regulatory-1',
      publicationUrl: 'https://vndms.gov.vn/disaster/1', evidenceCid: 'bafy-vndms'
    });
    mocks.createEmergencyDisbursement.mockImplementation(async (record: unknown) => record);

    const result = await createEmergencyDisbursementRequest(createEmergencyPayload());

    expect(mocks.createEmergencyDisbursement).toHaveBeenCalledWith(expect.objectContaining({
      vndmsAttestationId: 'attestation-1',
      vndmsPublicationUrl: 'https://vndms.gov.vn/disaster/1',
      vndmsEvidenceCid: 'bafy-vndms',
      vndmsAttachedBy: 'regulatory-1'
    }));
    expect(result.status).toBe('PENDING_APPROVAL');
  });

  it('vendor đã chờ đủ bảy ngày nhưng thẩm định sau khi thiên tai bắt đầu vẫn bị chặn', async () => {
    mocks.findEmergencyVndmsAttestationById.mockResolvedValue({ projectId: 'project-1', attachedBy: 'regulatory-1', publicationUrl: 'https://vndms.gov.vn/disaster/1', evidenceCid: 'bafy-vndms' });
    mocks.findActiveGdacsEvidenceForProject.mockResolvedValue({ eventType: 'FL', eventId: 'event-1', fromAt: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000) });
    await expect(createEmergencyDisbursementRequest(createEmergencyPayload())).rejects.toMatchObject({ errorCode: 'VENDOR_INELIGIBLE' });
    expect(mocks.createEmergencyDisbursement).not.toHaveBeenCalled();
  });

  it('chặn tổ chức còn hậu kiểm quá hạn trước khi gọi GDACS hoặc tạo CERF mới', async () => {
    mocks.overdue.mockResolvedValue(true);
    await expect(createEmergencyDisbursementRequest(createEmergencyPayload())).rejects.toMatchObject({ errorCode: 'POST_AUDIT_OVERDUE', statusCode: 409 });
    expect(mocks.overdue).toHaveBeenCalledWith('organization-1');
    expect(mocks.findActiveGdacsEvidenceForProject).not.toHaveBeenCalled();
    expect(mocks.createEmergencyDisbursement).not.toHaveBeenCalled();
  });

  it('không lưu hồ sơ nếu xác minh bên ngoài hoàn tất sau mốc cứu sinh', async () => {
    vi.useFakeTimers();
    const payload = createEmergencyPayload();
    mocks.findEmergencyVndmsAttestationById.mockResolvedValue({ projectId: 'project-1', attachedBy: 'regulatory-1', publicationUrl: 'https://vndms.gov.vn/disaster/1', evidenceCid: 'bafy-vndms' });
    const fromAt = new Date(Date.now() - 24 * 60 * 60 * 1000);
    mocks.findActiveGdacsEvidenceForProject.mockImplementation(async () => { vi.setSystemTime(payload.timeCriticalAt); return { eventType: 'FL', eventId: 'event-1', fromAt }; });
    await expect(createEmergencyDisbursementRequest(payload)).rejects.toMatchObject({ errorCode: 'VALIDATION_ERROR' });
    expect(mocks.createEmergencyDisbursement).not.toHaveBeenCalled();
  });
});
