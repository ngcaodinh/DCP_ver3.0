import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('Lệnh cấp ví ký backend đã nghỉ hưu', () => {
  it('dừng với mã lỗi và hướng dẫn MetaMask mà không cần cấu hình hoặc ví', () => {
    // Chạy CLI thật với môi trường rỗng, không kế thừa cấu hình RPC hoặc bí mật của tiến trình test.
    const result = spawnSync(process.execPath, [resolve(__dirname, '../../../scripts/provisionDisbursementServiceSigners.js')], {
      cwd: tmpdir(),
      env: {},
      encoding: 'utf8',
      timeout: 5_000
    });
    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('Lệnh provision:disbursement-signers đã ngừng sử dụng.');
    expect(result.stderr).toContain('tự ký bằng ví MetaMask');
    expect(result.stderr).toContain('docs/runbooks/qfgov-non-solidity-e2e.md');
    expect(result.stderr).not.toMatch(/Thiếu biến môi trường|private.?key|0x[\da-f]{64}/i);
  });
});
