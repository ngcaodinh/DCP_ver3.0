import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import nextConfigModule from '../../next.config.js';

interface HeaderRule {
  source: string;
  headers: { key: string; value: string }[];
}

const nextConfig = nextConfigModule as { headers: () => Promise<HeaderRule[]> };
const require = createRequire(import.meta.url);
const { pathToRegexp } = require('next/dist/compiled/path-to-regexp') as {
  pathToRegexp: (source: string) => RegExp;
};

/** Lấy tất cả policy khớp URL bằng bộ so khớp route của Next để phát hiện rule cấm chồng lên rule cho phép. */
async function permissionPolicies(pathname: string): Promise<string[]> {
  const rules = await nextConfig.headers();
  return rules
    .filter(rule => pathToRegexp(rule.source).test(pathname))
    .flatMap(rule => rule.headers.filter(header => header.key.toLowerCase() === 'permissions-policy'))
    .map(header => header.value);
}

describe('Next.js evidence capture permissions', () => {
  /** Hậu kiểm CERF phải xin được quyền thiết bị ở trang gốc và đường dẫn con. */
  it('cho phép camera/GPS cùng origin cho hậu kiểm CERF, không có policy cấm chồng lên', async () => {
    for (const pathname of ['/emergency-disbursement', '/emergency-disbursement/', '/emergency-disbursement/request-1']) {
      expect(await permissionPolicies(pathname)).toEqual(['camera=(self), microphone=(), geolocation=(self)']);
    }
  });

  /** Giữ luồng ảnh hiện trường auditor đang có hoạt động với cùng policy. */
  it('giữ quyền camera/GPS của auditor', async () => {
    for (const pathname of ['/auditor', '/auditor/', '/auditor/report']) {
      expect(await permissionPolicies(pathname)).toEqual(['camera=(self), microphone=(), geolocation=(self)']);
    }
  });

  /** Các trang không thu chứng cứ tiếp tục bị chặn thiết bị. */
  it('không mở quyền cho các trang còn lại', async () => {
    for (const pathname of ['/', '/transparency', '/donate', '/governance/login', '/project-controls', '/qf-governance']) {
      expect(await permissionPolicies(pathname)).toEqual(['camera=(), microphone=(), geolocation=()']);
    }
  });

  /** Tên gần giống portal không được hưởng ngoại lệ qua khớp prefix. */
  it('không mở quyền cho prefix gần giống tên portal', async () => {
    for (const pathname of ['/auditor-other', '/auditors', '/emergency-disbursement-other', '/emergency-disbursements']) {
      expect(await permissionPolicies(pathname)).toEqual(['camera=(), microphone=(), geolocation=()']);
    }
  });

  /** Ngoại lệ camera không được làm mất các header chống nhúng hoặc chống dò MIME của CERF. */
  it('giữ các header bảo vệ khác trên trang hậu kiểm', async () => {
    const rules = await nextConfig.headers();
    const headers = rules.filter(rule => pathToRegexp(rule.source).test('/emergency-disbursement'))
      .flatMap(rule => rule.headers);
    expect(headers).toEqual(expect.arrayContaining([
      { key: 'X-Frame-Options', value: 'DENY' },
      { key: 'X-Content-Type-Options', value: 'nosniff' },
      { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
      { key: 'X-Permitted-Cross-Domain-Policies', value: 'none' }
    ]));
  });
});
