import { z } from 'zod';
import { capturedEvidencePhotoSchema } from './evidenceCaptureValidator';

/** Bắt buộc ảnh camera; CID tài liệu bổ sung không thay thế metadata do bộ capture xác minh. */
export const emergencyPostAuditSchema = z.object({
  clientSubmittedAt: z.string().datetime(),
  photos: z.array(capturedEvidencePhotoSchema).min(1).max(5),
  note: z.string().trim().min(20).max(2000),
  evidenceCids: z.array(z.string().trim().min(1).max(300)).max(20).default([])
}).strict();
