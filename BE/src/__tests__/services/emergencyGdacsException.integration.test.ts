import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Interface, TypedDataEncoder, Wallet } from 'ethers';

const mocks = vi.hoisted(() => ({ user: vi.fn(), project: vi.fn(), geofence: vi.fn(), vendor: vi.fn(), vndms: vi.fn(), gdacs: vi.fn(), context: vi.fn(), budget: vi.fn() }));
vi.mock('../../models/authModel', () => ({ findUserById: mocks.user }));
vi.mock('../../models/projectModel', () => ({ findProjectByProjectId: mocks.project }));
vi.mock('../../models/projectGeofenceModel', () => ({ findGeofenceByProjectId: mocks.geofence }));
vi.mock('../../models/emergencyVendorModel', () => ({ findEmergencyVendorById: mocks.vendor }));
vi.mock('../../models/emergencyVndmsAttestationModel', () => ({ findEmergencyVndmsAttestationById: mocks.vndms }));
vi.mock('../../services/gdacsDisaster.service', () => ({ findActiveGdacsEvidenceForProject: mocks.gdacs }));
vi.mock('../../services/emergencyChain.service', async original => ({ ...await original<typeof import('../../services/emergencyChain.service')>(), getEmergencyChainContext: mocks.context, ensureEmergencyBudget: mocks.budget }));

import { createEmergencyDisbursementRequest, ensureEmergencyDisasterEligibility } from '../../services/emergencyDisbursement.service';
import { ensureEmergencyGdacsQuorum, getEmergencyGdacsProgress, prepareEmergencyGdacsSignature, submitEmergencyGdacsSignature } from '../../services/emergencyGdacsException.service';
import { EmergencyDisbursementMongoModel, type EmergencyDisbursementRecord } from '../../models/emergencyDisbursementModel';
import { listEmergencyGdacsSignatures } from '../../models/emergencyGdacsSignatureModel';
import { ApplicationError } from '../../utils/applicationError';
import { prepareEmergencyCreation } from '../../services/emergencyWorkflow.service';
import { prepareEmergencyApproval, prepareEmergencySignature } from '../../services/emergencySigning.service';

let mongo: MongoMemoryServer;
const wallets = Array.from({ length: 6 }, () => Wallet.createRandom());
const users = wallets.map((wallet, index) => ({ id: `user-${index}`, role: index === 0 ? 'executive_chair' : index === 5 ? 'regulatory' : 'executive_member', accountStatus: 'ACTIVE', governanceWalletAddress: wallet.address }));
const vendor = { vendorId: 'vendor-1', isActive: true, verifiedAt: new Date('2020-01-01'), bankCode: '970422', bankAccountNumber: '00123', accountHolderName: 'HOSPITAL', taxIdentificationNumber: 'TAX' };
const geofence = { projectId: '1', centroid: { lat: 20.5, lng: 105.5 }, polygon: [{ lat: 20, lng: 105 }, { lat: 21, lng: 105 }, { lat: 21, lng: 106 }], radiusMeters: 500 };
const attestation = { attestationId: 'attestation-1', projectId: '1', attachedBy: 'user-5', publicationUrl: 'https://vndms.gov.vn/disaster/1', evidenceCid: 'bafy-vndms' };
const governance = { getSeats: vi.fn(), committeeEpoch: vi.fn(), paused: vi.fn() };
const context = { chainId: 80002, vaultAddress: '0x1111111111111111111111111111111111111111', provider: { getBlockNumber: async () => 100 }, governance };
const outage = new ApplicationError('GDACS đang gián đoạn.', 503, 'GDACS_UNAVAILABLE');

/** Tạo payload có căn cứ VNDMS và mốc cứu sinh còn hạn tại từng ca. */
function proposal() {
  return { projectId: '1', createdBy: 'org', vendorId: vendor.vendorId, amount: 100_000, category: 'CLEAN_WATER' as const,
    timeCriticalAt: new Date(Date.now() + 7_200_000), timeCriticalBasis: 'Cấp nước cho khu dân cư vùng ngập.', vndmsAttestationId: attestation.attestationId,
    gdacsFallbackReason: 'VNDMS công bố vùng ngập bao phủ dự án, GDACS đang lỗi nguồn.', disasterFromAt: new Date(Date.now() - 86_400_000) };
}

