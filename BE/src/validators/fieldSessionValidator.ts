import { z } from 'zod';

const fieldSessionIdSchema = z.object({ fieldSessionId: z.string().trim().uuid() });

export const openFieldSessionSchema = z.object({
  projectId: z.string().trim().min(1).max(200),
  clientNowMs: z.number().finite().nonnegative()
}).strict();

export const appendFieldSessionTrackPointsSchema = z.object({
  trackPoints: z.array(z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
    accuracyMeters: z.number().nonnegative().max(2_000),
    positioningSource: z.enum(['GNSS', 'FUSED_UNKNOWN', 'NETWORK_INFERRED', 'NONE']),
    recordedAt: z.string().datetime()
  }).strict()).min(1).max(200)
}).strict();

/** Kiểm tra path param phiên dùng chung cho append và close. */
export function validateFieldSessionId(rawParams: unknown): string | null {
  const parsed = fieldSessionIdSchema.safeParse(rawParams);
  return parsed.success ? parsed.data.fieldSessionId : null;
}
