import { describe, expect, it } from 'vitest';
import { resolveGovernanceLoginDestination } from '@/app/utils/governanceLoginDestination';

describe('Governance login return path', () => {
  it.each(['admin', 'executive_chair', 'executive_member', 'regulatory'])('trả đúng hồ sơ từ email sau login cho vai %s', role => {
    expect(resolveGovernanceLoginDestination(role, '/emergency-disbursement?requestId=11111111-1111-4111-8111-111111111111')).toBe('/emergency-disbursement?requestId=11111111-1111-4111-8111-111111111111');
  });
  it.each(['https://evil.example', '//evil.example', '/\\evil.example', '/emergency-disbursement?requestId=x&redirect=https://evil.example', '/emergency-disbursement?requestId=%2f', '/emergency-disbursement?requestId=', '/admin', 'javascript:alert(1)'])('không nhận đường dẫn ngoài allowlist: %s', path => {
    expect(resolveGovernanceLoginDestination('executive_member', path)).toBe('/executive/member');
  });
  it.each(['organizations', 'donor', '__proto__', 'toString', ''])('vai không hợp lệ không được đăng nhập governance dù có link: %s', role => {
    expect(resolveGovernanceLoginDestination(role, '/emergency-disbursement?requestId=valid')).toBeNull();
  });
});
