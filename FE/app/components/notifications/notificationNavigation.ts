/**
 * Mở hồ sơ CERF bằng UUID đã công bố; bỏ qua URL tùy ý và giữ các loại chưa có route ở trạng thái không điều hướng.
 */
export function getNotificationNavigationPath(metadata: Record<string, unknown>): string | null {
  const requestId = metadata.emergencyRequestId;
  return typeof requestId === 'string' && /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(requestId)
    ? `/emergency-disbursement?requestId=${requestId}` : null;
}
