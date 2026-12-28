import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Interface, id } from 'ethers';
const mocks = vi.hoisted(() => ({ context: vi.fn(), contract: vi.fn() }));
vi.mock('../../services/emergencyChain.service', () => ({ getEmergencyChainContext: mocks.context }));
vi.mock('ethers', async importOriginal => ({ ...await importOriginal<typeof import('ethers')>(),
  // Giữ ABI/hash thật, chỉ thay transport RPC cho snapshot xác định.
  Contract: function (address: string) { return mocks.contract(address); } }));
import { readTreasuryChainSnapshot, type TreasuryChainAnchor, type TreasuryMintSource } from '../../services/treasuryChainSnapshot.service';

const tokenAddress = '0x1111111111111111111111111111111111111111';
const vaultAddress = '0x2222222222222222222222222222222222222222';
const executorAddress = '0x3333333333333333333333333333333333333333';
const walletAddress = '0x4444444444444444444444444444444444444444';
const events = new Interface(['event MintedByBackend(address indexed receiver,uint256 amount,string orderCode)']);
const token = { decimals: vi.fn(), totalSupply: vi.fn(), isProcessedOrderCode: vi.fn() };
const vault = { vaultBalance: vi.fn() };
const binding = { charityToken: vi.fn() };
const provider = { getBlockNumber: vi.fn(), getBlock: vi.fn(), getTransactionReceipt: vi.fn() };

/** Nguồn chỉ có chứng từ ngân hàng, không dựa cờ trạng thái DB để quyết định đã mint. */
function source(changes: Partial<TreasuryMintSource> = {}): TreasuryMintSource {
  return { sourceKey: id('source'), flow: 'ACCOUNT_DEPOSIT', orderCode: '12345', amountVnd: '100000', walletAddress, transactionHash: null, ...changes };
}
/** Receipt có event ABI thật và hash block chuẩn để kiểm cả binding lẫn reorg. */
function receipt(order = '12345', amount = 100000n, receiver = walletAddress) {
  const event = events.encodeEventLog(events.getEvent('MintedByBackend')!, [receiver, amount, order]);
  return { hash: id('mint'), status: 1, blockNumber: 98, blockHash: id('block98'), logs: [{ address: tokenAddress, ...event }] };
}

/** Mốc chỉ chứa định danh deployment và block, có thể lưu/đọc lại qua JSON sau restart. */
function anchor(changes: Partial<TreasuryChainAnchor> = {}): TreasuryChainAnchor {
  return { chainId: 80002, vaultAddress, tokenAddress, executorAddress, blockNumber: 100, blockHash: id('block100'), ...changes };
}

