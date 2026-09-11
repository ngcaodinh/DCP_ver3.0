export type PdfSigningMode = 'DEMO' | 'PRODUCTION';

export interface PdfSigningConfig {
  enabled: boolean;
  mode: PdfSigningMode;
  startAt: Date;
  batchMax: number;
  confirmTimeoutMs: number;
  pollIntervalMs: number;
  /** URL nội bộ của PDFBox sidecar; chỉ dùng để ký DEMO theo incremental update. */
  sidecarUrl: string;
  demoDaoP12Path: string;
  demoOrganizationP12Path: string;
  demoP12Passphrase: string;
  daoSignerUserId: string;
  vnpt: {
    baseUrl: string;
    serviceProviderId: string;
    serviceProviderPassword: string;
    daoUserId: string;
    daoSerialNumber: string;
    webhookSecret: string;
  };
}

const DEFAULT_BATCH_MAX = 50;
const DEFAULT_CONFIRM_TIMEOUT_MS = 300_000;
const DEFAULT_POLL_INTERVAL_MS = 3_000;

/** Đọc biến môi trường bắt buộc để feature không vô tình chạy với cấu hình thiếu. */
function readRequiredValue(variableName: string): string {
  const value = String(process.env[variableName] ?? '').trim();
  if (!value) throw new Error(`${variableName} là bắt buộc khi bật PDF signing.`);
  return value;
}

/** Phân tích số nguyên dương, đồng thời chặn giá trị cấu hình quá nhỏ hoặc không hợp lệ. */
function readPositiveInteger(variableName: string, fallback: number, minimum: number): number {
  const value = Number(process.env[variableName] ?? fallback);
  if (!Number.isInteger(value) || value < minimum) throw new Error(`${variableName} phải là số nguyên không nhỏ hơn ${minimum}.`);
  return value;
}

/** Đọc cấu hình ký PDF theo nguyên tắc fail-closed cho môi trường production. */
export function getPdfSigningConfig(): PdfSigningConfig {
  const enabled = String(process.env.PDF_SIGNING_ENABLED ?? 'false').toLowerCase() === 'true';
  if (!enabled) {
    return {
      enabled: false,
      mode: 'DEMO',
      startAt: new Date(0),
      batchMax: DEFAULT_BATCH_MAX,
      confirmTimeoutMs: DEFAULT_CONFIRM_TIMEOUT_MS,
      pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
      sidecarUrl: '',
      demoDaoP12Path: '',
      demoOrganizationP12Path: '',
      demoP12Passphrase: '',
      daoSignerUserId: '',
      vnpt: { baseUrl: '', serviceProviderId: '', serviceProviderPassword: '', daoUserId: '', daoSerialNumber: '', webhookSecret: '' }
    };
  }
  const mode = String(process.env.PDF_SIGNING_MODE ?? 'DEMO').trim().toUpperCase() as PdfSigningMode;
  if (!['DEMO', 'PRODUCTION'].includes(mode)) throw new Error('PDF_SIGNING_MODE phải là DEMO hoặc PRODUCTION.');

  const startAt = new Date(String(process.env.PDF_SIGNING_START_AT ?? '1970-01-01T00:00:00.000Z'));
  if (Number.isNaN(startAt.getTime())) throw new Error('PDF_SIGNING_START_AT phải là ISO date hợp lệ.');

  const config: PdfSigningConfig = {
    enabled,
    mode,
    startAt,
    batchMax: readPositiveInteger('PDF_SIGNING_BATCH_MAX', DEFAULT_BATCH_MAX, 1),
    confirmTimeoutMs: readPositiveInteger('PDF_SIGNING_CONFIRM_TIMEOUT_MS', DEFAULT_CONFIRM_TIMEOUT_MS, 1_000),
    pollIntervalMs: readPositiveInteger('PDF_SIGNING_POLL_INTERVAL_MS', DEFAULT_POLL_INTERVAL_MS, 500),
    sidecarUrl: String(process.env.PDF_SIGNING_SIDECAR_URL ?? 'http://pdf-signing-sidecar:8080').trim().replace(/\/$/, ''),
    demoDaoP12Path: String(process.env.DEMO_SIGNING_P12_PATH_DAO ?? '').trim(),
    demoOrganizationP12Path: String(process.env.DEMO_SIGNING_P12_PATH_ORG ?? '').trim(),
    demoP12Passphrase: String(process.env.DEMO_SIGNING_P12_PASSPHRASE ?? ''),
    daoSignerUserId: String(process.env.PDF_SIGNING_DAO_SIGNER_USER_ID ?? '').trim(),
    vnpt: {
      baseUrl: String(process.env.VNPT_SMARTCA_BASE_URL ?? '').trim().replace(/\/$/, ''),
      serviceProviderId: String(process.env.VNPT_SMARTCA_SP_ID ?? '').trim(),
      serviceProviderPassword: String(process.env.VNPT_SMARTCA_SP_PASSWORD ?? ''),
      daoUserId: String(process.env.VNPT_SMARTCA_DAO_USER_ID ?? '').trim(),
      daoSerialNumber: String(process.env.VNPT_SMARTCA_DAO_SERIAL ?? '').trim(),
      webhookSecret: String(process.env.VNPT_SMARTCA_WEBHOOK_SECRET ?? '')
    }
  };

  if (mode === 'DEMO') {
    if (!config.demoDaoP12Path || !config.demoOrganizationP12Path || !config.demoP12Passphrase) {
      throw new Error('DEMO signing yêu cầu DEMO_SIGNING_P12_PATH_DAO, DEMO_SIGNING_P12_PATH_ORG và DEMO_SIGNING_P12_PASSPHRASE.');
    }
    if (!config.sidecarUrl.startsWith('http://') && !config.sidecarUrl.startsWith('https://')) {
      throw new Error('PDF_SIGNING_SIDECAR_URL pháº£i lÃ  URL HTTP hợp lệ.');
    }
    return config;
  }

  readRequiredValue('VNPT_SMARTCA_BASE_URL');
  readRequiredValue('VNPT_SMARTCA_SP_ID');
  readRequiredValue('VNPT_SMARTCA_SP_PASSWORD');
  readRequiredValue('VNPT_SMARTCA_DAO_USER_ID');
  readRequiredValue('VNPT_SMARTCA_DAO_SERIAL');
  readRequiredValue('VNPT_SMARTCA_WEBHOOK_SECRET');
  if (!config.vnpt.baseUrl.startsWith('https://')) throw new Error('VNPT_SMARTCA_BASE_URL phải dùng HTTPS.');
  throw new Error('PRODUCTION_SIGNING_NOT_SUPPORTED');
}
