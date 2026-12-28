import mongoose, { type ClientSession } from 'mongoose';
import { randomUUID } from 'node:crypto';
import type { Db, Document } from 'mongodb';
import { z } from 'zod';
import { TreasuryPaymentEvidenceModel } from '../models/treasuryPaymentEvidenceModel';
import { ApplicationError } from '../utils/applicationError';

const QUERY_TIMEOUT_MS = 5000;
const MAXIMUM_QUERY_ROWS = 1000;
const MAXIMUM_TIMESTAMP_PART = 4_294_967_295;
const anchorSchema = z.object({
  databaseName: z.string().min(1),
  seconds: z.number().int().min(1).max(MAXIMUM_TIMESTAMP_PART),
  increment: z.number().int().min(0).max(MAXIMUM_TIMESTAMP_PART)
}).strict();

export type TreasuryMongoSnapshotAnchor = z.infer<typeof anchorSchema>;
interface SnapshotFindOptions { limit: number; sort?: Document; projection?: Document; }

/** Mốc BSON lưu dưới dạng hai số nguyên; không dùng timestamp JS làm mất phần thứ tự trong cùng giây. */
function parseAnchor(value: unknown, databaseName: string): TreasuryMongoSnapshotAnchor {
  const parsed = anchorSchema.safeParse(value);
  if (!parsed.success || parsed.data.databaseName !== databaseName) {
    throw new ApplicationError('Mốc Mongo không hợp lệ hoặc thuộc database khác.', 409, 'PAYOUT_UNVERIFIED');
  }
  return Object.freeze(parsed.data);
}

/** Chặn truy vấn không giới hạn và reader đã đóng trước khi đọc dữ liệu nguồn. */
function validateRead(collection: string, limit: number, session: ClientSession, closed: boolean): void {
  if (!collection || collection.includes('\0') || !Number.isSafeInteger(limit) || limit < 1 || limit > MAXIMUM_QUERY_ROWS
    || closed || session.hasEnded || session.inTransaction()) {
    throw new ApplicationError('Phạm vi đọc snapshot Mongo không hợp lệ.', 409, 'PAYOUT_UNVERIFIED');
  }
}

/** Reader nội bộ cho G4: cùng mốc qua phiên mới hoặc dùng snapshot session chung của chu kỳ hiện hành. */
export class TreasuryMongoSnapshotReader {
  private closed = false;
  readonly snapshotKey: string;

  /** Giữ quyền đóng session riêng, không đóng session do worker truyền cho nhiều nguồn. */
  private constructor(private readonly database: Db, private readonly session: ClientSession,
    private readonly ownsSession: boolean, readonly anchor: TreasuryMongoSnapshotAnchor | null) {
    // Mốc lưu giữ cùng định danh qua phiên; session tạm không được dùng lại cursor của một reader khác.
    this.snapshotKey = anchor ? JSON.stringify([anchor.databaseName, anchor.seconds, anchor.increment]) : randomUUID();
  }