describe('G4 snapshot chain cùng block và không tính tiền mint hai lần', () => {
  afterEach(() => { vi.unstubAllEnvs(); });
  beforeEach(() => {
    vi.resetAllMocks(); vi.stubEnv('CHARITY_TOKEN_CONTRACT_ADDRESS', tokenAddress);
    mocks.context.mockResolvedValue({ chainId: 80002, vaultAddress, confirmations: 12, executor: { target: executorAddress }, provider });
    mocks.contract.mockImplementation(address => address === tokenAddress ? token : address === vaultAddress ? vault : binding);
    binding.charityToken.mockResolvedValue(tokenAddress); token.decimals.mockResolvedValue(0n); token.totalSupply.mockResolvedValue(200000n);
    vault.vaultBalance.mockResolvedValue(500000n); token.isProcessedOrderCode.mockResolvedValue(false);
    provider.getBlockNumber.mockResolvedValue(111); provider.getBlock.mockImplementation(async (number: number) => ({ hash: id(`block${number}`), timestamp: 1790550000 }));
    provider.getTransactionReceipt.mockResolvedValue(receipt());
  });

  it('đọc tổng cung một lần và tiền chưa mint tại cùng block 100', async () => {
    expect(await readTreasuryChainSnapshot([source()])).toMatchObject({ blockNumber: 100, blockHash: id('block100'), dctSupplyVnd: '200000', vaultLimitVnd: '500000', unmintedDepositsVnd: '100000', mintEvidenceComplete: true });
    expect(token.totalSupply).toHaveBeenCalledOnce(); expect(token.totalSupply).toHaveBeenCalledWith({ blockTag: 100 });
    expect(vault.vaultBalance).toHaveBeenCalledOnce(); expect(vault.vaultBalance).toHaveBeenCalledWith({ blockTag: 100 });
    expect(token.isProcessedOrderCode).toHaveBeenCalledWith(id('12345'), { blockTag: 100 });
    expect(provider.getTransactionReceipt).not.toHaveBeenCalled();
  });

  it.each([['ACCOUNT_DEPOSIT', '12345'], ['GUEST_DEPOSIT', 'AUTO_DONATE_12345'], ['GUEST_DONATION', 'PAYTING_DONATE_12345']] as const)('mã mint %s đúng prefix; mint đã nằm trong tổng cung không cộng thêm', async (flow, order) => {
    token.isProcessedOrderCode.mockResolvedValue(true); provider.getTransactionReceipt.mockResolvedValue(receipt(order));
    expect(await readTreasuryChainSnapshot([source({ flow, transactionHash: id('mint') })])).toMatchObject({ unmintedDepositsVnd: '0', mintEvidenceComplete: true });
    expect(token.isProcessedOrderCode).toHaveBeenCalledWith(id(order), { blockTag: 100 });
  });

  it.each(['missing_hash', 'missing_receipt', 'revert', 'future', 'other_hash', 'reorg', 'amount', 'receiver', 'order', 'emitter', 'duplicate'])('không kết luận đầy đủ khi receipt %s', async failure => {
    token.isProcessedOrderCode.mockResolvedValue(true);
    let value = receipt();
    if (failure === 'revert') value.status = 0;
    if (failure === 'future') value.blockNumber = 101;
    if (failure === 'other_hash') value.hash = id('other');
    if (failure === 'reorg') value.blockHash = id('oldfork');
    if (failure === 'amount') value = receipt('12345', 99999n);
    if (failure === 'receiver') value = receipt('12345', 100000n, executorAddress);
    if (failure === 'order') value = receipt('other');
    if (failure === 'emitter') value.logs[0].address = executorAddress;
    if (failure === 'duplicate') value.logs.push(value.logs[0]);
    provider.getTransactionReceipt.mockResolvedValue(failure === 'missing_receipt' ? null : value);
    expect(await readTreasuryChainSnapshot([source({ transactionHash: failure === 'missing_hash' ? null : id('mint') })])).toMatchObject({ unmintedDepositsVnd: null, mintEvidenceComplete: false, issues: ['MINT_RECEIPT_UNVERIFIED'] });
  });

  it('block đổi trong lúc đọc thì loại toàn snapshot', async () => {
    provider.getBlock.mockResolvedValueOnce({ hash: id('before'), timestamp: 1790550000 }).mockResolvedValue({ hash: id('after'), timestamp: 1790550000 });
    await expect(readTreasuryChainSnapshot([source()])).rejects.toMatchObject({ errorCode: 'CHAIN_UNCONFIRMED' });
  });

  it.each(['token', 'decimals', 'confirmations', 'rpc'])('không dùng dữ liệu chain khi sai %s', async failure => {
    if (failure === 'token') binding.charityToken.mockResolvedValue(executorAddress);
    if (failure === 'decimals') token.decimals.mockResolvedValue(18n);
    if (failure === 'confirmations') provider.getBlockNumber.mockResolvedValue(1);
    if (failure === 'rpc') token.totalSupply.mockRejectedValue(new Error('RPC unavailable'));
    await expect(readTreasuryChainSnapshot([])).rejects.toBeInstanceOf(Error);
  });

  it('nguồn trùng bị từ chối trước RPC', async () => {
    await expect(readTreasuryChainSnapshot([source(), source()])).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
    expect(mocks.context).not.toHaveBeenCalled();
  });
  it('501 nguồn hợp lệ không bị cắt tại giới hạn cũ', async () => {
    const sources = Array.from({ length: 501 }, (_, index) => source({ sourceKey: id(String(index)), orderCode: String(12345 + index) }));
    expect(await readTreasuryChainSnapshot(sources)).toMatchObject({ unmintedDepositsVnd: '50100000', mintEvidenceComplete: true });
    expect(token.isProcessedOrderCode).toHaveBeenCalledTimes(501); expect(token.totalSupply).toHaveBeenCalledOnce();
  });
  it('hết thời gian đọc không công bố tổng chờ mint một phần', async () => {
    expect(await readTreasuryChainSnapshot([source()], Date.now() - 1)).toMatchObject({ unmintedDepositsVnd: null, mintEvidenceComplete: false, issues: ['MINT_READ_DEADLINE'] });
    expect(token.isProcessedOrderCode).not.toHaveBeenCalled();
  });

  it.each([{ amountVnd: '0' }, { amountVnd: (2n ** 256n).toString() }, { amountVnd: '1.5' }, { walletAddress: 'bad' }, { orderCode: '-1' }, { sourceKey: 'bad' }])('nguồn sai %j không tạo khoản cộng giả', async changes => {
    expect(await readTreasuryChainSnapshot([source(changes)])).toMatchObject({ unmintedDepositsVnd: null, mintEvidenceComplete: false, issues: ['MINT_SOURCE_INVALID'] });
    expect(token.isProcessedOrderCode).not.toHaveBeenCalled();
  });

  it('số lớn giữ nguyên độ chính xác BigInt', async () => {
    const amount = '9007199254740993000'; token.totalSupply.mockResolvedValue(BigInt(amount));
    expect(await readTreasuryChainSnapshot([source({ amountVnd: amount })])).toMatchObject({ unmintedDepositsVnd: amount, dctSupplyVnd: amount });
  });
  it('cấu hình deployment đổi giữa RPC thì không công bố snapshot cũ', async () => {
    token.totalSupply.mockImplementation(async () => { vi.stubEnv('BLOCKCHAIN_CHAIN_ID', '1'); return 200000n; });
    await expect(readTreasuryChainSnapshot([])).rejects.toMatchObject({ errorCode: 'CHAIN_UNCONFIRMED' });
  });
  it('không vượt bốn nguồn RPC đồng thời', async () => {
    let active = 0; let maximum = 0;
    token.isProcessedOrderCode.mockImplementation(async () => { active += 1; maximum = Math.max(maximum, active);
      await new Promise(resolve => setTimeout(resolve, 1)); active -= 1; return false; });
    const sources = Array.from({ length: 12 }, (_, index) => source({ sourceKey: id(String(index)), orderCode: String(12345 + index) }));
    expect(await readTreasuryChainSnapshot(sources)).toMatchObject({ unmintedDepositsVnd: '1200000', mintEvidenceComplete: true });
    expect(maximum).toBe(4);
  });

  it('lô sau restart giữ block cũ dù head tiến; không cộng lại tổng cung giữa lô', async () => {
    const first = await readTreasuryChainSnapshot([source()]);
    const restored = JSON.parse(JSON.stringify(first)) as TreasuryChainAnchor;
    Object.assign(restored, { dctSupplyVnd: '999999999', vaultLimitVnd: '999999999' });
    provider.getBlockNumber.mockResolvedValue(150);
    token.totalSupply.mockImplementation(async ({ blockTag }: { blockTag: number }) => blockTag === 100 ? 200000n : 300000n);
    const second = await readTreasuryChainSnapshot([source({ sourceKey: id('second'), orderCode: '12346', amountVnd: '200000' })], Date.now() + 45000, restored);
    expect(first).toMatchObject(anchor());
    expect(second).toMatchObject({ ...anchor(), dctSupplyVnd: '200000', vaultLimitVnd: '500000', unmintedDepositsVnd: '200000', mintEvidenceComplete: true });
    expect(BigInt(first.unmintedDepositsVnd!) + BigInt(second.unmintedDepositsVnd!)).toBe(300000n);
    expect(token.isProcessedOrderCode).toHaveBeenLastCalledWith(id('12346'), { blockTag: 100 });
    expect(binding.charityToken).toHaveBeenLastCalledWith({ blockTag: 100 });
    expect(vault.vaultBalance).toHaveBeenLastCalledWith({ blockTag: 100 });
  });

  it.each([
    { blockNumber: -1 }, { blockNumber: 1.5 }, { blockNumber: Number.MAX_SAFE_INTEGER + 1 },
    { blockHash: 'bad' }, { chainId: 0 }, { chainId: 1.5 },
    { tokenAddress: 'bad' }, { vaultAddress: '0x0000000000000000000000000000000000000000' },
    { executorAddress: 'bad' }
  ])('mốc lưu sai cấu trúc %j bị từ chối trước RPC', async changes => {
    await expect(readTreasuryChainSnapshot([source()], Date.now() + 45000, anchor(changes))).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
    expect(mocks.context).not.toHaveBeenCalled();
  });

  it.each([
    { chainId: 1 }, { vaultAddress: walletAddress }, { tokenAddress: walletAddress }, { executorAddress: walletAddress }
  ])('mốc thuộc deployment khác %j không được nối vào lần đọc mới', async changes => {
    await expect(readTreasuryChainSnapshot([source()], Date.now() + 45000, anchor(changes))).rejects.toMatchObject({ errorCode: 'CHAIN_BINDING_MISMATCH' });
    expect(token.isProcessedOrderCode).not.toHaveBeenCalled();
  });

  it.each(['head-lùi', 'confirmations-tăng'])('chưa đủ confirmations cho mốc đã lưu khi %s', async failure => {
    if (failure === 'head-lùi') provider.getBlockNumber.mockResolvedValue(110);
    else mocks.context.mockResolvedValue({ chainId: 80002, vaultAddress, confirmations: 13, executor: { target: executorAddress }, provider });
    await expect(readTreasuryChainSnapshot([source()], Date.now() + 45000, anchor())).rejects.toMatchObject({ errorCode: 'CHAIN_UNCONFIRMED' });
    expect(token.isProcessedOrderCode).not.toHaveBeenCalled();
  });

  it('reorg xảy ra trước resume thì loại mốc trước khi kiểm mint', async () => {
    await expect(readTreasuryChainSnapshot([source()], Date.now() + 45000, anchor({ blockHash: id('oldfork') }))).rejects.toMatchObject({ errorCode: 'CHAIN_UNCONFIRMED' });
    expect(token.isProcessedOrderCode).not.toHaveBeenCalled();
  });

  it('reorg xảy ra trong lô resume thì không trả kết quả một phần', async () => {
    provider.getBlock.mockResolvedValueOnce({ hash: id('block100'), timestamp: 1790550000 }).mockResolvedValue({ hash: id('fork100'), timestamp: 1790550000 });
    await expect(readTreasuryChainSnapshot([source()], Date.now() + 45000, anchor())).rejects.toMatchObject({ errorCode: 'CHAIN_UNCONFIRMED' });
  });

  it('receipt sau block mốc vẫn chưa nằm trong tổng tại mốc đó dù head mới đã xác nhận', async () => {
    provider.getBlockNumber.mockResolvedValue(150);
    token.isProcessedOrderCode.mockResolvedValue(false);
    const result = await readTreasuryChainSnapshot([source({ transactionHash: id('mint-later') })], Date.now() + 45000, anchor());
    expect(result).toMatchObject({ blockNumber: 100, unmintedDepositsVnd: '100000' });
    expect(provider.getTransactionReceipt).not.toHaveBeenCalled();
  });

  it('hết hạn đọc lô không trả số tiền chưa mint bằng 0', async () => {
    expect(await readTreasuryChainSnapshot([source()], Date.now() - 1, anchor())).toMatchObject({
      blockNumber: 100, unmintedDepositsVnd: null, mintEvidenceComplete: false, issues: ['MINT_READ_DEADLINE']
    });
    expect(token.isProcessedOrderCode).not.toHaveBeenCalled();
  });

  it('mốc null từ lưu trữ lỗi bị từ chối, không chọn block hiện tại', async () => {
    await expect(readTreasuryChainSnapshot([], Date.now() + 45000, null as unknown as TreasuryChainAnchor)).rejects.toMatchObject({ errorCode: 'PAYOUT_UNVERIFIED' });
    expect(mocks.context).not.toHaveBeenCalled();
  });

  it('RPC mất lịch sử block mốc không được chuyển sang head hiện tại', async () => {
    provider.getBlockNumber.mockResolvedValue(150);
    provider.getBlock.mockResolvedValue(null);
    await expect(readTreasuryChainSnapshot([], Date.now() + 45000, anchor())).rejects.toMatchObject({ errorCode: 'CHAIN_UNCONFIRMED' });
    expect(provider.getBlock).toHaveBeenCalledWith(100);
    expect(token.totalSupply).not.toHaveBeenCalled();
  });

  it('block 0 hợp lệ vẫn được giữ khi đọc lô rỗng, không bị coi là thiếu mốc', async () => {
    const genesis = anchor({ blockNumber: 0, blockHash: id('block0') });
    expect(await readTreasuryChainSnapshot([], Date.now() + 45000, genesis)).toMatchObject({ ...genesis, unmintedDepositsVnd: '0', mintEvidenceComplete: true });
    expect(token.totalSupply).toHaveBeenCalledWith({ blockTag: 0 });
  });
});
