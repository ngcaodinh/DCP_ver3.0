import { getLogger } from '../config/logger';
import { getPdfSigningConfig } from '../config/pdfSigningConfig';
import { closeCertificateSigningQueue, getCertificateSigningQueue } from '../queues/certificateSigningQueue';
import { processCertificateSigningBatch, reconcileCertificateSigningBatches } from '../services/certificateSigning.service';

let started = false;
let reconciliationTimer: NodeJS.Timeout | null = null;
const SIGNING_WORKER_CONCURRENCY = 4;
const SIGNING_RECOVERY_INTERVAL_MS = 60_000;
const SIGNING_CLAIM_STALE_MS = 15 * 60_000;

/** Khôi phục batch active không có job Redis và claim cũ trước khi người ký phải thao tác lại. */
async function reconcileSigningWorker(): Promise<void> {
  const batches = await reconcileCertificateSigningBatches(new Date(Date.now() - SIGNING_CLAIM_STALE_MS));
  for (const batch of batches) await getCertificateSigningQueue()?.add({ batchId: batch.batchId }, { jobId: `certificate-signing:${batch.batchId}` });
}

/** Worker duy nhất xử lý batch; Bull dedupe theo batchId để restart không ký song song. */
export function startCertificateSigningWorker(): void {
  if (started) return;
  if (!getPdfSigningConfig().enabled) return;
  const queue = getCertificateSigningQueue();
  if (!queue) {
    getLogger().warn('Certificate signing worker không khởi động vì Redis chưa sẵn sàng.');
    return;
  }
  started = true;
  queue.process(SIGNING_WORKER_CONCURRENCY, async job => { await processCertificateSigningBatch(job.data.batchId); });
  queue.on('error', error => getLogger().error('Certificate signing queue error.', { errorMessage: error.message }));
  if (!reconciliationTimer) reconciliationTimer = setInterval(() => { void reconcileSigningWorker().catch(error => getLogger().error('Certificate signing reconciliation failed.', { errorMessage: error instanceof Error ? error.message : 'UNKNOWN_ERROR' })); }, SIGNING_RECOVERY_INTERVAL_MS);
  void reconcileSigningWorker().catch(error => getLogger().error('Certificate signing reconciliation failed.', { errorMessage: error instanceof Error ? error.message : 'UNKNOWN_ERROR' }));
}

export async function stopCertificateSigningWorker(): Promise<void> {
  started = false;
  if (reconciliationTimer) clearInterval(reconciliationTimer);
  reconciliationTimer = null;
  await closeCertificateSigningQueue();
}
