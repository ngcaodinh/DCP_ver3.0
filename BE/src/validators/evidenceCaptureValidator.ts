import { z } from 'zod';
import { EVIDENCE_CAPTURE_POLICY } from '../constants/evidenceCapturePolicy';

/** Kiểm tra metadata ảnh camera trước khi chuyển vào nghiệp vụ evidence. */
export const capturedEvidencePhotoSchema = z.object({
  fileName: z.string().trim().regex(/^capture-\d+\.jpg$/).max(255),
  mimeType: z.literal('image/jpeg'),
  contentBase64: z.string().trim().min(1),
  gps: z.object({ latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180) }).nullable(),
  accuracyMeters: z.number().positive().max(EVIDENCE_CAPTURE_POLICY.maxOverrideAccuracyMeters).nullable(),
  positioningSource: z.enum(['GNSS', 'FUSED_UNKNOWN', 'NETWORK_INFERRED', 'NONE']).optional(),
  fieldSessionId: z.string().trim().uuid().nullable().optional(),
  qrAnchorWindowId: z.string().trim().uuid().nullable().optional(),
  constraintBundle: z.array(z.object({ kind: z.string().trim().min(1).max(100), capturedAtMs: z.number().nonnegative(), params: z.record(z.unknown()), uncertaintyRadiusMeters: z.number().nonnegative() })).max(10).default([]),
  sensorWindow: z.array(z.object({ latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180), accuracyMeters: z.number().nonnegative(), positioningSource: z.enum(['GNSS', 'FUSED_UNKNOWN', 'NETWORK_INFERRED', 'NONE']), recordedAtMs: z.number().nonnegative() })).max(20).default([]),
  capturedAtClient: z.string().datetime(),
  geolocationTimestamp: z.string().datetime(),
  lowAccuracyOverride: z.boolean(),
  overrideUnlockedAfterMs: z.number().int().nonnegative().nullable(),
  lowAccuracyReason: z.string().trim().min(20).max(300).nullable()
}).superRefine((photo, context) => {
  if (photo.gps === null && photo.accuracyMeters !== null) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['accuracyMeters'], message: 'Ảnh không có GPS phải có sai số null.' });
  }
  if (photo.gps === null && photo.positioningSource && photo.positioningSource !== 'NONE') {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['positioningSource'], message: 'Ảnh không có GPS phải có nguồn định vị NONE.' });
  }
  if (photo.gps !== null && photo.accuracyMeters === null) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['accuracyMeters'], message: 'Ảnh có GPS phải có sai số.' });
  }
  if (photo.gps !== null && photo.positioningSource === 'NONE') {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['positioningSource'], message: 'Ảnh có GPS không thể có nguồn NONE.' });
  }
  if (photo.gps === null && photo.lowAccuracyOverride) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['lowAccuracyOverride'], message: 'Ảnh không có GPS không dùng van thoát độ chính xác.' });
  }
  if (photo.lowAccuracyOverride && !photo.lowAccuracyReason) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['lowAccuracyReason'], message: 'Cần nêu lý do khi chụp qua van thoát.' });
  }
  if (photo.lowAccuracyOverride && (photo.overrideUnlockedAfterMs === null || photo.overrideUnlockedAfterMs < EVIDENCE_CAPTURE_POLICY.overrideUnlockDelayMs)) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['overrideUnlockedAfterMs'], message: 'Van thoát độ chính xác chỉ mở sau thời gian chờ bắt buộc.' });
  }
  if (!photo.lowAccuracyOverride && photo.lowAccuracyReason !== null) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['lowAccuracyReason'], message: 'Lý do van thoát phải là null khi không dùng van thoát.' });
  }
  if (!photo.lowAccuracyOverride && photo.overrideUnlockedAfterMs !== null) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['overrideUnlockedAfterMs'], message: 'Thời gian mở van thoát phải là null khi không dùng van thoát.' });
  }
  if (photo.gps !== null && photo.positioningSource !== 'NETWORK_INFERRED' && !photo.lowAccuracyOverride && photo.accuracyMeters !== null && photo.accuracyMeters > EVIDENCE_CAPTURE_POLICY.maxAccuracyMeters) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['accuracyMeters'], message: 'Độ chính xác chưa đạt ngưỡng.' });
  }
});
