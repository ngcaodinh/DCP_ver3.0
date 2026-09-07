/**
 * Service xử lý public feedback APIs.
 * Chỉ trả về feedback không bị flag, không có PII, có pagination và caching cho stats.
 */

import { BeneficiaryFeedbackModel } from '../models/beneficiaryFeedbackModel';
import { createInMemoryCache } from '../utils/inMemoryCache';

/**
 * Thời gian cache cho stats (10 phút = 600 giây).
 */
const STATS_CACHE_TTL_SECONDS = 600;

/**
 * Tiền tố khóa cache cho thống kê.
 */
const STATS_CACHE_KEY_PREFIX = 'feedback:stats:';

/**
 * Interface cho phản hồi pagination.
 */
export interface PublicFeedbackItem {
  feedbackId: string;
  projectId: string;
  rating: number;
  comment: string;
  submittedAt: Date;
  location?: string;
  source: 'batch' | 'public';
}

export interface PaginationResult {
  page: number;
  limit: number;
  totalItems: number;
  totalPages: number;
  hasNextPage: boolean;
  hasPreviousPage: boolean;
}

export interface PublicFeedbackListResult {
  feedbacks: PublicFeedbackItem[];
  pagination: PaginationResult;
}

/**
 * Interface cho phản hồi stats.
 */
export interface PublicFeedbackStatsGroup {
  avgRating: number | null;
  totalCount: number;
  distribution: Record<string, number>;
}

/** Thống kê public được tách theo nguồn để không đánh đồng feedback tự gửi với báo cáo tổ chức. */
export interface PublicFeedbackStatsResult {
  beneficiarySubmitted: PublicFeedbackStatsGroup;
  organizationReported: PublicFeedbackStatsGroup;
  /** @deprecated Giữ tương thích cho client cũ; phản ánh riêng nhóm beneficiarySubmitted. */
  avgRating: number | null;
  /** @deprecated Giữ tương thích cho client cũ; phản ánh riêng nhóm beneficiarySubmitted. */
  totalCount: number;
  /** @deprecated Giữ tương thích cho client cũ; phản ánh riêng nhóm beneficiarySubmitted. */
  distribution: Record<string, number>;
}

/**
 * Đối tượng cache thống kê dùng chung trong tiến trình.
 */
const statsCache = createInMemoryCache<PublicFeedbackStatsResult>();
const statsInFlight = new Map<string, Promise<PublicFeedbackStatsResult>>();
const statsCacheGenerations = new Map<string, number>();

/** Tạo nhóm thống kê rỗng có đủ phân phối rating để UI không cần suy đoán dữ liệu thiếu. */
function createEmptyStatsGroup(): PublicFeedbackStatsGroup {
  return {
    avgRating: null,
    totalCount: 0,
    distribution: { '1': 0, '2': 0, '3': 0, '4': 0, '5': 0 }
  };
}

/** Chuyển aggregate theo một nguồn thành cấu trúc public an toàn cho API. */
function mapStatsGroup(
  totalCount: number,
  ratingTotal: number,
  ratingCounts: Record<string, number>
): PublicFeedbackStatsGroup {
  if (totalCount === 0) return createEmptyStatsGroup();

  return {
    avgRating: Math.round((ratingTotal / totalCount) * 100) / 100,
    totalCount,
    distribution: {
      '1': ratingCounts.rating1,
      '2': ratingCounts.rating2,
      '3': ratingCounts.rating3,
      '4': ratingCounts.rating4,
      '5': ratingCounts.rating5
    }
  };
}

/** Dựng điều kiện chỉ cho phép feedback được phép công khai đi vào danh sách và thống kê. */
function buildPublishedFeedbackFilter(projectId: string): Record<string, unknown> {
  return {
    projectId,
    isFlagged: false,
    deletedAt: null,
    $or: [
      { source: 'public' },
      { source: 'batch', batchVerificationStatus: 'verified' }
    ]
  };
}

