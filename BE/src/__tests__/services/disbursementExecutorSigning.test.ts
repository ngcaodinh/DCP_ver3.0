import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { AbiCoder, Wallet, id, keccak256 } from 'ethers';

const mocks = vi.hoisted(() => ({ find: vi.fn(), create: vi.fn(), read: vi.fn(), consume: vi.fn(), epoch: vi.fn() }));
vi.mock('../../config/blockchainRpc', () => ({ getBlockchainRpcUrl: () => 'https://rpc.invalid.test' }));
vi.mock('../../models/disbursementModel', () => ({ findDisbursementByRequestId: mocks.find }));
vi.mock('../../models/committeeVoteSigningRequestModel', () => ({ createCommitteeVoteSigningRequest: mocks.create, findCommitteeVoteSigningRequest: mocks.read, consumeCommitteeVoteSigningRequest: mocks.consume }));
vi.mock('../../services/disbursementExecutorChain.service', async importOriginal => ({
  ...await importOriginal<typeof import('../../services/disbursementExecutorChain.service')>(),
  getDisbursementExecutorContext: async () => ({ chainId: 80002, address: '0x2222222222222222222222222222222222222222' })
}));
vi.mock('ethers', async importOriginal => ({
  ...await importOriginal<typeof import('ethers')>(),
  JsonRpcProvider: class { async getNetwork() { return { chainId: 80002n }; } },
  Contract: class { committeeEpoch = mocks.epoch; }
}));
import { prepareCommitteeVoteSignature, verifyCommitteeVoteSignature } from '../../services/committeeGovernanceEip712.service';

const wallet = new Wallet('0x' + '12'.repeat(32));
const executor = '0x2222222222222222222222222222222222222222';
const businessId = `DS-80002-${executor}-7`;
const reason = 'Đã kiểm tra căn cứ phê duyệt và chứng từ theo đợt.';

describe('Executor EIP-712 scope', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('COMMITTEE_GOVERNANCE_ADDRESS', '0x1111111111111111111111111111111111111111');
    vi.stubEnv('DISBURSEMENT_EXECUTOR_ADDRESS', executor);
    mocks.find.mockResolvedValue({ onChainRequestId: 7, chainId: 80002, executorAddress: executor });
    mocks.epoch.mockResolvedValue(9n);
    mocks.consume.mockResolvedValue(true);
    mocks.create.mockImplementation(async payload => ({ ...payload, signingRequestId: 'request-signature', consumedAt: null }));
  });
  afterEach(() => vi.unstubAllEnvs());

  it('signs the Executor domain and Solidity abi.encode subject and accepts the genuine signature', async () => {
    const payload = await prepareCommitteeVoteSignature('DISBURSEMENT', businessId, 'APPROVE', 'member', reason, new Date(Date.now() + 60_000));
    expect(payload?.domain).toEqual({ name: 'DisbursementExecutor', version: '1', chainId: 80002, verifyingContract: executor });
    expect(payload?.value.subjectId).toBe(keccak256(AbiCoder.defaultAbiCoder().encode(['bytes32', 'uint256'], [id('DCP_DISBURSEMENT_REQUEST'), 7n])));
    const signature = await wallet.signTypedData(payload!.domain, payload!.types, payload!.value);
    mocks.read.mockResolvedValue(await mocks.create.mock.results[0].value);
    await expect(verifyCommitteeVoteSignature({ kind: 'DISBURSEMENT', businessId, decision: 'APPROVE', expectedWalletAddress: wallet.address, voterUserId: 'member', reason, submitted: { signingRequestId: 'request-signature', signature } })).resolves.toMatchObject({ signature, committeeEpoch: '9' });
  });

  it('rejects a valid signature in the Governance domain and never consumes its challenge', async () => {
    const payload = await prepareCommitteeVoteSignature('DISBURSEMENT', businessId, 'APPROVE', 'member', reason, new Date(Date.now() + 60_000));
    const signature = await wallet.signTypedData({ ...payload!.domain, name: 'CommitteeGovernance' }, payload!.types, payload!.value);
    mocks.read.mockResolvedValue(await mocks.create.mock.results[0].value);
    await expect(verifyCommitteeVoteSignature({ kind: 'DISBURSEMENT', businessId, decision: 'APPROVE', expectedWalletAddress: wallet.address, voterUserId: 'member', reason, submitted: { signingRequestId: 'request-signature', signature } })).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
    expect(mocks.consume).not.toHaveBeenCalled();
  });

  it('refuses records from a previous deployment or another chain', async () => {
    mocks.find.mockResolvedValue({ onChainRequestId: 7, chainId: 1, executorAddress: executor });
    await expect(prepareCommitteeVoteSignature('DISBURSEMENT', businessId, 'APPROVE', 'member', reason, new Date())).rejects.toMatchObject({ errorCode: 'CHAIN_BINDING_MISMATCH' });
    mocks.find.mockResolvedValue({ onChainRequestId: 7 });
    await expect(prepareCommitteeVoteSignature('DISBURSEMENT', businessId, 'APPROVE', 'member', reason, new Date())).rejects.toMatchObject({ errorCode: 'CHAIN_BINDING_MISMATCH' });
    expect(mocks.create).not.toHaveBeenCalled();
  });
});
