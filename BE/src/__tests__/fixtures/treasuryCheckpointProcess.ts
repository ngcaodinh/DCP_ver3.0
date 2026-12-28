import mongoose from 'mongoose';

/** Chỉ nhận URI Mongo một seed loopback; directConnection chặn discovery sang host do server trả về. */
function isLoopbackMongoUri(uri: string): boolean {
  try {
    const parsed = new URL(uri);
    return parsed.protocol === 'mongodb:' && parsed.hostname === '127.0.0.1' && /^\d+$/.test(parsed.port)
      && Number(parsed.port) > 0 && Number(parsed.port) <= 65535 && !parsed.username && !parsed.password;
  } catch { return false; }
}

/** Fixture tiến trình riêng: không nạp dotenv, không nhận khóa hoặc endpoint thật. */
async function main() {
  const uri = process.env.QFGOV_PROCESS_MONGO || ''; const transport = process.env.QFGOV_PROCESS_TRANSPORT || '';
  if (!process.send || process.env.NODE_ENV !== 'test' || !isLoopbackMongoUri(uri)
    || !/^http:\/\/127\.0\.0\.1:[0-9]+$/.test(transport)) throw new Error('Chỉ chạy fixture bằng IPC với Mongo/transport loopback.');
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.origin === transport && url.pathname === '/rpc' && init?.method === 'POST') return originalFetch(input, init);
    if (url.origin !== 'https://qfgov-payos.invalid' || init?.method !== 'GET'
      || !['/v1/payouts', '/v1/payouts-account/balance'].includes(url.pathname)) throw new Error('Chặn fetch ngoài fixture.');
    return originalFetch(`${transport}${url.pathname}${url.search}`, init);
  };
  await mongoose.connect(uri, { autoIndex: false, directConnection: true });
  // tsx/cjs hook resolve được require CJS của source .ts; dynamic import sẽ chuyển sang ESM loader và mất extension.
  const { startTreasuryReconciliationWorker, stopTreasuryReconciliationWorker }: typeof import('../../workers/treasuryReconciliationWorker') = require('../../workers/treasuryReconciliationWorker');
  const { TreasuryIncomingCheckpointModel }: typeof import('../../models/treasuryReconciliationCheckpointModel') = require('../../models/treasuryReconciliationCheckpointModel');
  const { assertTreasuryCheckpointIndexes }: typeof import('../../config/treasuryCheckpointIndexes') = require('../../config/treasuryCheckpointIndexes');
  await assertTreasuryCheckpointIndexes();
  process.send({ type: 'ready', pid: process.pid });
  // Parent yêu cầu từng chu kỳ; đây là worker thật, không gọi service giả hoặc tự sửa phase.
  let active = false;
  process.on('message', message => {
    if (!message || typeof message !== 'object' || !('type' in message) || message.type !== 'cycle' || active) return;
    active = true;
    void (async () => {
      startTreasuryReconciliationWorker(); await stopTreasuryReconciliationWorker();
      const run = await TreasuryIncomingCheckpointModel.findOne({ active: true }).select('runId phase revision leaseId').lean();
      active = false; process.send?.({ type: 'cycle_done', pid: process.pid, run: run || null });
    })().catch(() => { process.send?.({ type: 'failed', pid: process.pid }); process.exitCode = 1; });
  });
}
void main().catch(error => {
  // Parent chỉ nhận lỗi của fixture có allowlist env, đủ chẩn đoán mà không chạm cấu hình thật.
  const message = error instanceof Error ? error.message : 'Fixture process thất bại.';
  process.send?.({ type: 'failed', pid: process.pid, message });
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
  process.disconnect?.();
});
