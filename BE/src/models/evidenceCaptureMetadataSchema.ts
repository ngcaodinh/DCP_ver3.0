import { Schema } from 'mongoose';

/** Schema dùng chung cho constraint mở để bốn model ảnh strict cùng chấp nhận đúng metadata B7. */
export const evidenceConstraintSchema = new Schema({
  kind: { type: String, required: true, maxlength: 100 },
  capturedAtMs: { type: Number, required: true, min: 0 },
  params: { type: Schema.Types?.Mixed || Object, required: true },
  uncertaintyRadiusMeters: { type: Number, required: true, min: 0 }
}, { _id: false, strict: 'throw' });

/** Schema cửa sổ sensor quanh thời điểm bấm, chỉ lưu tọa độ kỹ thuật cần cho hậu kiểm. */
export const evidenceSensorWindowFixSchema = new Schema({
  latitude: { type: Number, required: true, min: -90, max: 90 },
  longitude: { type: Number, required: true, min: -180, max: 180 },
  accuracyMeters: { type: Number, required: true, min: 0 },
  positioningSource: { type: String, enum: ['GNSS', 'FUSED_UNKNOWN', 'NETWORK_INFERRED', 'NONE'], required: true },
  recordedAtMs: { type: Number, required: true, min: 0 }
}, { _id: false, strict: 'throw' });
