import mongoose, { Schema } from 'mongoose';

export interface QrAnchorWindowRecord {
  qrAnchorWindowId: string;
  projectId: string;
  fieldSessionId: string;
  issuedByUserId: string;
  anchorLatitude: number;
  anchorLongitude: number;
  radiusMeters: number;
  tokenDigest: string;
  expiresAt: Date;
  scannedAt: Date | null;
  scannedByUserId: string | null;
  scanLatitude: number | null;
  scanLongitude: number | null;
  scanDistanceMeters: number | null;
  createdAt: Date;
  updatedAt: Date;
}

const qrAnchorWindowSchema = new Schema<QrAnchorWindowRecord>({
  qrAnchorWindowId: { type: String, required: true, unique: true },
  projectId: { type: String, required: true, index: true },
  fieldSessionId: { type: String, required: true, index: true },
  issuedByUserId: { type: String, required: true },
  anchorLatitude: { type: Number, required: true, min: -90, max: 90 },
  anchorLongitude: { type: Number, required: true, min: -180, max: 180 },
  radiusMeters: { type: Number, required: true, min: 10, max: 150 },
  tokenDigest: { type: String, required: true, select: false },
  expiresAt: { type: Date, required: true, index: true },
  scannedAt: { type: Date, default: null },
  scannedByUserId: { type: String, default: null },
  scanLatitude: { type: Number, default: null },
  scanLongitude: { type: Number, default: null },
  scanDistanceMeters: { type: Number, default: null }
}, { collection: 'qr_anchor_windows', timestamps: true, strict: 'throw' });

qrAnchorWindowSchema.index({ fieldSessionId: 1, expiresAt: 1 });

export const QrAnchorWindowMongoModel = mongoose.models?.QrAnchorWindow
  || mongoose.model<QrAnchorWindowRecord>('QrAnchorWindow', qrAnchorWindowSchema);

/** Tạo cửa sổ QR với token digest duy nhất để bản ghi Mongo không bao giờ lưu mã QR thô. */
export async function createQrAnchorWindowRecord(
  payload: Omit<QrAnchorWindowRecord, 'createdAt' | 'updatedAt' | 'scannedAt' | 'scannedByUserId' | 'scanLatitude' | 'scanLongitude' | 'scanDistanceMeters'>
): Promise<QrAnchorWindowRecord> {
  const created = await QrAnchorWindowMongoModel.create({
    ...payload,
    scannedAt: null,
    scannedByUserId: null,
    scanLatitude: null,
    scanLongitude: null,
    scanDistanceMeters: null
  });
  return created.toObject() as QrAnchorWindowRecord;
}

/** Đọc cửa sổ QR theo ID nội bộ, chỉ dùng trong service và không trả token digest cho API. */
export async function findQrAnchorWindowById(qrAnchorWindowId: string): Promise<QrAnchorWindowRecord | null> {
  return QrAnchorWindowMongoModel.findOne({ qrAnchorWindowId })
    .select('+tokenDigest')
    .lean<QrAnchorWindowRecord>()
    .exec();
}

/** Tiêu thụ QR nguyên tử khi token, hạn dùng và trạng thái chưa quét còn đồng thời hợp lệ. */
export async function claimQrAnchorWindowRecord(input: {
  qrAnchorWindowId: string;
  tokenDigest: string;
  now: Date;
  scannedByUserId: string;
  scanLatitude: number;
  scanLongitude: number;
  scanDistanceMeters: number;
}): Promise<QrAnchorWindowRecord | null> {
  return QrAnchorWindowMongoModel.findOneAndUpdate(
    {
      qrAnchorWindowId: input.qrAnchorWindowId,
      tokenDigest: input.tokenDigest,
      expiresAt: { $gt: input.now },
      scannedAt: null
    },
    {
      $set: {
        scannedAt: input.now,
        scannedByUserId: input.scannedByUserId,
        scanLatitude: input.scanLatitude,
        scanLongitude: input.scanLongitude,
        scanDistanceMeters: input.scanDistanceMeters
      }
    },
    { returnDocument: 'after' }
  ).select('+tokenDigest').lean<QrAnchorWindowRecord>().exec();
}
