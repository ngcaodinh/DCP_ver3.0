import mongoose, { Schema } from 'mongoose';

/** Nhà cung cấp đã được thẩm định trước sự kiện thiên tai để chi Direct-to-Vendor. */
export interface EmergencyVendorRecord {
  vendorId: string;
  legalName: string;
  taxIdentificationNumber: string;
  bankCode: string;
  bankAccountNumber: string;
  accountHolderName: string;
  vendorType: string;
  verifiedBy: string;
  verifiedAt: Date;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const emergencyVendorSchema = new Schema<EmergencyVendorRecord>({
  vendorId: { type: String, required: true, unique: true },
  legalName: { type: String, required: true, trim: true },
  taxIdentificationNumber: { type: String, required: true, trim: true, unique: true },
  bankCode: { type: String, required: true, trim: true },
  bankAccountNumber: { type: String, required: true, trim: true },
  accountHolderName: { type: String, required: true, trim: true },
  vendorType: { type: String, required: true, trim: true },
  verifiedBy: { type: String, required: true, trim: true },
  verifiedAt: { type: Date, required: true },
  isActive: { type: Boolean, required: true, default: true, index: true }
}, { timestamps: true });

emergencyVendorSchema.index({ bankCode: 1, bankAccountNumber: 1 }, { unique: true });

const EmergencyVendorMongoModel = mongoose.models?.EmergencyVendor
  || mongoose.model<EmergencyVendorRecord>('EmergencyVendor', emergencyVendorSchema, 'emergency_vendors');
// Cho phép reader đối soát giữ cùng mốc Mongo qua phiên mới mà không xuất model ghi.
export const EMERGENCY_VENDOR_COLLECTION = EmergencyVendorMongoModel.collection.name;

/** Tạo vendor whitelist sau khi cơ quan có thẩm quyền đã thẩm định pháp nhân và tài khoản nhận tiền. */
export async function createEmergencyVendor(record: Omit<EmergencyVendorRecord, 'createdAt' | 'updatedAt'>): Promise<EmergencyVendorRecord> {
  const created = await EmergencyVendorMongoModel.create(record);
  return created.toObject() as EmergencyVendorRecord;
}

/** Đọc vendor theo ID nội bộ; số tài khoản không bao giờ nhận từ input tạo hồ sơ khẩn cấp. */
export async function findEmergencyVendorById(vendorId: string): Promise<EmergencyVendorRecord | null> {
  return EmergencyVendorMongoModel.findOne({ vendorId }).lean<EmergencyVendorRecord>().exec();
}

/** Danh sách chọn vendor không lộ tài khoản ngân hàng hoặc thông tin người thẩm định. */
export async function listEmergencyVendors(page: number): Promise<Array<Pick<EmergencyVendorRecord, 'vendorId' | 'legalName' | 'vendorType' | 'verifiedAt'>>> {
  return EmergencyVendorMongoModel.find({ isActive: true }).select('vendorId legalName vendorType verifiedAt -_id').sort({ legalName: 1, vendorId: 1 }).skip((page - 1) * 25).limit(25).lean().exec();
}
