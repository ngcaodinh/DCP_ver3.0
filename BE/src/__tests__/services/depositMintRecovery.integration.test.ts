import { Interface, id } from 'ethers';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ getNetwork: vi.fn(), getBlockNumber: vi.fn(), getBlock: vi.fn(), getCode: vi.fn(),
  getLogs: vi.fn(), getTransactionReceipt: vi.fn(), destroy: vi.fn(), decimals: vi.fn(), processed: vi.fn(), mint: vi.fn() }));
vi.mock('ethers', async importOriginal => ({ ...await importOriginal<typeof import('ethers')>(),
  JsonRpcProvider: function () { return mocks; },
  Contract: function () { return { decimals: mocks.decimals, isProcessedOrderCode: mocks.processed }; } }));
vi.mock('../../services/blockchainMintService', () => ({ mintTokenForDeposit: mocks.mint }));
vi.mock('../../config/logger', () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
import { DepositTransactionModel, createDepositTransaction, findDepositTransactionByOrderCode, type DepositTransaction } from '../../models/depositModel';
import { recoverDepositMintReceipt } from '../../services/depositService';
const tokenAddress = '0x1111111111111111111111111111111111111111';
const walletAddress = '0x2222222222222222222222222222222222222222';
const orderCode = '12345';
const abi = new Interface(['event MintedByBackend(address indexed receiver,uint256 amount,string orderCode)']);
let mongo: MongoMemoryServer;

/** Nguồn đã claim nhưng thiếu receipt; chỉ dùng Mongo test và transport RPC giả lập. */
async function seed(changes: Partial<DepositTransaction> = {}) {
  const old = new Date(Date.now() - 120000);
  return createDepositTransaction({ id: 'recovery', orderCode, userId: 'user', walletAddress, amountVnd: 100000, tokenAmount: 100000,
    paymentUrl: 'https://pay.example', status: 'PAYMENT_CONFIRMED', onChainTransactionHash: null,
    payosTransactionId: 'bank-reference', failureReason: null, correlationId: 'test', createdAt: old, updatedAt: old,
    paymentConfirmedAt: old, mintCompletedAt: null, webhookProcessedAt: old, mintChainId: 80002, mintTokenAddress: tokenAddress, ...changes });
}

describe('Khôi phục receipt: service, parser ABI và CAS Mongo thật', () => {
  beforeAll(async () => {
    mongo = await MongoMemoryServer.create(); await mongoose.connect(mongo.getUri()); await DepositTransactionModel.init();
    vi.stubEnv('BLOCKCHAIN_RPC_URL', 'http://localhost:8545'); vi.stubEnv('BLOCKCHAIN_CHAIN_ID', '80002');
    vi.stubEnv('CHARITY_TOKEN_CONTRACT_ADDRESS', tokenAddress);
  });
  afterAll(async () => { vi.unstubAllEnvs(); await mongoose.disconnect(); await mongo.stop(); });
  beforeEach(async () => {
    vi.resetAllMocks(); await DepositTransactionModel.deleteMany({});
    const log = { address: tokenAddress, ...abi.encodeEventLog(abi.getEvent('MintedByBackend')!, [walletAddress, 100000n, orderCode]),
      transactionHash: id('mint'), blockNumber: 80, blockHash: id('block80'), removed: false };
    mocks.getNetwork.mockResolvedValue({ chainId: 80002n }); mocks.getBlockNumber.mockResolvedValue(101);
    mocks.getBlock.mockImplementation(async (block: number) => ({ hash: id(`block${block}`), timestamp: 1790571000 }));
    mocks.getCode.mockImplementation(async (_address: string, block: number) => block < 40 ? '0x' : '0x60016000');
    mocks.decimals.mockResolvedValue(0n); mocks.processed.mockImplementation(async (_order: string, { blockTag }: { blockTag: number }) => blockTag >= 80);
    mocks.getLogs.mockResolvedValue([log]);
    mocks.getTransactionReceipt.mockResolvedValue({ hash: id('mint'), status: 1, blockNumber: 80, blockHash: id('block80'), logs: [log] });
  });

  it.each(['PAYMENT_CONFIRMED', 'FAILED'] as const)('khôi phục %s chỉ từ receipt đã xác minh, không mint lại', async status => {
    const previous = await seed({ status, failureReason: status === 'FAILED' ? 'Mint token thất bại: timeout' : null });
    expect(await recoverDepositMintReceipt(previous)).toMatchObject({ status: 'MINT_COMPLETED', onChainTransactionHash: id('mint'), failureReason: null });
    expect(await findDepositTransactionByOrderCode(orderCode)).toMatchObject({ status: 'MINT_COMPLETED', onChainTransactionHash: id('mint'),
      amountVnd: previous.amountVnd, payosTransactionId: previous.payosTransactionId, mintChainId: 80002, mintTokenAddress: tokenAddress });
    expect(mocks.mint).not.toHaveBeenCalled();
  });

  it.each([{ mintChainId: null }, { mintTokenAddress: null }, { paymentConfirmedAt: new Date() }, { status: 'PENDING_PAYMENT' as const }])(
    'nguồn chưa đủ điều kiện %j không khởi động RPC', async changes => {
      const previous = await seed(changes);
      expect(await recoverDepositMintReceipt(previous)).toEqual(previous);
      expect(mocks.getNetwork).not.toHaveBeenCalled(); expect(mocks.mint).not.toHaveBeenCalled();
    }
  );

  it('hai yêu cầu phục hồi đồng thời chỉ một bên đọc chain, kết quả giữ một receipt', async () => {
    const previous = await seed();
    await Promise.all([recoverDepositMintReceipt(previous), recoverDepositMintReceipt(previous)]);
    expect(mocks.getNetwork).toHaveBeenCalledOnce();
    expect(await findDepositTransactionByOrderCode(orderCode)).toMatchObject({ status: 'MINT_COMPLETED', onChainTransactionHash: id('mint') });
    expect(mocks.mint).not.toHaveBeenCalled();
  });

  it('RPC thiếu lịch sử giữ trạng thái gốc và cooldown ngăn polling gọi lại ngay', async () => {
    const previous = await seed(); mocks.getCode.mockRejectedValue(new Error('archive unavailable'));
    expect(await recoverDepositMintReceipt(previous)).toMatchObject({ status: 'PAYMENT_CONFIRMED', onChainTransactionHash: null });
    const current = await findDepositTransactionByOrderCode(orderCode);
    await recoverDepositMintReceipt(current!);
    expect(mocks.getNetwork).toHaveBeenCalledOnce(); expect(mocks.mint).not.toHaveBeenCalled();
    expect(current?.mintRecoveryCheckedAt).toBeInstanceOf(Date);
    await DepositTransactionModel.updateOne({ orderCode }, { $set: { mintRecoveryCheckedAt: new Date(Date.now() - 60001) } });
    await recoverDepositMintReceipt((await findDepositTransactionByOrderCode(orderCode))!);
    expect(mocks.getNetwork).toHaveBeenCalledTimes(2);
  });

  it('không lưu receipt nếu tuple nguồn đã đổi trong lúc RPC chạy', async () => {
    const previous = await seed();
    mocks.getTransactionReceipt.mockImplementationOnce(async () => {
      await DepositTransactionModel.updateOne({ orderCode }, { $set: { amountVnd: 200000, tokenAmount: 200000 } });
      return { hash: id('mint'), status: 1, blockNumber: 80, blockHash: id('block80'), logs: await mocks.getLogs() };
    });
    expect(await recoverDepositMintReceipt(previous)).toMatchObject({ status: 'PAYMENT_CONFIRMED', amountVnd: 200000, onChainTransactionHash: null });
    expect(mocks.mint).not.toHaveBeenCalled();
  });
});
