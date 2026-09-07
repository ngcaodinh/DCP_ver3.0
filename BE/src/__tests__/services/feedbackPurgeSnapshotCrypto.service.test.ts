import { afterEach, describe, expect, it } from 'vitest';
import {
  decryptFeedbackPurgeSnapshot,
  encryptFeedbackPurgeSnapshot,
  resetFeedbackPurgeSnapshotEncryptionKeyForTest
} from '../../services/feedbackPurgeSnapshotCrypto.service';

describe('feedbackPurgeSnapshotCrypto service', () => {
  afterEach(() => {
    delete process.env.FEEDBACK_PURGE_SNAPSHOT_ENCRYPTION_KEY;
    resetFeedbackPurgeSnapshotEncryptionKeyForTest();
  });

  it('mã hoá AES-GCM và giải mã đúng nội dung snapshot mà không lưu plaintext trong ciphertext', () => {
    process.env.FEEDBACK_PURGE_SNAPSHOT_ENCRYPTION_KEY = '11'.repeat(32);
    const payload = { feedbackId: 'FB-purged', comment: 'nội dung gốc cần lưu kiểm toán' };
    const encrypted = encryptFeedbackPurgeSnapshot(payload);

    expect(encrypted).not.toContain(payload.comment);
    expect(decryptFeedbackPurgeSnapshot<typeof payload>(encrypted)).toEqual(payload);
  });
});