/** Các ví ký payload EIP-712 thật; quorum/model/đối chiếu dữ liệu đều chạy thật. */
async function signException(record: EmergencyDisbursementRecord, indices = [0, 1, 2]): Promise<void> {
  for (const index of indices) {
    const payload = await prepareEmergencyGdacsSignature(users[index].id, record.emergencyRequestId);
    const signature = await wallets[index].signTypedData(payload.domain, payload.types, payload.value);
    await submitEmergencyGdacsSignature(users[index].id, record.emergencyRequestId, payload.signingRequestId, signature);
  }
}

describe('A1: GDACS outage exception 3/5', () => {
  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri());
    await Promise.all([EmergencyDisbursementMongoModel.init(), mongoose.model('EmergencyGdacsSignature').init()]);
  });
  afterAll(async () => { await mongoose.disconnect(); await mongo?.stop(); });
  afterEach(() => vi.useRealTimers());
  beforeEach(async () => {
    vi.resetAllMocks();
    await Promise.all([EmergencyDisbursementMongoModel.deleteMany({}), mongoose.model('EmergencyGdacsSignature').deleteMany({})]);
    mocks.user.mockImplementation(async (userId: string) => userId === 'admin' ? { id: 'admin', role: 'admin', accountStatus: 'ACTIVE', governanceWalletAddress: wallets[5].address } : users.find(user => user.id === userId));
    mocks.project.mockResolvedValue({ projectId: '1', status: 'ACTIVE', organizationId: 'org' });
    mocks.geofence.mockResolvedValue(geofence); mocks.vendor.mockResolvedValue(vendor); mocks.vndms.mockResolvedValue(attestation);
    mocks.gdacs.mockRejectedValue(outage); mocks.context.mockResolvedValue(context);
    governance.getSeats.mockResolvedValue([wallets.slice(0, 5).map(wallet => wallet.address), [1n, 2n, 2n, 2n, 2n]]);
    governance.committeeEpoch.mockResolvedValue(7n); governance.paused.mockResolvedValue(false);
  });

  it('lưu ngoại lệ thật khi adapter báo outage, không dựng bằng chứng GDACS giả; đủ Chair+2 Member mới qua cổng', async () => {
    const record = await createEmergencyDisbursementRequest(proposal());
    expect(record.gdacsEvidence).toBeNull();
    expect(record.gdacsException).toMatchObject({ reason: proposal().gdacsFallbackReason, outageObservedAt: expect.any(Date) });
    await expect(ensureEmergencyDisasterEligibility(record)).rejects.toMatchObject({ errorCode: 'SIGNATURES_REQUIRED' });
    await signException(record);
    await expect(ensureEmergencyDisasterEligibility(record)).resolves.toBeUndefined();
    expect(await getEmergencyGdacsProgress(record, await mocks.context())).toMatchObject({ committeeEpoch: '7', chairSigned: true, memberSigners: expect.arrayContaining([wallets[1].address, wallets[2].address]) });
    expect(governance.getSeats).toHaveBeenCalledWith({ blockTag: 100 });
  });

  it('GDACS trả ngoài vùng thì từ chối dù người tạo đề nghị ngoại lệ', async () => {
    mocks.gdacs.mockResolvedValue(null);
    await expect(createEmergencyDisbursementRequest(proposal())).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(await EmergencyDisbursementMongoModel.countDocuments()).toBe(0);
  });

  it.each(['generic_error', 'no_consent', 'future_disaster', 'vendor_after_disaster', 'regulatory_inactive'])('không lập ngoại lệ khi %s', async failure => {
    const input = proposal();
    if (failure === 'generic_error') mocks.gdacs.mockRejectedValue(new Error('Unexpected failure'));
    if (failure === 'no_consent') delete (input as Partial<ReturnType<typeof proposal>>).gdacsFallbackReason;
    if (failure === 'future_disaster') input.disasterFromAt = new Date(Date.now() + 100_000);
    if (failure === 'vendor_after_disaster') input.disasterFromAt = new Date('2019-01-01');
    if (failure === 'regulatory_inactive') mocks.user.mockResolvedValue({ ...users[5], accountStatus: 'SUSPENDED' });
    await expect(createEmergencyDisbursementRequest(input)).rejects.toBeInstanceOf(Error);
    expect(await EmergencyDisbursementMongoModel.countDocuments()).toBe(0);
  });

  it('GDACS hợp lệ thì giữ luồng bình thường và bỏ đề nghị ngoại lệ chưa cần dùng', async () => {
    mocks.gdacs.mockResolvedValue({ eventType: 'FL', eventId: '1', episodeId: '1', fromAt: new Date(Date.now() - 86_400_000) });
    const record = await createEmergencyDisbursementRequest(proposal());
    expect(record.gdacsEvidence).toMatchObject({ eventId: '1' });
    expect(record.gdacsException).toBeNull();
  });

  it.each([{ indices: [1, 2, 3] }, { indices: [0, 1] }])('quorum $indices thiếu Chair hoặc Member không qua cổng', async ({ indices }) => {
    const record = await createEmergencyDisbursementRequest(proposal());
    await signException(record, indices);
    await expect(ensureEmergencyGdacsQuorum(record)).rejects.toMatchObject({ errorCode: 'SIGNATURES_REQUIRED' });
  });

  it('không dùng Regulatory hoặc ký lại một Member để đạt quorum', async () => {
    const record = await createEmergencyDisbursementRequest(proposal());
    await expect(prepareEmergencyGdacsSignature('user-5', record.emergencyRequestId)).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
    await signException(record, [0, 1, 1]);
    expect(await listEmergencyGdacsSignatures(record.emergencyRequestId, '7')).toHaveLength(2);
    await expect(ensureEmergencyGdacsQuorum(record)).rejects.toMatchObject({ errorCode: 'SIGNATURES_REQUIRED' });
  });

  it('đổi nhiệm kỳ loại mọi phiếu cũ và buộc ký lại', async () => {
    const record = await createEmergencyDisbursementRequest(proposal());
    await signException(record);
    governance.committeeEpoch.mockResolvedValue(8n);
    expect(await getEmergencyGdacsProgress(record, await mocks.context())).toMatchObject({ committeeEpoch: '8', chairSigned: false, memberSigners: [] });
    await expect(ensureEmergencyGdacsQuorum(record)).rejects.toMatchObject({ errorCode: 'SIGNATURES_REQUIRED' });
  });

  it.each(['amount', 'reason', 'geofence', 'vendor', 'vndms', 'expired'])('thay %s sau khi ký không qua cổng tạo/chi', async failure => {
    const record = await createEmergencyDisbursementRequest(proposal());
    await signException(record);
    if (failure === 'amount') record.amount += 1;
    if (failure === 'reason') record.gdacsException!.reason = 'Căn cứ khác không được người ký duyệt.';
    if (failure === 'geofence') mocks.geofence.mockResolvedValue({ ...geofence, centroid: { lat: 0, lng: 0 } });
    if (failure === 'vendor') mocks.vendor.mockResolvedValue({ ...vendor, bankAccountNumber: 'wrong-account' });
    if (failure === 'vndms') mocks.vndms.mockResolvedValue({ ...attestation, evidenceCid: 'changed' });
    if (failure === 'expired') { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(Date.now() + 3_601_000); }
    await expect(ensureEmergencyDisasterEligibility(record)).rejects.toBeInstanceOf(Error);
  });

  it('GDACS phục hồi và trả ngoài vùng vẫn chặn cả ngoại lệ đã đủ chữ ký', async () => {
    const record = await createEmergencyDisbursementRequest(proposal());
    await signException(record);
    mocks.gdacs.mockResolvedValue(null);
    await expect(ensureEmergencyDisasterEligibility(record)).rejects.toMatchObject({ errorCode: 'CONFLICT' });
  });

  it('challenge sai actor, sửa nội dung và replay không được consume', async () => {
    const record = await createEmergencyDisbursementRequest(proposal());
    const payload = await prepareEmergencyGdacsSignature('user-0', record.emergencyRequestId);
    const valid = await wallets[0].signTypedData(payload.domain, payload.types, payload.value);
    await expect(submitEmergencyGdacsSignature('user-1', record.emergencyRequestId, payload.signingRequestId, valid)).rejects.toMatchObject({ errorCode: 'SIGNING_REQUEST_INVALID' });
    const changed = await wallets[0].signTypedData(payload.domain, payload.types, { ...payload.value, amount: '1' });
    await expect(submitEmergencyGdacsSignature('user-0', record.emergencyRequestId, payload.signingRequestId, changed)).rejects.toMatchObject({ errorCode: 'INVALID_SIGNATURE' });
    await submitEmergencyGdacsSignature('user-0', record.emergencyRequestId, payload.signingRequestId, valid);
    await expect(submitEmergencyGdacsSignature('user-0', record.emergencyRequestId, payload.signingRequestId, valid)).rejects.toMatchObject({ errorCode: 'SIGNING_REQUEST_INVALID' });
  });

  it('chưa đủ ngoại lệ không được tạo request trên Vault hoặc cấp chữ ký chi', async () => {
    const record = await createEmergencyDisbursementRequest(proposal());
    await expect(prepareEmergencyCreation('admin', record.emergencyRequestId)).rejects.toMatchObject({ errorCode: 'SIGNATURES_REQUIRED' });
    await expect(prepareEmergencySignature('user-0', record.emergencyRequestId)).rejects.toMatchObject({ errorCode: 'SIGNATURES_REQUIRED' });
    await expect(prepareEmergencyApproval('user-0', record.emergencyRequestId)).rejects.toMatchObject({ errorCode: 'SIGNATURES_REQUIRED' });
    await signException(record);
    // Đủ ngoại lệ không thay request/draw/ba chữ ký chi; vẫn chặn khi chưa có request on-chain.
    await expect(prepareEmergencyApproval('user-0', record.emergencyRequestId)).rejects.toMatchObject({ errorCode: 'CONFLICT' });
  });

  it('pause vẫn đọc được căn cứ nhưng không cấp hoặc sử dụng chữ ký ngoại lệ', async () => {
    const record = await createEmergencyDisbursementRequest(proposal());
    await signException(record);
    governance.paused.mockResolvedValue(true);
    expect(await getEmergencyGdacsProgress(record, await mocks.context())).toMatchObject({ paused: true, chairSigned: true });
    await expect(prepareEmergencyGdacsSignature('user-0', record.emergencyRequestId)).rejects.toMatchObject({ errorCode: 'SIGNING_UNAVAILABLE' });
    await expect(ensureEmergencyGdacsQuorum(record)).rejects.toMatchObject({ errorCode: 'SIGNING_UNAVAILABLE' });
  });

  it('model không cho thiếu cả hai nguồn hoặc gắn đồng thời bằng chứng thật và ngoại lệ', async () => {
    const record = await createEmergencyDisbursementRequest(proposal());
    const document = await EmergencyDisbursementMongoModel.findOne({ emergencyRequestId: record.emergencyRequestId });
    document!.gdacsEvidence = { eventType: 'FL', eventId: '1', episodeId: '1' };
    await expect(document!.validate()).rejects.toThrow('Cần đúng một nguồn');
    document!.gdacsEvidence = null; document!.gdacsException = null;
    await expect(document!.validate()).rejects.toThrow('Cần đúng một nguồn');
  });

  it.each(['epoch', 'expired'])('thay %s trong lúc xác minh ví hợp đồng thì không consume ngoại lệ', async failure => {
    const record = await createEmergencyDisbursementRequest(proposal());
    const payload = await prepareEmergencyGdacsSignature('user-0', record.emergencyRequestId);
    const walletAbi = new Interface(['function isValidSignature(bytes32,bytes) view returns (bytes4)']);
    const call = vi.fn(async ({ data }: { data: string }) => {
      expect(walletAbi.parseTransaction({ data })!.args[0]).toBe(TypedDataEncoder.hash(payload.domain, payload.types, payload.value));
      if (failure === 'epoch') governance.committeeEpoch.mockResolvedValue(8n);
      else { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(Date.now() + 3_601_000); }
      return walletAbi.encodeFunctionResult('isValidSignature', ['0x1626ba7e']);
    });
    mocks.context.mockResolvedValue({ ...context, provider: { ...context.provider, call } });
    await expect(submitEmergencyGdacsSignature('user-0', record.emergencyRequestId, payload.signingRequestId, '0x12')).rejects.toMatchObject({ errorCode: 'SIGNING_REQUEST_INVALID' });
    expect(call).toHaveBeenCalledOnce();
    expect(await listEmergencyGdacsSignatures(record.emergencyRequestId, '7')).toEqual([]);
  });

  it('ngoại lệ không đổi cổng VNDMS độc lập hoặc thời gian chờ vendor', async () => {
    mocks.vndms.mockResolvedValue({ ...attestation, attachedBy: 'org' });
    await expect(createEmergencyDisbursementRequest(proposal())).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(mocks.gdacs).not.toHaveBeenCalled();
    mocks.vndms.mockResolvedValue(attestation);
    mocks.vendor.mockResolvedValue({ ...vendor, verifiedAt: new Date() });
    await expect(createEmergencyDisbursementRequest(proposal())).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(mocks.gdacs).not.toHaveBeenCalled();
  });

  it.each(['suspended', 'wallet_changed'])('phiếu đã ký không còn đủ quorum khi tài khoản %s', async failure => {
    const record = await createEmergencyDisbursementRequest(proposal());
    await signException(record);
    mocks.user.mockImplementation(async (userId: string) => {
      const user = users.find(item => item.id === userId);
      if (userId !== 'user-1') return user;
      return failure === 'suspended' ? { ...user, accountStatus: 'SUSPENDED' } : { ...user, governanceWalletAddress: wallets[3].address };
    });
    await expect(ensureEmergencyGdacsQuorum(record)).rejects.toMatchObject({ errorCode: 'SIGNATURES_REQUIRED' });
    expect(await getEmergencyGdacsProgress(record, await mocks.context())).toMatchObject({ chairSigned: true, memberSigners: [wallets[2].address] });
  });

  it.each([true, false])('ví ERC-1271 chỉ được tính khi trả magic hợp lệ: %s', async valid => {
    const record = await createEmergencyDisbursementRequest(proposal());
    await signException(record, [1, 2]);
    const payload = await prepareEmergencyGdacsSignature('user-0', record.emergencyRequestId);
    const walletAbi = new Interface(['function isValidSignature(bytes32,bytes) view returns (bytes4)']);
    const call = vi.fn(async ({ data }: { data: string }) => {
      const transaction = walletAbi.parseTransaction({ data })!;
      expect(transaction.args[0]).toBe(TypedDataEncoder.hash(payload.domain, payload.types, payload.value));
      expect(transaction.args[1]).toBe('0x12');
      return walletAbi.encodeFunctionResult('isValidSignature', [valid ? '0x1626ba7e' : '0xffffffff']);
    });
    mocks.context.mockResolvedValue({ ...context, provider: { ...context.provider, call } });
    if (valid) {
      await submitEmergencyGdacsSignature('user-0', record.emergencyRequestId, payload.signingRequestId, '0x12');
      await expect(ensureEmergencyGdacsQuorum(record)).resolves.toBeUndefined();
      expect(call).toHaveBeenCalledTimes(2);
    } else {
      await expect(submitEmergencyGdacsSignature('user-0', record.emergencyRequestId, payload.signingRequestId, '0x12')).rejects.toMatchObject({ errorCode: 'INVALID_SIGNATURE' });
      await expect(ensureEmergencyGdacsQuorum(record)).rejects.toMatchObject({ errorCode: 'SIGNATURES_REQUIRED' });
      expect(await listEmergencyGdacsSignatures(record.emergencyRequestId, '7')).toHaveLength(2);
    }
  });
});
