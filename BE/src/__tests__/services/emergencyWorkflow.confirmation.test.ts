import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Interface } from 'ethers';
const mocks = vi.hoisted(() => ({ receipt: vi.fn(), snapshot: vi.fn() }));
const vault = '0x1111111111111111111111111111111111111111';
const vendorRef = '0x' + 'a'.repeat(64);
vi.mock('../../models/authModel', () => ({ findUserById: async () => ({ id: 'owner', accountStatus: 'ACTIVE', role: 'organizations' }) }));
vi.mock('../../models/emergencyDisbursementModel', () => ({ findEmergencyDisbursementById: async () => ({ emergencyRequestId: 'business', projectId: '123', amount: 100, createdBy: 'owner' }) }));
vi.mock('../../models/emergencyExecutionModel', () => ({ findEmergencyExecution: async () => ({ onChainRequestId: '7', chainId: 80002, vaultAddress: '0x1111111111111111111111111111111111111111', vendorRef: '0x' + 'a'.repeat(64) }) }));
vi.mock('../../services/emergencyChain.service', async original => ({ ...await original<typeof import('../../services/emergencyChain.service')>(), getEmergencyChainContext: async () => ({ chainId: 80002, vaultAddress: '0x1111111111111111111111111111111111111111' }), getEmergencyReceipt: mocks.receipt, readEmergencyChainRequest: mocks.snapshot }));
import { EMERGENCY_VAULT_ABI } from '../../services/emergencyChain.service';
import { confirmEmergencyTransaction } from '../../services/emergencyWorkflow.service';

describe('CERF draw lifecycle receipt confirmation', () => {
  beforeEach(() => { vi.resetAllMocks(); mocks.snapshot.mockResolvedValue({ exists: true, projectId: 123n, amount: 100n, vendorRef }); });
  it.each([
    ['DRAW', 'MemberDrawn', [7n, 99n, vendorRef, 0n, vault]],
    ['RESCHEDULE', 'DrawRescheduled', [7n, 99n, 130n, 2n, vendorRef, 1]],
    ['EXPIRE', 'EmergencyRequestExpired', [7n, 123n, vendorRef]]
  ] as const)('xác nhận %s bằng event đúng Vault và request', async (stage, name, args) => {
    const event = new Interface(EMERGENCY_VAULT_ABI).encodeEventLog(name, args);
    mocks.receipt.mockResolvedValue({ logs: [{ address: vault, ...event }] });
    await expect(confirmEmergencyTransaction('owner', 'business', '0xhash', stage)).resolves.toBeUndefined();
    const other = new Interface(EMERGENCY_VAULT_ABI).encodeEventLog(name, [8n, ...args.slice(1)]);
    mocks.receipt.mockResolvedValue({ logs: [{ address: vault, ...other }] });
    await expect(confirmEmergencyTransaction('owner', 'business', '0xhash', stage)).rejects.toMatchObject({ errorCode: 'CHAIN_BINDING_MISMATCH' });
    mocks.receipt.mockResolvedValue({ logs: [{ address: '0x2222222222222222222222222222222222222222', ...event }] });
    await expect(confirmEmergencyTransaction('owner', 'business', '0xhash', stage)).rejects.toMatchObject({ errorCode: 'CHAIN_BINDING_MISMATCH' });
  });
});
