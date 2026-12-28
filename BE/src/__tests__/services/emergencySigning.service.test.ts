import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Wallet, id } from 'ethers';

const mocks = vi.hoisted(() => ({ user: vi.fn(), record: vi.fn(), execution: vi.fn(), chain: vi.fn(), request: vi.fn(), save: vi.fn(), challenge: vi.fn(), consume: vi.fn(), signatures: vi.fn() }));
vi.mock('../../models/authModel', () => ({ findUserById: mocks.user }));
vi.mock('../../models/emergencyDisbursementModel', () => ({ findEmergencyDisbursementById: mocks.record }));
vi.mock('../../models/emergencyExecutionModel', () => ({ findEmergencyExecution: mocks.execution }));
vi.mock('../../models/emergencySignatureModel', () => ({ saveEmergencySigningRequest: mocks.save, findEmergencySigningRequest: mocks.challenge, consumeEmergencySignature: mocks.consume, findEmergencySignatures: mocks.signatures }));
vi.mock('../../services/emergencyChain.service', async importOriginal => ({ ...await importOriginal<typeof import('../../services/emergencyChain.service')>(), getEmergencyChainContext: mocks.chain, readEmergencyChainRequest: mocks.request }));

import { prepareEmergencySignature, submitEmergencySignature, prepareEmergencyApproval, buildEmergencyTypedData } from '../../services/emergencySigning.service';
import type { EmergencySignatureRecord } from '../../models/emergencySignatureModel';

const wallets = Array.from({ length: 6 }, () => Wallet.createRandom());
const vaultAddress = '0x1111111111111111111111111111111111111111';
const vendorRef = id('vendor');
const request = { exists: true, projectId: 1n, amount: 100_000n, vendorRef, drawnMember: wallets[1].address, committeeEpoch: 7n, memberResponseDeadline: 2_000_000_000n, approved: false, expired: false, executed: false };
const governance = { paused: vi.fn(), committeeEpoch: vi.fn(), getSeats: vi.fn() };
const vault = { paused: vi.fn(), hasRole: vi.fn() };
const executor = { paused: vi.fn() };

/** Tạo challenge bằng đúng luồng server để test chữ ký thực, không mock phép kiểm EIP-712. */
async function issueChallenge(): Promise<EmergencySignatureRecord> {
  await prepareEmergencySignature('chair', 'business-1');
  const challenge = mocks.save.mock.calls.at(-1)?.[0] as EmergencySignatureRecord;
  mocks.challenge.mockResolvedValue(challenge);
  return challenge;
}

