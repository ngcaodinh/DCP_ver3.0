import { GridFSBucket } from 'mongodb';
import mongoose from 'mongoose';

const SIGNED_PDF_FILES_COLLECTION = 'signedCertificatePdfs.files';
let immutableKeyIndexPromise: Promise<void> | null = null;

export interface SignedPdfArtifactMetadata {
  certificateId: string;
  signerRole: 'FUND_ISSUER' | 'IMPLEMENTING_ORG';
  inputSha256: string;
  certSubject: string;
  signedAt: Date;
  tsaUsed: boolean;
  padesLevel: 'B-B' | 'B-T' | 'B-LT';
}

export interface SignedPdfArtifact {
  pdf: Buffer;
  metadata: SignedPdfArtifactMetadata | null;
}

export interface SignedPdfStore {
  put(key: string, pdf: Buffer, metadata: SignedPdfArtifactMetadata): Promise<void>;
  get(key: string): Promise<Buffer | null>;
  getArtifact(key: string): Promise<SignedPdfArtifact | null>;
}

/** Tạo GridFS bucket chỉ sau khi MongoDB đã kết nối để không dùng database chưa sẵn sàng. */
function getSignedPdfBucket(): GridFSBucket {
  if (!mongoose.connection.db) throw new Error('SIGNED_PDF_STORAGE_UNAVAILABLE');
  return new GridFSBucket(mongoose.connection.db, { bucketName: 'signedCertificatePdfs' });
}

/** Tạo unique index theo filename để hai worker không thể cùng ghi đè một khóa PDF đã ký. */
function ensureImmutableKeyIndex(): Promise<void> {
  if (!mongoose.connection.db) throw new Error('SIGNED_PDF_STORAGE_UNAVAILABLE');
  if (!immutableKeyIndexPromise) {
    immutableKeyIndexPromise = mongoose.connection.db
      .collection(SIGNED_PDF_FILES_COLLECTION)
      .createIndex({ filename: 1 }, { unique: true, name: 'uniq_signed_certificate_pdf_key' })
      .then(() => undefined)
      .catch(error => {
        immutableKeyIndexPromise = null;
        throw error;
      });
  }
  return immutableKeyIndexPromise;
}

/** Lưu PDF theo khóa bất biến; khóa đã tồn tại luôn bị từ chối để không ghi đè chữ ký hợp lệ. */
async function putImmutableSignedPdf(key: string, pdf: Buffer, metadata: SignedPdfArtifactMetadata): Promise<void> {
  const bucket = getSignedPdfBucket();
  await ensureImmutableKeyIndex();
  await new Promise<void>((resolve, reject) => {
    const stream = bucket.openUploadStream(key, { metadata: { immutable: true, signing: metadata } });
    stream.once('error', reject);
    stream.once('finish', () => resolve());
    stream.end(pdf);
  });
}

/** Đọc nguyên vẹn PDF đã lưu; không render lại hoặc chỉnh sửa byte của tài liệu đã ký. */
async function getSignedPdf(key: string): Promise<Buffer | null> {
  const artifact = await getSignedPdfArtifact(key);
  return artifact?.pdf ?? null;
}

/** Đọc artifact cùng metadata để retry sau crash chỉ commit chính bytes đã ký, không ký lại. */
async function getSignedPdfArtifact(key: string): Promise<SignedPdfArtifact | null> {
  const bucket = getSignedPdfBucket();
  const file = await bucket.find({ filename: key }).sort({ uploadDate: -1 }).limit(1).next();
  if (!file) return null;
  const pdf = await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    const stream = bucket.openDownloadStream(file._id);
    stream.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    stream.once('error', reject);
    stream.once('end', () => resolve(Buffer.concat(chunks)));
  });
  const signing = file.metadata && typeof file.metadata === 'object' && 'signing' in file.metadata ? file.metadata.signing : null;
  if (!signing || typeof signing !== 'object') return { pdf, metadata: null };
  const record = signing as Record<string, unknown>;
  if (typeof record.certificateId !== 'string' || (record.signerRole !== 'FUND_ISSUER' && record.signerRole !== 'IMPLEMENTING_ORG') || typeof record.inputSha256 !== 'string' || typeof record.certSubject !== 'string' || typeof record.tsaUsed !== 'boolean' || (record.padesLevel !== 'B-B' && record.padesLevel !== 'B-T' && record.padesLevel !== 'B-LT')) return { pdf, metadata: null };
  const signedAt = record.signedAt instanceof Date ? record.signedAt : typeof record.signedAt === 'string' ? new Date(record.signedAt) : new Date('invalid');
  if (Number.isNaN(signedAt.getTime())) return { pdf, metadata: null };
  return { pdf, metadata: { certificateId: record.certificateId, signerRole: record.signerRole, inputSha256: record.inputSha256, certSubject: record.certSubject, signedAt, tsaUsed: record.tsaUsed, padesLevel: record.padesLevel } };
}

export const signedPdfStore: SignedPdfStore = { put: putImmutableSignedPdf, get: getSignedPdf, getArtifact: getSignedPdfArtifact };