/** Xóa cache thống kê trong bộ nhớ tiến trình sau khi project có feedback mới. */
export function invalidatePublicFeedbackStatsCache(projectId: string): void {
  const cacheKey = `${STATS_CACHE_KEY_PREFIX}${projectId}`;
  statsCacheGenerations.set(cacheKey, (statsCacheGenerations.get(cacheKey) || 0) + 1);
  statsCache.deleteByKey(cacheKey);
  statsInFlight.delete(cacheKey);
}

/**
 * Lấy danh sách feedback công khai với pagination.
 * Chỉ trả về feedback không bị flag và không bao gồm PII.
 * 
 * @param projectId ID của dự án
 * @param page Số trang (1-based)
 * @param limit Số items mỗi trang
 * @returns Danh sách feedback và thông tin pagination
 */
export async function getPublicFeedbackList(
  projectId: string,
  page: number,
  limit: number
): Promise<PublicFeedbackListResult> {
  const skip = (page - 1) * limit;

  const publishedFeedbackFilter = buildPublishedFeedbackFilter(projectId);

  // Chỉ truy vấn các feedback không bị gắn cờ và đã đủ điều kiện công khai.
  const [feedbacks, totalItems] = await Promise.all([
    BeneficiaryFeedbackModel.find(publishedFeedbackFilter)
      .select('-_id feedbackId projectId rating comment submittedAt location source')
      .sort({ submittedAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    BeneficiaryFeedbackModel.countDocuments(publishedFeedbackFilter)
  ]);

  const totalPages = Math.ceil(totalItems / limit);

  return {
    feedbacks: feedbacks as PublicFeedbackItem[],
    pagination: {
      page,
      limit,
      totalItems,
      totalPages,
      hasNextPage: page < totalPages,
      hasPreviousPage: page > 1
    }
  };
}

/** Tổng hợp stats từ MongoDB; tách riêng để các request đồng thời dùng chung một promise. */
async function loadPublicFeedbackStats(projectId: string): Promise<PublicFeedbackStatsResult> {
  // Tổng hợp hai nguồn trong cùng một lượt quét để số liệu luôn đồng nhất tại thời điểm đọc.
  const statsResult = await BeneficiaryFeedbackModel.aggregate([
    {
      $match: {
        projectId,
        isFlagged: false,
        deletedAt: null,
        $or: [
          { source: 'public' },
          { source: 'batch', batchVerificationStatus: 'verified' }
        ]
      }
    },
    {
      $group: {
        _id: null,
        beneficiarySubmittedTotalCount: { $sum: { $cond: [{ $eq: ['$source', 'public'] }, 1, 0] } },
        beneficiarySubmittedRatingTotal: { $sum: { $cond: [{ $eq: ['$source', 'public'] }, '$rating', 0] } },
        beneficiarySubmittedRating1: { $sum: { $cond: [{ $and: [{ $eq: ['$source', 'public'] }, { $eq: ['$rating', 1] }] }, 1, 0] } },
        beneficiarySubmittedRating2: { $sum: { $cond: [{ $and: [{ $eq: ['$source', 'public'] }, { $eq: ['$rating', 2] }] }, 1, 0] } },
        beneficiarySubmittedRating3: { $sum: { $cond: [{ $and: [{ $eq: ['$source', 'public'] }, { $eq: ['$rating', 3] }] }, 1, 0] } },
        beneficiarySubmittedRating4: { $sum: { $cond: [{ $and: [{ $eq: ['$source', 'public'] }, { $eq: ['$rating', 4] }] }, 1, 0] } },
        beneficiarySubmittedRating5: { $sum: { $cond: [{ $and: [{ $eq: ['$source', 'public'] }, { $eq: ['$rating', 5] }] }, 1, 0] } },
        organizationReportedTotalCount: { $sum: { $cond: [{ $eq: ['$source', 'batch'] }, 1, 0] } },
        organizationReportedRatingTotal: { $sum: { $cond: [{ $eq: ['$source', 'batch'] }, '$rating', 0] } },
        organizationReportedRating1: { $sum: { $cond: [{ $and: [{ $eq: ['$source', 'batch'] }, { $eq: ['$rating', 1] }] }, 1, 0] } },
        organizationReportedRating2: { $sum: { $cond: [{ $and: [{ $eq: ['$source', 'batch'] }, { $eq: ['$rating', 2] }] }, 1, 0] } },
        organizationReportedRating3: { $sum: { $cond: [{ $and: [{ $eq: ['$source', 'batch'] }, { $eq: ['$rating', 3] }] }, 1, 0] } },
        organizationReportedRating4: { $sum: { $cond: [{ $and: [{ $eq: ['$source', 'batch'] }, { $eq: ['$rating', 4] }] }, 1, 0] } },
        organizationReportedRating5: { $sum: { $cond: [{ $and: [{ $eq: ['$source', 'batch'] }, { $eq: ['$rating', 5] }] }, 1, 0] } }
      }
    }
  ]);

  if (statsResult.length === 0) {
    // Không có feedback nào - trả về cả hai nhóm rỗng.
    return {
      beneficiarySubmitted: createEmptyStatsGroup(),
      organizationReported: createEmptyStatsGroup(),
      avgRating: null,
      totalCount: 0,
      distribution: {}
    };
  }

  const stats = statsResult[0];
  const beneficiarySubmitted = mapStatsGroup(
    stats.beneficiarySubmittedTotalCount ?? stats.totalCount,
    stats.beneficiarySubmittedRatingTotal ?? (stats.avgRating * stats.totalCount),
    {
      rating1: stats.beneficiarySubmittedRating1 ?? stats.rating1,
      rating2: stats.beneficiarySubmittedRating2 ?? stats.rating2,
      rating3: stats.beneficiarySubmittedRating3 ?? stats.rating3,
      rating4: stats.beneficiarySubmittedRating4 ?? stats.rating4,
      rating5: stats.beneficiarySubmittedRating5 ?? stats.rating5
    }
  );
  const organizationReported = mapStatsGroup(
    stats.organizationReportedTotalCount ?? 0,
    stats.organizationReportedRatingTotal ?? 0,
    {
      rating1: stats.organizationReportedRating1 ?? 0,
      rating2: stats.organizationReportedRating2 ?? 0,
      rating3: stats.organizationReportedRating3 ?? 0,
      rating4: stats.organizationReportedRating4 ?? 0,
      rating5: stats.organizationReportedRating5 ?? 0
    }
  );

  return {
    beneficiarySubmitted,
    organizationReported,
    // Client F3 cũ vẫn nhận riêng nguồn beneficiary, tuyệt đối không gộp batch vào số chính thức.
    avgRating: beneficiarySubmitted.avgRating,
    totalCount: beneficiarySubmitted.totalCount,
    distribution: beneficiarySubmitted.distribution
  };
}

/**
 * Lấy thống kê feedback công khai cho một dự án.
 * Kết quả được cache trong 10 phút.
 *
 * @param projectId ID của dự án
 * @returns Thống kê: avgRating, totalCount, distribution
 */
export async function getPublicFeedbackStats(
  projectId: string
): Promise<PublicFeedbackStatsResult> {
  const cacheKey = `${STATS_CACHE_KEY_PREFIX}${projectId}`;

  // Ưu tiên cache trước khi thực hiện aggregate trên MongoDB.
  const cachedResult = statsCache.get(cacheKey);
  if (cachedResult !== null) {
    return cachedResult;
  }

  const inFlightResult = statsInFlight.get(cacheKey);
  if (inFlightResult) return inFlightResult;

  const generationAtStart = statsCacheGenerations.get(cacheKey) || 0;
  const statsPromise = loadPublicFeedbackStats(projectId);
  statsInFlight.set(cacheKey, statsPromise);

  try {
    const result = await statsPromise;
    // Không ghi đè cache bằng aggregate đã bắt đầu trước một lần submit/invalidate.
    if ((statsCacheGenerations.get(cacheKey) || 0) === generationAtStart) {
      statsCache.set(cacheKey, result, STATS_CACHE_TTL_SECONDS);
    }
    return result;
  } finally {
    if (statsInFlight.get(cacheKey) === statsPromise) {
      statsInFlight.delete(cacheKey);
    }
  }
}
