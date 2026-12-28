import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Interface } from 'ethers';

const mocks = vi.hoisted(() => ({ budget: vi.fn(), eligibility: vi.fn(), vendor: vi.fn(), execution: vi.fn() }));
vi.mock('../../models/authModel', () => ({ findUserById: async () => ({ id: 'operator', role: 'admin', accountStatus: 'ACTIVE', governanceWalletAddress: '0x1111111111111111111111111111111111111111' }) }));
vi.mock('../../models/emergencyDisbursementModel', () => ({ findEmergencyDisbursementById: async () => ({ emergencyRequestId: 'business', projectId: '123', amount: 100, vendorId: 'vendor', createdBy: 'organization', timeCriticalAt: new Date('2026-09-26T01:00:00Z') }) }));
vi.mock('../../models/emergencyExecutionModel', () => ({ findEmergencyExecution: mocks.execution }));
vi.mock('../../models/emergencyVendorModel', () => ({ findEmergencyVendorById: mocks.vendor }));
vi.mock('../../services/emergencyDisbursement.service', () => ({ ensureEmergencyDisasterEligibility: mocks.eligibility }));
vi.mock('../../services/emergencyChain.service', async original => ({
  ...await original<typeof import('../../services/emergencyChain.service')>(),
  ensureEmergencyBudget: mocks.budget,
  getEmergencyChainContext: async () => ({ chainId: 80002, vaultAddress: '0x1111111111111111111111111111111111111111', vault: { hasRole: async () => true } })
}));
import { prepareEmergencyCreation } from '../../services/emergencyWorkflow.service';

describe('CERF cấp calldata tạo trong cửa sổ cứu sinh', () => {
  beforeEach(() => {
    vi.resetAllMocks(); vi.useFakeTimers(); vi.setSystemTime(new Date('2026-09-26T00:00:00Z'));
    mocks.execution.mockResolvedValue(null);
    mocks.vendor.mockResolvedValue({ vendorId: 'vendor', bankCode: '970422', bankAccountNumber: '123', accountHolderName: 'Test vendor', taxIdentificationNumber: 'tax-test' });
  });
  afterEach(() => vi.useRealTimers());

  it('còn hạn thì cấp đúng calldata sau kiểm ngân sách', async () => {
    const result = await prepareEmergencyCreation('operator', 'business');
    const abi = new Interface(['function createEmergencyRequest(uint256,uint256,bytes32)']);
    const parsed = abi.parseTransaction({ data: result.data });
    expect(parsed?.args[0]).toBe(123n); expect(parsed?.args[1]).toBe(100n);
    expect(result).toMatchObject({ chainId: 80002, value: '0' });
    expect(mocks.budget).toHaveBeenCalledWith('123', 100);
  });

  it.each(['budget', 'vendor'])('%s trả sau mốc cứu sinh thì không cấp calldata', async dependency => {
    const slowRead = dependency === 'budget' ? mocks.budget : mocks.vendor;
    slowRead.mockImplementationOnce(async () => {
      vi.setSystemTime(new Date('2026-09-26T01:00:00Z'));
      return { vendorId: 'vendor' };
    });
    await expect(prepareEmergencyCreation('operator', 'business')).rejects.toMatchObject({ errorCode: 'VALIDATION_ERROR', statusCode: 400 });
  });

  it('hồ sơ đã liên kết chain không được tạo lại', async () => {
    mocks.execution.mockResolvedValue({ onChainRequestId: '7' });
    await expect(prepareEmergencyCreation('operator', 'business')).rejects.toMatchObject({ errorCode: 'CONFLICT' });
    expect(mocks.budget).not.toHaveBeenCalled(); expect(mocks.eligibility).not.toHaveBeenCalled();
  });
});