  /** Chọn mốc majority một lần hoặc đọc lại mốc đã lưu bằng API command; không sửa thuộc tính nội bộ driver. */
  static async open(options: { anchor?: TreasuryMongoSnapshotAnchor; sharedSession?: ClientSession } = {}): Promise<TreasuryMongoSnapshotReader> {
    const database = mongoose.connection.db;
    if (!database) throw new ApplicationError('Chưa kết nối database đối soát.', 503, 'PAYOUT_UNVERIFIED');
    if (options.sharedSession) {
      if (options.anchor !== undefined || !options.sharedSession.snapshotEnabled || options.sharedSession.hasEnded || options.sharedSession.inTransaction()) {
        throw new ApplicationError('Không thể ghép mốc lưu với snapshot session khác.', 409, 'PAYOUT_UNVERIFIED');
      }
      return new TreasuryMongoSnapshotReader(database, options.sharedSession, false, null);
    }
    const saved = options.anchor === undefined ? null : parseAnchor(options.anchor, database.databaseName);
    const session = await mongoose.startSession({ causalConsistency: false });
    try {
      let anchor = saved;
      if (!anchor) {
        // Lệnh đọc rỗng có index chỉ lấy atClusterTime do server chọn, không tải chứng từ hoặc giữ cursor sống.
        const response = await database.command({
          find: TreasuryPaymentEvidenceModel.collection.name, filter: { _id: null }, projection: { _id: 1 },
          limit: 1, singleBatch: true, readConcern: { level: 'snapshot' }, maxTimeMS: QUERY_TIMEOUT_MS
        }, { session, readPreference: 'primary', timeoutMS: QUERY_TIMEOUT_MS });
        const timestamp: unknown = response.cursor?.atClusterTime;
        if (!(timestamp instanceof mongoose.mongo.Timestamp)) throw new ApplicationError('Mongo không trả mốc snapshot đã xác nhận.', 503, 'PAYOUT_UNVERIFIED');
        anchor = parseAnchor({ databaseName: database.databaseName, seconds: timestamp.getHighBitsUnsigned(), increment: timestamp.getLowBitsUnsigned() }, database.databaseName);
      }
      return new TreasuryMongoSnapshotReader(database, session, true, anchor);
    } catch (error) { await session.endSession(); throw error; }
  }

  /** Trả read concern cố định; không dùng afterClusterTime vì nó cho phép đọc dữ liệu mới hơn mốc. */
  private readConcern(): Document {
    if (!this.anchor) throw new ApplicationError('Reader này dùng snapshot session chung.', 409, 'PAYOUT_UNVERIFIED');
    return { level: 'snapshot', atClusterTime: new mongoose.mongo.Timestamp({ t: this.anchor.seconds, i: this.anchor.increment }) };
  }

  /** Đọc một tập giới hạn, để driver xử lý getMore đúng server nếu batch bị chia theo kích thước BSON. */
  async find<T extends Document>(collection: string, filter: Document, options: SnapshotFindOptions): Promise<T[]> {
    validateRead(collection, options.limit, this.session, this.closed);
    const cursor = this.anchor
      ? this.database.runCursorCommand({ find: collection, filter, ...options, batchSize: options.limit,
        readConcern: this.readConcern(), maxTimeMS: QUERY_TIMEOUT_MS }, { session: this.session, readPreference: 'primary', timeoutMS: QUERY_TIMEOUT_MS }).map<T>(row => row as T)
      : this.database.collection(collection).find<T>(filter, { ...options, session: this.session, maxTimeMS: QUERY_TIMEOUT_MS, timeoutMS: QUERY_TIMEOUT_MS });
    try { return await cursor.toArray(); }
    finally { await cursor.close(); }
  }

  /** Aggregate chỉ đọc do service nội bộ xây dựng; limit cuối không cho tải toàn bộ lịch sử vào bộ nhớ. */
  async aggregate<T extends Document>(collection: string, pipeline: Document[], limit: number): Promise<T[]> {
    validateRead(collection, limit, this.session, this.closed);
    const bounded = [...pipeline, { $limit: limit }];
    const cursor = this.anchor
      ? this.database.runCursorCommand({ aggregate: collection, pipeline: bounded, cursor: { batchSize: limit },
        readConcern: this.readConcern(), maxTimeMS: QUERY_TIMEOUT_MS }, { session: this.session, readPreference: 'primary', timeoutMS: QUERY_TIMEOUT_MS }).map<T>(row => row as T)
      : this.database.collection(collection).aggregate<T>(bounded, { session: this.session, maxTimeMS: QUERY_TIMEOUT_MS, timeoutMS: QUERY_TIMEOUT_MS });
    try { return await cursor.toArray(); }
    finally { await cursor.close(); }
  }

  /** Đóng reader sau cả thành công và lỗi; session của worker vẫn còn cho các nguồn khác. */
  async close(): Promise<void> {
    this.closed = true;
    if (this.ownsSession) await this.session.endSession();
  }
}
