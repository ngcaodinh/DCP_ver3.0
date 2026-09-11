import { getPdfSigningConfig } from '../../config/pdfSigningConfig';
import { DemoPdfSigningProvider } from './demoPdfSigningProvider';
import type { PdfSigningProvider } from './pdfSigningProvider.types';

/** Chỉ chọn implementation khi feature đã được cấu hình; production không có provider giả. */
export function createPdfSigningProvider(): PdfSigningProvider {
  const config = getPdfSigningConfig();
  if (!config.enabled) throw new Error('SIGNING_DISABLED');
  if (config.mode === 'DEMO') return new DemoPdfSigningProvider();
  throw new Error('VNPT_PROVIDER_NOT_CONFIGURED');
}
