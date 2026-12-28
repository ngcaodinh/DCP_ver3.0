import mongoose from 'mongoose';
import { getLogger } from './logger';

type RequiredCommitteeGovernanceIndex = {
  collection: string;
  name: string;
  key: Record<string, 1 | -1>;
  unique?: true;
  expireAfterSeconds?: number;
};

type ExistingMongoIndex = {
  name?: string;
  key?: unknown;
  unique?: boolean;
  expireAfterSeconds?: number;
  sparse?: boolean;
  partialFilterExpression?: unknown;
};

/** Xác định lỗi MongoDB khi collection chưa tồn tại, thay vì coi đó là sự cố hạ tầng. */
function isMongoNamespaceNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 26;
}

/** Đọc index của collection; DB chưa migrate trả danh sách rỗng để cùng luồng kiểm tra xử lý. */
async function readCollectionIndexes(collectionName: string): Promise<ExistingMongoIndex[]> {
  try {
    return await mongoose.connection.collection(collectionName).indexes();
  } catch (error: unknown) {
    if (isMongoNamespaceNotFound(error)) return [];
    throw error;
  }
}

const REQUIRED_COMMITTEE_GOVERNANCE_INDEXES: readonly RequiredCommitteeGovernanceIndex[] = [
  { collection: 'technical_signer_execution_locks', name: 'lockName_1', key: { lockName: 1 }, unique: true },
  { collection: 'disbursement_committee_votes', name: 'requestId_1', key: { requestId: 1 }, unique: true },
  { collection: 'disbursement_committee_votes', name: 'committeeVoteId_1', key: { committeeVoteId: 1 }, unique: true },
  { collection: 'committee_vote_signing_requests', name: 'signingRequestId_1', key: { signingRequestId: 1 }, unique: true },
  { collection: 'committee_vote_signing_requests', name: 'deadline_1', key: { deadline: 1 }, expireAfterSeconds: 0 }
];

/** Kiểm đúng key, tính duy nhất toàn collection và TTL; index lọc không thay ràng buộc toàn cục. */
function isRequiredIndexConfigured(
  index: ExistingMongoIndex | undefined,
  required: RequiredCommitteeGovernanceIndex
): boolean {
  if (!index || JSON.stringify(index.key) !== JSON.stringify(required.key)) return false;
  if (index.sparse || index.partialFilterExpression) return false;
  if (required.unique === true && index.unique !== true) return false;
  return index.expireAfterSeconds === required.expireAfterSeconds;
}

/**
 * Xác minh các index gác tính đúng đắn đã tồn tại trước khi worker hoặc HTTP server nhận traffic.
 * Mỗi collection đọc một lần; cấm TTL trên khóa vì xóa document sẽ reset fencing token.
 * Production dừng khởi động để operator chạy migration; môi trường khác chỉ cảnh báo cho phép autoIndex hoàn tất.
 */
export async function verifyRequiredCommitteeGovernanceIndexes(): Promise<void> {
  const collections = [...new Set(REQUIRED_COMMITTEE_GOVERNANCE_INDEXES.map(required => required.collection))];
  const indexesByCollection = new Map(await Promise.all(collections.map(async collection =>
    [collection, await readCollectionIndexes(collection)] as const)));
  const invalidIndexes = REQUIRED_COMMITTEE_GOVERNANCE_INDEXES.filter(required => {
    const indexes = indexesByCollection.get(required.collection)!;
    return !isRequiredIndexConfigured(indexes.find(index => index.name === required.name), required)
      || (required.collection === 'technical_signer_execution_locks' && indexes.some(index => index.expireAfterSeconds !== undefined));
  }).map(required => `${required.collection}.${required.name}`);
  if (invalidIndexes.length === 0) return;

  const message = `Index CommitteeGovernance bắt buộc thiếu hoặc sai cấu hình: ${invalidIndexes.join(', ')}. Chạy node scripts/migrateCommitteeGovernanceIndexes.js trước khi khởi động.`;
  if (process.env.NODE_ENV === 'production') throw new Error(message);
  getLogger().warn(message);
}
