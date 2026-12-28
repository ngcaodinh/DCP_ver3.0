import crypto from 'crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FieldSessionRecord } from '../../models/fieldSessionModel';
import type { QrAnchorWindowRecord } from '../../models/qrAnchorWindowModel';

const {
  mockFindFieldSession,
  mockCreateQrAnchor,
  mockFindQrAnchor,
  mockClaimQrAnchor,
  mockFindProject
} = vi.hoisted(() => ({
  mockFindFieldSession: vi.fn(),
  mockCreateQrAnchor: vi.fn(),
  mockFindQrAnchor: vi.fn(),
  mockClaimQrAnchor: vi.fn(),
  mockFindProject: vi.fn()
}));

vi.mock('../../models/fieldSessionModel', () => ({ findFieldSessionById: mockFindFieldSession }));
vi.mock('../../models/qrAnchorWindowModel', () => ({
  createQrAnchorWindowRecord: mockCreateQrAnchor,
  findQrAnchorWindowById: mockFindQrAnchor,
  claimQrAnchorWindowRecord: mockClaimQrAnchor
}));
vi.mock('../../repositories/projectRepository', () => ({ findProjectById: mockFindProject }));

import { claimQrAnchorWindow, issueQrAnchorWindow, validateQrAnchorScanForEvidence } from '../../services/qrAnchorWindow.service';

const now = new Date('2026-09-17T10:00:00.000Z');
const qrAnchorWindowId = 'c0af126e-c30b-4f7e-8996-6420d5bb6bd8';

/** Tạo snapshot field session tối thiểu nhưng đúng contract để cô lập nghiệp vụ QR khỏi Mongo. */
function createFieldSession(overrides: Partial<FieldSessionRecord> = {}): FieldSessionRecord {
  return {
    fieldSessionId: 'b3b97c60-c0ac-43e8-a34b-277e15ec3196',
    auditorUserId: 'auditor-1',
    projectId: 'project-1',
    startedAt: new Date(now.getTime() - 60_000),
    endedAt: null,
    trackPoints: [],
    trackRevision: 0,
    status: 'ACTIVE',
    sessionKeyId: 'key-1',
    sessionKeyExpiresAt: new Date(now.getTime() + 60 * 60_000),
    maxPhotoCount: 5,
    submittedPhotoCount: 0,
    photoReservations: [],
    clockOffsetAtSessionStartMs: 0,
    createdAt: now,
    updatedAt: now,
    ...overrides
  };
}

/** Tạo cửa sổ QR đã phát hành để test quét, replay và kiểm tra bằng chứng theo cùng bản ghi. */
function createQrAnchorWindow(overrides: Partial<QrAnchorWindowRecord> = {}): QrAnchorWindowRecord {
  return {
    qrAnchorWindowId,
    projectId: 'project-1',
    fieldSessionId: 'b3b97c60-c0ac-43e8-a34b-277e15ec3196',
    issuedByUserId: 'organization-1',
    anchorLatitude: 21.0285,
    anchorLongitude: 105.8542,
    radiusMeters: 50,
    tokenDigest: crypto.createHash('sha256').update('a'.repeat(43)).digest('hex'),
    expiresAt: new Date(now.getTime() + 10 * 60_000),
    scannedAt: null,
    scannedByUserId: null,
    scanLatitude: null,
    scanLongitude: null,
    scanDistanceMeters: null,
    createdAt: now,
    updatedAt: now,
    ...overrides
  };
}

