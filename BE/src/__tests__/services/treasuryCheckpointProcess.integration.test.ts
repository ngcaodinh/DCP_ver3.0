import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fork, type ChildProcess } from 'node:child_process';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { DisbursementMongoModel } from '../../models/disbursementModel';
import { TreasuryIncomingCheckpointModel, TreasuryPayoutCheckpointPageModel, TreasuryPayoutSeenSourceModel } from '../../models/treasuryReconciliationCheckpointModel';
import { TreasuryReconciliationSnapshotModel } from '../../models/treasuryReconciliationSnapshotModel';
import '../../services/treasuryReconciliationCycle.service';
import { createTreasuryProcessTransport, processChain } from '../fixtures/treasuryProcessTransport';

interface ChildMessage { type: string; pid?: number; message?: string; run?: { runId: string; phase: string; revision: number; leaseId: string | null } | null; }
interface ChildHandle { child: ChildProcess; messages: ChildMessage[]; output: string; exited: boolean; }
let mongo: MongoMemoryReplSet; let transport: Awaited<ReturnType<typeof createTreasuryProcessTransport>>;
const children: ChildHandle[] = [];

/** Chờ event của child mà không dùng matcher Vitest ngoài lifecycle của một test. */
async function waitForChildState(predicate: () => boolean, timeout: number, failureMessage: () => string): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(failureMessage());
    await delay(50);
  }
}

/** Khởi tạo child bằng allowlist env và đợi IPC sẵn sàng trước khi gửi chu kỳ. */
async function launch(): Promise<ChildHandle> {
  // Chỉ truyền biến hệ điều hành cần thiết và cấu hình test; không kế thừa môi trường deploy hoặc NODE_OPTIONS.
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['SystemRoot', 'WINDIR', 'PATH', 'TEMP', 'TMP', 'TMPDIR']) if (process.env[key]) env[key] = process.env[key];
  Object.assign(env, { NODE_ENV: 'test', LOG_FILE_ENABLED: 'false', ENABLE_EMERGENCY_PAYOUT_WORKER: 'false',
    ENABLE_TREASURY_RECONCILIATION_WORKER: 'true', QFGOV_PROCESS_MONGO: mongo.getUri(), QFGOV_PROCESS_TRANSPORT: transport.url,
    BLOCKCHAIN_RPC_URL: `${transport.url}/rpc`, BLOCKCHAIN_CHAIN_ID: String(processChain.chainId), EMERGENCY_CONFIRMATIONS: '12',
    EMERGENCY_RESERVE_VAULT_ADDRESS: processChain.vault, DISBURSEMENT_EXECUTOR_ADDRESS: processChain.executor,
    COMMITTEE_GOVERNANCE_ADDRESS: processChain.governance, CHARITY_TOKEN_CONTRACT_ADDRESS: processChain.token,
    CHARITY_TOKEN_ADDRESS: processChain.token, PAYOS_TREASURY_ACCOUNT_NUMBER: 'process-test-account', PAYOS_CHECKSUM_KEY: 'test-checksum-only',
    PAYOS_TRANSFER_CLIENT_ID: 'test-client-only', PAYOS_TRANSFER_API_KEY: 'test-api-only',
    PAYOS_TRANSFER_API_URL: 'https://qfgov-payos.invalid/v1/payouts', PAYOS_TRANSFER_TIMEOUT_MS: '30000' });
  const child = fork(resolve(__dirname, '../fixtures/treasuryCheckpointProcess.ts'), [], {
    cwd: resolve(__dirname, '../../..'), execArgv: ['-r', 'tsx/cjs'], env, stdio: ['ignore', 'pipe', 'pipe', 'ipc']
  });
  const handle: ChildHandle = { child, messages: [], output: '', exited: false }; children.push(handle);
  child.on('message', message => handle.messages.push(message as ChildMessage));
  child.on('error', error => { handle.messages.push({ type: 'failed', message: error.message }); });
  child.on('exit', () => { handle.exited = true; });
  for (const stream of [child.stdout, child.stderr]) stream?.on('data', data => { handle.output = (handle.output + data.toString()).slice(-6000); });
  await message(handle, 'ready'); return handle;
}

/** Nhận đúng thông điệp IPC kế tiếp, báo lỗi an toàn nếu fixture con đã dừng. */
async function message(handle: ChildHandle, type: string): Promise<ChildMessage> {
  let found: ChildMessage | undefined;
  await waitForChildState(() => {
    const failure = handle.messages.find(item => item.type === 'failed');
    if (handle.exited || failure) {
      throw new Error(`Child fixture thất bại: ${failure?.message || handle.output}`);
    }
    const index = handle.messages.findIndex(item => item.type === type);
    if (index >= 0) found = handle.messages.splice(index, 1)[0];
    return Boolean(found);
  }, 30000, () => `Child fixture không gửi ${type}: ${handle.output}`);
  return found!;
}

/** Chỉ dừng PID do chính suite tạo để mô phỏng crash process, không động đến tiến trình ngoài. */
async function kill(handle: ChildHandle) {
  if (handle.exited) return;
  // Chỉ kill handle do suite này tạo, không dò hoặc kill PID bên ngoài.
  handle.child.kill('SIGKILL');
  await waitForChildState(() => handle.exited, 10000, () => `Không thể dừng child fixture ${handle.child.pid}.`);
}

/** Yêu cầu một chu kỳ worker thật qua IPC để parent có thể dừng process giữa các bước. */
async function cycle(handle: ChildHandle) { handle.child.send({ type: 'cycle' }); return message(handle, 'cycle_done'); }

