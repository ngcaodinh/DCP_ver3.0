import crypto from 'crypto';
import { ApplicationError } from '../utils/applicationError';

let cachedSnapshotEncryptionKey: Buffer | null = null;

/** Đọc đúng khoá AES-256 của snapshot, fail-closed để purge không thể tạo bản lưu dạng plaintext. */
function getSnapshotEncryptionKey(): Buffer {
  if (cachedSnapshotEncryptionKey) return cachedSnapshotEncryptionKey;
  const key = String(process.env.FEEDBACK_PURGE_SNAPSHOT_ENCRYPTION_KEY || '').trim().replace(/^0x/, '');
  if (!/^[0-9a-fA-F]{64}$/.test(key)) {
    throw new ApplicationError('Thiếu FEEDBACK_PURGE_SNAPSHOT_ENCRYPTION_KEY AES-256 hợp lệ.', 503, 'ENCRYPTION_FAILED');
  }
  cachedSnapshotEncryptionKey = Buffer.from(key, 'hex');
  return cachedSnapshotEncryptionKey;
}

/** Mã hoá JSON snapshot bằng AES-256-GCM với IV mới cho từng bản ghi. */
export function encryptFeedbackPurgeSnapshot(payload: unknown): string {
  const iv = crypto.randomBytes(12);
  try {
    const cipher = crypto.createCipheriv('aes-256-gcm', getSnapshotEncryptionKey(), iv);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
    return `${iv.toString('hex')}:${ciphertext.toString('hex')}:${cipher.getAuthTag().toString('hex')}`;
  } catch (error) {
    if (error instanceof ApplicationError) throw error;
    throw new ApplicationError('Không thể mã hoá feedback purge snapshot.', 500, 'ENCRYPTION_FAILED');
  }
}

/** Giải mã JSON chỉ sau khi dual-control service đã cấp quyền đọc snapshot cụ thể. */
export function decryptFeedbackPurgeSnapshot<T>(encryptedPayload: string): T {
  const [ivHex, ciphertextHex, authTagHex] = encryptedPayload.split(':');
  if (!ivHex || !ciphertextHex || !authTagHex) {
    throw new ApplicationError('Định dạng feedback purge snapshot không hợp lệ.', 500, 'ENCRYPTION_FAILED');
  }
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', getSnapshotEncryptionKey(), Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(authTagHex, 'hex'));
    const plaintext = Buffer.concat([decipher.update(Buffer.from(ciphertextHex, 'hex')), decipher.final()]).toString('utf8');
    return JSON.parse(plaintext) as T;
  } catch (error) {
    if (error instanceof ApplicationError) throw error;
    throw new ApplicationError('Không thể giải mã feedback purge snapshot.', 500, 'ENCRYPTION_FAILED');
  }
}

/** Reset cache chỉ dành cho test để mỗi ca có thể cấp khoá cô lập. */
export function resetFeedbackPurgeSnapshotEncryptionKeyForTest(): void {
  cachedSnapshotEncryptionKey = null;
}
