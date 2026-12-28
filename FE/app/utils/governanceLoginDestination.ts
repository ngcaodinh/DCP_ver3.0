/** Chỉ khôi phục liên kết hồ sơ CERF nội bộ sau đăng nhập bằng vai quản trị hợp lệ. */
export function resolveGovernanceLoginDestination(role: string, returnTo?: string | null): string | null {
  const destinations: Record<string, string> = { admin: '/admin', executive_chair: '/executive/chair', executive_member: '/executive/member', regulatory: '/regulatory-bodies' };
  const destination = Object.hasOwn(destinations, role) ? destinations[role] : null;
  if (!destination) return null;
  // Không nhận URL tuyệt đối, protocol-relative, encoded path hoặc query điều hướng tùy ý.
  return returnTo && /^\/emergency-disbursement\?requestId=[A-Za-z0-9_-]{1,120}$/.test(returnTo) ? returnTo : destination;
}