describe('G4 checkpoint tồn tại qua kill/restart process Node thật', () => {
  beforeAll(async () => {
    mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } }); await mongoose.connect(mongo.getUri());
    await Promise.all(Object.values(mongoose.models).map(model => model.init()));
    transport = await createTreasuryProcessTransport();
  });
  afterAll(async () => {
    // Một child lỗi cleanup không được làm bỏ qua các child khác, server hoặc Mongo do suite tạo.
    try {
      const results = await Promise.allSettled(children.map(kill));
      const failure = results.find(result => result.status === 'rejected');
      if (failure?.status === 'rejected') throw failure.reason;
    } finally {
      try { await transport?.close(); }
      finally { try { await mongoose.disconnect(); } finally { await mongo?.stop(); } }
    }
  });

  it('crash sau trang commit: giữ lease còn hạn, chờ Mongo hết lease rồi process mới tiếp tục và không publish đôi', async () => {
    await DisbursementMongoModel.collection.insertMany(Array.from({ length: 61 }, (_, index) => ({ requestId: `normal-${index + 1}`,
      chainId: processChain.chainId, executorAddress: processChain.executor, onChainRequestId: index + 1, onChainProjectId: 7,
      beneficiaryWalletAddress: processChain.beneficiary, beneficiaryBankAccount: { bankName: 'VIETCOMBANK', bankAccountNumber: 'process-test-recipient' },
      amount: 60000, status: 'EXECUTING', payosTransferAttemptCount: 1, transferIdempotencyKey: `normal-${index + 1}` })));
    const first = await launch();
    expect(await cycle(first)).toMatchObject({ run: { phase: 'MINT_COMPLETE', revision: 12, leaseId: null } });
    transport.state.gateFrom = 26; first.child.send({ type: 'cycle' });
    await expect.poll(() => transport.state.gated.size, { timeout: 30000, interval: 50 }).toBeGreaterThan(0);
    const committed = (await TreasuryIncomingCheckpointModel.findOne({ active: true }).lean())!;
    expect(committed).toMatchObject({ phase: 'PAYOUT', payout: { pageCount: 1, sourceCount: 25, unfinalizedPayoutsVnd: '1500000' } });
    expect(committed.leaseId).toBeTruthy(); expect(await TreasuryPayoutSeenSourceModel.countDocuments()).toBe(25);
    await kill(first); expect(first.exited).toBe(true);
    transport.state.gateFrom = null; transport.state.head = 211;
    await DisbursementMongoModel.updateMany({}, { $set: { amount: 60001 } });
    const second = await launch(); expect(second.child.pid).not.toBe(first.child.pid);
    const readsBefore = transport.state.payoutReads.length;
    expect(await cycle(second)).toMatchObject({ run: { revision: committed.revision, leaseId: committed.leaseId } });
    expect(transport.state.payoutReads).toHaveLength(readsBefore);
    expect(await TreasuryReconciliationSnapshotModel.countDocuments()).toBe(0);
    // Chờ lease thật 180 giây từ production service; không sửa expiresAt hoặc đồng hồ Mongo.
    const waitUntil = committed.leaseExpiresAt!.getTime() + 100;
    while (Date.now() < waitUntil) await delay(Math.min(1000, waitUntil - Date.now()));
    expect(await cycle(second)).toMatchObject({ run: null });
    const published = (await TreasuryReconciliationSnapshotModel.findOne({}).lean())!;
    expect(published).toMatchObject({ runId: committed.runId, blockNumber: 100, blockHash: committed.chain.blockHash,
      unfinalizedPayoutsVnd: '3660000', differenceVnd: null, status: 'INCOMPLETE' });
    const closed = (await TreasuryIncomingCheckpointModel.findOne({ runId: committed.runId }).lean())!;
    expect(closed).toMatchObject({ active: false, closeReason: 'PUBLISHED', mongo: committed.mongo, chain: committed.chain,
      payout: { sourceCount: 61, pageCount: 4, unfinalizedPayoutsVnd: '3660000' } });
    expect(await TreasuryPayoutSeenSourceModel.countDocuments()).toBe(61); expect(await TreasuryPayoutCheckpointPageModel.countDocuments()).toBe(4);
    for (let index = 1; index <= 25; index += 1) expect(transport.state.payoutReads.filter(value => value === `normal-${index}`)).toHaveLength(1);
    expect(transport.state.bankReads).toBe(1);
    expect(transport.state.requestBlockTags.length).toBeGreaterThanOrEqual(61);
    expect(new Set(transport.state.requestBlockTags)).toEqual(new Set(['0x64']));
    await kill(second);
    const third = await launch(); expect(third.child.pid).not.toBe(second.child.pid);
    expect(await TreasuryReconciliationSnapshotModel.findOne({}).lean()).toEqual(published);
    expect(await cycle(third)).toMatchObject({ run: { phase: 'MINT_COMPLETE', revision: 12 } });
    expect(await TreasuryReconciliationSnapshotModel.findOne({}).lean()).toEqual(published);
    expect(await TreasuryIncomingCheckpointModel.countDocuments({ closeReason: 'PUBLISHED' })).toBe(1);
    expect(await TreasuryIncomingCheckpointModel.countDocuments()).toBe(2); expect(transport.state.bankReads).toBe(1);
    expect(transport.state.methods.some(method => /send|sign/i.test(method))).toBe(false);
  }, 300000);
});
