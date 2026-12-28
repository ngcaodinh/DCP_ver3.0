import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  loggerWarn: vi.fn()
}));

vi.mock('../../config/logger', () => ({
  getLogger: () => ({ warn: mocks.loggerWarn })
}));
vi.mock('../../config/requestContext', () => ({
  runWithWorkerContext: async (_name: string, work: () => Promise<void>) => work()
}));

import {
  runDisbursementOnChainSignerCycle,
  startDisbursementOnChainSignerWorker,
  stopDisbursementOnChainSignerWorker
} from '../../workers/disbursementOnChainSignerWorker';

describe('disbursementOnChainSignerWorker đã bị khai tử', () => {
  beforeEach(() => {
    mocks.loggerWarn.mockClear();
  });

  it('không ký hoặc broadcast giao dịch và chỉ ghi cảnh báo vận hành', async () => {
    await runDisbursementOnChainSignerCycle();

    expect(mocks.loggerWarn).toHaveBeenCalledTimes(1);
    expect(mocks.loggerWarn).toHaveBeenCalledWith(expect.stringContaining('vô hiệu hóa vĩnh viễn'));
  });

  it('giữ compatibility API mà không tạo timer hoặc side effect mới', () => {
    startDisbursementOnChainSignerWorker();
    stopDisbursementOnChainSignerWorker();

    expect(mocks.loggerWarn).toHaveBeenCalledTimes(1);
  });
});