describe('CERF EIP-712 và quyền ví thật', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-26T00:00:00Z'));
    mocks.user.mockResolvedValue({ id: 'chair', role: 'executive_chair', accountStatus: 'ACTIVE', governanceWalletAddress: wallets[0].address });
    mocks.record.mockResolvedValue({ emergencyRequestId: 'business-1', createdBy: 'organization', projectId: '1', amount: 100_000, timeCriticalAt: new Date(Date.now() + 7_200_000) });
    mocks.execution.mockResolvedValue({ onChainRequestId: '42', chainId: 80002, vaultAddress, vendorRef });
    mocks.request.mockResolvedValue({ ...request, memberResponseDeadline: BigInt(Math.floor(Date.now() / 1000) + 7200) });
    mocks.chain.mockResolvedValue({ chainId: 80002, vaultAddress, vault, executor, governance, provider: {} });
    governance.committeeEpoch.mockResolvedValue(7n);
    governance.getSeats.mockResolvedValue([wallets.slice(0, 5).map(wallet => wallet.address), [1n, 2n, 2n, 2n, 2n]]);
    vault.hasRole.mockResolvedValue(false);
    mocks.consume.mockResolvedValue(true);
  });
  afterEach(() => vi.useRealTimers());

  it('cấp nonce mới, dùng domain Vault và lưu chữ ký thật của Chủ tịch', async () => {
    const challenge = await issueChallenge();
    const typedData = buildEmergencyTypedData(challenge);
    const signature = await wallets[0].signTypedData(typedData.domain, typedData.types, typedData.value);
    await submitEmergencySignature('chair', 'business-1', challenge.signingRequestId, signature);
    expect(mocks.consume).toHaveBeenCalledWith(challenge.signingRequestId, signature);
    expect(typedData.domain.name).toBe('EmergencyReserveVault');
    expect(typedData.value.requestId).toBe('42');
    expect(typedData.value.amount).toBe('100000');
    const second = await issueChallenge();
    expect(second.nonce).not.toBe(challenge.nonce);
  });

  it.each([
    { role: 'executive_member', wallet: wallets[2].address, regulatory: false },
    { role: 'regulatory', wallet: wallets[0].address, regulatory: true },
    { role: 'regulatory', wallet: wallets[5].address, regulatory: false }
  ])('từ chối vai $role không thuộc đúng ba signer', async ({ role, wallet, regulatory }) => {
    mocks.user.mockResolvedValue({ id: 'chair', role, accountStatus: 'ACTIVE', governanceWalletAddress: wallet });
    vault.hasRole.mockResolvedValue(regulatory);
    await expect(prepareEmergencySignature('chair', 'business-1')).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it('không dùng ví Google thay cho MetaMask quản trị', async () => {
    mocks.user.mockResolvedValue({ id: 'chair', role: 'executive_chair', accountStatus: 'ACTIVE', walletAddress: wallets[0].address });
    await expect(prepareEmergencySignature('chair', 'business-1')).rejects.toMatchObject({ errorCode: 'GOVERNANCE_WALLET_REQUIRED' });
  });

  it.each(['user', 'expired', 'used', 'epoch', 'wallet', 'replay'])('chặn challenge khi %s thay đổi', async fault => {
    const challenge = await issueChallenge();
    const data = buildEmergencyTypedData(challenge);
    const signature = await wallets[0].signTypedData(data.domain, data.types, data.value);
    if (fault === 'user') challenge.userId = 'other';
    if (fault === 'expired') challenge.expiresAt = new Date(0);
    if (fault === 'used') challenge.signature = signature;
    if (fault === 'epoch') governance.committeeEpoch.mockResolvedValue(8n);
    if (fault === 'wallet') mocks.user.mockResolvedValue({ id: 'chair', role: 'executive_chair', accountStatus: 'ACTIVE', governanceWalletAddress: wallets[2].address });
    if (fault === 'replay') mocks.consume.mockResolvedValue(false);
    await expect(submitEmergencySignature('chair', 'business-1', challenge.signingRequestId, signature)).rejects.toBeInstanceOf(Error);
    if (fault !== 'replay') expect(mocks.consume).not.toHaveBeenCalled();
  });

  it('chữ ký sửa số tiền không được lưu', async () => {
    const challenge = await issueChallenge();
    const data = buildEmergencyTypedData(challenge);
    const signature = await wallets[0].signTypedData(data.domain, data.types, { ...data.value, amount: '1' });
    await expect(submitEmergencySignature('chair', 'business-1', challenge.signingRequestId, signature)).rejects.toMatchObject({ errorCode: 'INVALID_SIGNATURE' });
    expect(mocks.consume).not.toHaveBeenCalled();
  });

  it('không cấp calldata duyệt khi chưa đủ ba vai', async () => {
    mocks.signatures.mockResolvedValue([]);
    await expect(prepareEmergencyApproval('chair', 'business-1')).rejects.toMatchObject({ errorCode: 'SIGNATURES_REQUIRED' });
  });

  it('RPC trả sau mốc cứu sinh thì không lưu challenge mới dù hạn phản hồi còn mở', async () => {
    governance.getSeats.mockImplementation(async () => {
      vi.setSystemTime(Date.now() + 7_200_000);
      return [wallets.slice(0, 5).map(wallet => wallet.address), [1n, 2n, 2n, 2n, 2n]];
    });
    mocks.request.mockResolvedValue({ ...request, memberResponseDeadline: BigInt(Math.floor(Date.now() / 1000) + 10800) });
    await expect(prepareEmergencySignature('chair', 'business-1')).rejects.toMatchObject({ errorCode: 'VALIDATION_ERROR' });
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it('không cấp challenge khi chỉ còn phần lẻ của giây trước mốc cứu sinh', async () => {
    mocks.record.mockResolvedValue({ emergencyRequestId: 'business-1', createdBy: 'organization', projectId: '1', amount: 100_000, timeCriticalAt: new Date(Date.now() + 500) });
    await expect(prepareEmergencySignature('chair', 'business-1')).rejects.toMatchObject({ errorCode: 'SIGNING_UNAVAILABLE' });
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it('nộp chữ ký gặp RPC trả qua mốc cứu sinh thì không tiêu thụ challenge', async () => {
    const challenge = await issueChallenge();
    const typed = buildEmergencyTypedData(challenge);
    const signature = await wallets[0].signTypedData(typed.domain, typed.types, typed.value);
    mocks.request.mockResolvedValue({ ...request, memberResponseDeadline: BigInt(Math.floor(Date.now() / 1000) + 10800) });
    governance.getSeats.mockImplementation(async () => {
      vi.setSystemTime(Date.now() + 7200000);
      return [wallets.slice(0, 5).map(wallet => wallet.address), [1n, 2n, 2n, 2n, 2n]];
    });
    await expect(submitEmergencySignature('chair', 'business-1', challenge.signingRequestId, signature)).rejects.toMatchObject({ errorCode: 'VALIDATION_ERROR' });
    expect(mocks.consume).not.toHaveBeenCalled();
  });

  it.each(['valid', 'signatureExpired', 'timeCriticalExpired'])('kiểm lại hạn sau khi gom ba người ký: %s', async scenario => {
    const initial = await issueChallenge();
    const signers = [
      { id: 'chair', role: 'executive_chair', wallet: wallets[0], signerRole: 'CHAIR' },
      { id: 'member', role: 'executive_member', wallet: wallets[1], signerRole: 'MEMBER' },
      { id: 'regulatory', role: 'regulatory', wallet: wallets[5], signerRole: 'REGULATORY' }
    ] as const;
    const signatures: EmergencySignatureRecord[] = await Promise.all(signers.map(async signer => {
      const value = { ...initial, userId: signer.id, signer: signer.wallet.address, signerRole: signer.signerRole };
      const typed = buildEmergencyTypedData(value);
      return { ...value, signature: await signer.wallet.signTypedData(typed.domain, typed.types, typed.value) };
    }));
    mocks.signatures.mockResolvedValue(signatures);
    mocks.user.mockImplementation(async (userId: string) => {
      const signer = signers.find(item => item.id === userId)!;
      if (userId === 'regulatory' && scenario !== 'valid') vi.setSystemTime(Date.now() + (scenario === 'signatureExpired' ? 3600000 : 7200000));
      return { id: signer.id, role: signer.role, accountStatus: 'ACTIVE', governanceWalletAddress: signer.wallet.address };
    });
    vault.hasRole.mockResolvedValue(true);
    mocks.request.mockResolvedValue({ ...request, memberResponseDeadline: BigInt(Math.floor(Date.now() / 1000) + 10800) });
    if (scenario === 'valid') {
      await expect(prepareEmergencyApproval('chair', 'business-1')).resolves.toMatchObject({ chainId: 80002, to: vaultAddress, value: '0' });
    } else {
      await expect(prepareEmergencyApproval('chair', 'business-1')).rejects.toMatchObject({ errorCode: scenario === 'signatureExpired' ? 'SIGNING_REQUEST_INVALID' : 'VALIDATION_ERROR' });
    }
  });
});
