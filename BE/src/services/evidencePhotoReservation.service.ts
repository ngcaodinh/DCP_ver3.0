import type { ClientSession } from 'mongoose';
import { commitFieldSessionPhotoReservation } from '../models/fieldSessionModel';
import { ApplicationError } from '../utils/applicationError';

/** Chốt từng reservation của nhóm ảnh nguyên tử với hồ sơ/intent; dữ liệu cũ không có reservation vẫn đọc được. */
export async function commitEvidencePhotoReservations(photos: Array<{ fieldSessionId?: string | null; fieldSessionReservationId?: string | null }>, ownerUserId: string, session?: ClientSession): Promise<void> {
  const reservations = new Map<string, { fieldSessionId: string; photoCount: number }>();
  for (const photo of photos) {
    if (!photo.fieldSessionReservationId) continue;
    if (!photo.fieldSessionId) throw new ApplicationError('Ảnh thiếu phiên thực địa của quota đã giữ.', 409, 'EVIDENCE_RESERVATION_INVALID');
    const current = reservations.get(photo.fieldSessionReservationId);
    if (current && current.fieldSessionId !== photo.fieldSessionId) throw new ApplicationError('Quota ảnh không khớp phiên thực địa.', 409, 'EVIDENCE_RESERVATION_INVALID');
    reservations.set(photo.fieldSessionReservationId, { fieldSessionId: photo.fieldSessionId, photoCount: (current?.photoCount || 0) + 1 });
  }
  if (!reservations.size) return;
  if (!session) throw new ApplicationError('Cần MongoDB replica set để lưu quota và chứng cứ nguyên tử.', 503, 'ATOMIC_EVIDENCE_REQUIRED');
  for (const [reservationId, { fieldSessionId, photoCount }] of reservations) {
    // Các write trong một Mongo transaction chạy tuần tự; commit trước ở intent được phép xác nhận lại.
    if (!await commitFieldSessionPhotoReservation(fieldSessionId, ownerUserId, reservationId, photoCount, session)) {
      throw new ApplicationError('Quota ảnh đã được thu hồi; giữ bản nháp và gửi lại chứng từ.', 409, 'EVIDENCE_RESERVATION_RELEASED');
    }
  }
}
