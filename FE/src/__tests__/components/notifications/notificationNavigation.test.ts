import { describe, expect, it } from 'vitest';
import { getNotificationNavigationPath } from '@/app/components/notifications/notificationNavigation';

describe('CERF notification navigation', () => {
  it('mở đúng hồ sơ từ UUID, bỏ qua actionUrl tùy ý', () => {
    const requestId = '11111111-1111-4111-8111-111111111111';
    expect(getNotificationNavigationPath({ emergencyRequestId: requestId, actionUrl: 'https://outside.example' })).toBe(`/emergency-disbursement?requestId=${requestId}`);
  });
  it.each([undefined, null, 123, {}, ['id'], 'https://outside.example', '//outside.example', '../admin', '11111111-1111-4111-8111-111111111111&next=x'])('không điều hướng với mã không hợp lệ: %o', requestId => {
    expect(getNotificationNavigationPath({ emergencyRequestId: requestId })).toBeNull();
  });
  it('giữ notification chưa công bố route ở trạng thái không điều hướng', () => {
    expect(getNotificationNavigationPath({ projectId: '123', url: '/admin' })).toBeNull();
  });
});