describe('qr anchor window service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFindProject.mockResolvedValue({ projectId: 'project-1', organizationId: 'organization-1' });
    mockFindFieldSession.mockResolvedValue(createFieldSession());
    mockCreateQrAnchor.mockImplementation(async payload => ({ ...payload, scannedAt: null, scannedByUserId: null, scanLatitude: null, scanLongitude: null, scanDistanceMeters: null, createdAt: now, updatedAt: now }));
  });

  it('phát hành token 256-bit nhưng chỉ ghi SHA-256 digest cho tổ chức sở hữu project', async () => {
    const issued = await issueQrAnchorWindow({
      projectId: 'project-1', fieldSessionId: 'b3b97c60-c0ac-43e8-a34b-277e15ec3196', issuedByUserId: 'organization-1',
      anchor: { latitude: 21.0285, longitude: 105.8542 }, radiusMeters: 50, now
    });

    const token = new URL(issued.qrPayload).searchParams.get('token');
    expect(issued.expiresAt).toEqual(new Date(now.getTime() + 10 * 60_000));
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(mockCreateQrAnchor).toHaveBeenCalledWith(expect.objectContaining({
      tokenDigest: crypto.createHash('sha256').update(token!).digest('hex')
    }));
    expect(mockCreateQrAnchor.mock.calls[0]?.[0].tokenDigest).not.toBe(token);
  });

  it('tiêu thụ nguyên tử lượt quét trong bán kính và ràng buộc đúng auditor của session', async () => {
    const window = createQrAnchorWindow();
    mockFindQrAnchor.mockResolvedValue(window);
    mockClaimQrAnchor.mockResolvedValue(createQrAnchorWindow({
      scannedAt: now, scannedByUserId: 'auditor-1', scanLatitude: 21.0285, scanLongitude: 105.8542, scanDistanceMeters: 0
    }));

    await expect(claimQrAnchorWindow({
      qrAnchorWindowId, token: 'a'.repeat(43), scannerUserId: 'auditor-1',
      reportedLocation: { latitude: 21.0285, longitude: 105.8542 }, now
    })).resolves.toMatchObject({ qrAnchorWindowId, scanDistanceMeters: 0 });
    expect(mockClaimQrAnchor).toHaveBeenCalledWith(expect.objectContaining({
      scannedByUserId: 'auditor-1',
      tokenDigest: window.tokenDigest
    }));
  });

  it('chặn tọa độ quét ngoài R trước khi tiêu thụ token QR', async () => {
    mockFindQrAnchor.mockResolvedValue(createQrAnchorWindow());

    await expect(claimQrAnchorWindow({
      qrAnchorWindowId, token: 'a'.repeat(43), scannerUserId: 'auditor-1',
      reportedLocation: { latitude: 21.0300, longitude: 105.8542 }, now
    })).rejects.toMatchObject({ errorCode: 'CONSTRAINT_CONFLICT' });
    expect(mockClaimQrAnchor).not.toHaveBeenCalled();
  });

  it('chặn replay ở compare-and-set và chỉ chấp nhận evidence cùng chủ, session và cửa sổ thời gian', async () => {
    mockFindQrAnchor.mockResolvedValue(createQrAnchorWindow());
    mockClaimQrAnchor.mockResolvedValue(null);

    await expect(claimQrAnchorWindow({
      qrAnchorWindowId, token: 'a'.repeat(43), scannerUserId: 'auditor-1',
      reportedLocation: { latitude: 21.0285, longitude: 105.8542 }, now
    })).rejects.toMatchObject({ errorCode: 'CONFLICT' });

    mockFindQrAnchor.mockResolvedValue(createQrAnchorWindow({ scannedAt: now, scannedByUserId: 'auditor-1' }));
    await expect(validateQrAnchorScanForEvidence({
      qrAnchorWindowId, fieldSessionId: 'b3b97c60-c0ac-43e8-a34b-277e15ec3196', projectId: 'project-1', ownerUserId: 'auditor-1', capturedAt: new Date(now.getTime() + 30_000)
    })).resolves.toEqual({ isValid: true, isRevoked: false, isWithinServerWindow: true });
    await expect(validateQrAnchorScanForEvidence({
      qrAnchorWindowId, fieldSessionId: 'b3b97c60-c0ac-43e8-a34b-277e15ec3196', projectId: 'project-1', ownerUserId: 'auditor-2', capturedAt: new Date(now.getTime() + 30_000)
    })).resolves.toEqual({ isValid: false, isRevoked: false, isWithinServerWindow: false });
  });
});
