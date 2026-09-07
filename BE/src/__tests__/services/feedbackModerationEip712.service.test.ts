import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  createSigningRequest: vi.fn(),
  findSigningRequest: vi.fn(),
  consumeSigningRequest: vi.fn()
}));

vi.mock('../../models/feedbackModerationVoteSigningRequestModel', () => ({
  createFeedbackModerationVoteSigningRequest: mocks.createSigningRequest,
  findFeedbackModerationVoteSigningRequest: mocks.findSigningRequest,
  consumeFeedbackModerationVoteSigningRequest: mocks.consumeSigningRequest
}));

import { Wallet } from 'ethers';
import {
  prepareFeedbackModerationVoteSignature,
  verifyFeedbackModerationVoteSignature
} from '../../services/feedbackModerationEip712.service';

const signer = new Wallet('0x59c6995e998f97a5a0044966f0945383e5de5d8d0a1cbf8d2a8b7f3e8e11f1c5');
const reason = 'Đã đối chiếu nội dung và bằng chứng trước khi bỏ phiếu moderation.';

describe('feedbackModerationEip712 service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.BLOCKCHAIN_CHAIN_ID = '80002';
    mocks.consumeSigningRequest.mockResolvedValue(true);
    mocks.createSigningRequest.mockImplementation(async payload => ({
      ...payload,
      signingRequestId: '01d743bd-3d53-4cf1-9ce7-8aa3b2819c65',
      consumedAt: null
    }));
  });

  it('xác minh ecrecover đúng ví snapshot và lưu nguyên văn payload đã ký', async () => {
    const payload = await prepareFeedbackModerationVoteSignature({
      decisionId: '01d743bd-3d53-4cf1-9ce7-8aa3b2819c65',
      feedbackId: 'FB-1',
      action: 'FLAG',
      decision: 'APPROVE',
      voterUserId: 'chair-1',
      reason,
      caseDeadlineAt: new Date(Date.now() + 60_000)
    });
    const signingRequest = await mocks.createSigningRequest.mock.results[0].value;
    mocks.findSigningRequest.mockResolvedValue({ ...signingRequest, consumedAt: null });
    const signature = await signer.signTypedData(payload.domain, payload.types, {
      ...payload.value,
      nonce: BigInt(payload.value.nonce),
      deadline: BigInt(payload.value.deadline)
    });

    const verification = verifyFeedbackModerationVoteSignature({
      decisionId: '01d743bd-3d53-4cf1-9ce7-8aa3b2819c65',
      feedbackId: 'FB-1',
      action: 'FLAG',
      decision: 'APPROVE',
      voterUserId: 'chair-1',
      reason,
      expectedWalletAddress: signer.address,
      submitted: { signingRequestId: payload.signingRequestId, signature }
    });

    await expect(verification).resolves.toMatchObject({
      signerAddress: signer.address.toLowerCase(),
      signature
    });
    await expect(verification).resolves.toMatchObject({
      signedPayload: {
        domain: payload.domain,
        types: payload.types,
        value: payload.value
      }
    });
    expect(mocks.consumeSigningRequest).toHaveBeenCalledWith(payload.signingRequestId);
  });

  it('từ chối chữ ký có lý do bị thay đổi hoặc không thuộc ví snapshot', async () => {
    const payload = await prepareFeedbackModerationVoteSignature({
      decisionId: '01d743bd-3d53-4cf1-9ce7-8aa3b2819c65',
      feedbackId: 'FB-1',
      action: 'DELETE',
      decision: 'APPROVE',
      voterUserId: 'member-1',
      reason,
      caseDeadlineAt: new Date(Date.now() + 60_000)
    });
    const signingRequest = await mocks.createSigningRequest.mock.results[0].value;
    mocks.findSigningRequest.mockResolvedValue({ ...signingRequest, consumedAt: null });
    const signature = await signer.signTypedData(payload.domain, payload.types, {
      ...payload.value,
      nonce: BigInt(payload.value.nonce),
      deadline: BigInt(payload.value.deadline)
    });

    await expect(verifyFeedbackModerationVoteSignature({
      decisionId: '01d743bd-3d53-4cf1-9ce7-8aa3b2819c65',
      feedbackId: 'FB-1',
      action: 'DELETE',
      decision: 'APPROVE',
      voterUserId: 'member-1',
      reason: 'Lý do đã bị thay đổi sau khi ký EIP-712.',
      expectedWalletAddress: signer.address,
      submitted: { signingRequestId: payload.signingRequestId, signature }
    })).rejects.toMatchObject({ errorCode: 'VALIDATION_ERROR' });
    expect(mocks.consumeSigningRequest).not.toHaveBeenCalled();
  });

  it('từ chối replay khi nonce server-issued đã bị consume bởi request đồng thời', async () => {
    const payload = await prepareFeedbackModerationVoteSignature({
      decisionId: '01d743bd-3d53-4cf1-9ce7-8aa3b2819c65',
      feedbackId: 'FB-1',
      action: 'FLAG',
      decision: 'APPROVE',
      voterUserId: 'chair-1',
      reason,
      caseDeadlineAt: new Date(Date.now() + 60_000)
    });
    const signingRequest = await mocks.createSigningRequest.mock.results[0].value;
    mocks.findSigningRequest.mockResolvedValue({ ...signingRequest, consumedAt: null });
    mocks.consumeSigningRequest.mockResolvedValue(false);
    const signature = await signer.signTypedData(payload.domain, payload.types, {
      ...payload.value,
      nonce: BigInt(payload.value.nonce),
      deadline: BigInt(payload.value.deadline)
    });

    await expect(verifyFeedbackModerationVoteSignature({
      decisionId: '01d743bd-3d53-4cf1-9ce7-8aa3b2819c65',
      feedbackId: 'FB-1',
      action: 'FLAG',
      decision: 'APPROVE',
      voterUserId: 'chair-1',
      reason,
      expectedWalletAddress: signer.address,
      submitted: { signingRequestId: payload.signingRequestId, signature }
    })).rejects.toMatchObject({ errorCode: 'CONFLICT' });
  });
});
