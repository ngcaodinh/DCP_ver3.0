import { performance } from 'node:perf_hooks';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AdminAuditLogModel, type AdminAuditAction } from '../../models/adminAuditLogModel';

const SHOULD_RUN_BENCHMARK = process.env.RUN_DASHBOARD_MONGO_QUERY_BENCHMARK === 'true';
const benchmarkDescribe = SHOULD_RUN_BENCHMARK ? describe : describe.skip;
const SINGLE_ID_LOOKUP_COUNT = 10_000;
const FILTERED_PAGINATION_COUNT = 6_000;
const AGGREGATION_LOOKUP_COUNT = 4_000;
const TOTAL_REQUEST_COUNT = SINGLE_ID_LOOKUP_COUNT + FILTERED_PAGINATION_COUNT + AGGREGATION_LOOKUP_COUNT;
const DATASET_RECORD_COUNT = 24_000;
const ACTOR_COUNT = 500;
const PAGE_SIZE = 20;
const WARMUP_REQUEST_COUNT = 100;
const DATASET_START_TIME_MS = Date.parse('2026-09-17T00:00:00.000Z');
const ACTOR_COLLECTION_NAME = 'dashboard_benchmark_actors';
const ACTION_TYPES = ['MANUAL_APPROVE', 'MANUAL_REJECT', 'FEEDBACK_FLAG', 'SBT_MINT_RERUN_REQUESTED'] as const satisfies readonly AdminAuditAction[];

interface QueryBenchmarkMetrics {
  sampleCount: number;
  successCount: number;
  successRatePercent: number;
  errorCount: number;
  errorRatePercent: number;
  totalDurationMs: number;
  meanDurationMs: number;
}

interface DashboardQueryWorkloadMetrics {
  singleIdLookup: QueryBenchmarkMetrics | null;
  filteredPagination: QueryBenchmarkMetrics | null;
  aggregationLookup: QueryBenchmarkMetrics | null;
  overall: QueryBenchmarkMetrics | null;
}

let mongoServer: MongoMemoryServer;
let workloadMetrics: DashboardQueryWorkloadMetrics = {
  singleIdLookup: null,
  filteredPagination: null,
  aggregationLookup: null,
  overall: null
};

/** Tạo ID audit ổn định để lookup đơn lẻ đi qua unique index MongoDB. */
function createActionId(recordIndex: number): string {
  return `dashboard-workload-${recordIndex.toString().padStart(5, '0')}`;
}

/** Tạo dữ liệu audit tổng hợp, có ngày tạo và actor để mô phỏng bảng Dashboard. */
function createAuditRecord(recordIndex: number): Record<string, unknown> {
  const actionType = ACTION_TYPES[recordIndex % ACTION_TYPES.length]!;
  const createdAt = new Date(DATASET_START_TIME_MS + recordIndex * 1_000);
  return {
    actionId: createActionId(recordIndex),
    actorType: 'ADMIN',
    adminId: `dashboard-actor-${(recordIndex % ACTOR_COUNT).toString().padStart(3, '0')}`,
    adminRole: 'admin',
    actionType,
    targetId: `dashboard-target-${(recordIndex % 2_000).toString().padStart(4, '0')}`,
    targetType: 'DISBURSEMENT_REQUEST',
    reason: 'Dữ liệu benchmark truy vấn MongoDB Dashboard.',
    context: {},
    requiresEscalation: false,
    escalationPolicy: null,
    archiveState: 'HOT',
    archivedAt: null,
    archiveLocator: null,
    archiveChecksum: null,
    createdAt
  };
}

/** Khởi tạo collection actor dùng ở stage $lookup và index foreign key tương ứng. */
async function seedDashboardBenchmarkData(): Promise<void> {
  await AdminAuditLogModel.insertMany(Array.from({ length: DATASET_RECORD_COUNT }, (_, index) => createAuditRecord(index + 1)));
  const actorCollection = mongoose.connection.collection(ACTOR_COLLECTION_NAME);
  await actorCollection.insertMany(Array.from({ length: ACTOR_COUNT }, (_, index) => ({
    adminId: `dashboard-actor-${index.toString().padStart(3, '0')}`,
    displayName: `Dashboard Actor ${index + 1}`,
    status: 'ACTIVE'
  })));
  await actorCollection.createIndex({ adminId: 1 }, { unique: true });
}

/** Đo từng request độc lập để mean phản ánh latency thay vì throughput batch. */
async function measureQueries(
  sampleCount: number,
  executeQuery: (sampleIndex: number) => Promise<boolean>
): Promise<QueryBenchmarkMetrics> {
  const durationsMs: number[] = [];
  let successCount = 0;
  let errorCount = 0;

  for (let sampleIndex = 0; sampleIndex < sampleCount; sampleIndex += 1) {
    const startedAt = performance.now();
    try {
      if (await executeQuery(sampleIndex)) successCount += 1;
    } catch {
      errorCount += 1;
    }
    durationsMs.push(performance.now() - startedAt);
  }

  const totalDurationMs = durationsMs.reduce((total, duration) => total + duration, 0);
  const round = (value: number): number => Number(value.toFixed(3));
  return {
    sampleCount,
    successCount,
    successRatePercent: round(successCount / sampleCount * 100),
    errorCount,
    errorRatePercent: round(errorCount / sampleCount * 100),
    totalDurationMs: round(totalDurationMs),
    meanDurationMs: round(totalDurationMs / sampleCount)
  };
}

/** Chạy lookup actionId bằng unique index, tương đương mở một bản ghi Dashboard theo định danh. */
async function executeSingleIdLookup(sampleIndex: number): Promise<boolean> {
  const recordIndex = sampleIndex % DATASET_RECORD_COUNT + 1;
  const record = await AdminAuditLogModel.findOne({ actionId: createActionId(recordIndex) })
    .hint({ actionId: 1 })
    .select({ _id: 0, actionId: 1, actionType: 1, targetId: 1, createdAt: 1 })
    .lean()
    .exec();
  return record?.actionId === createActionId(recordIndex);
}

/** Chạy lọc action theo khoảng thời gian, sắp xếp và phân trang trên compound index. */
async function executeFilteredPagination(sampleIndex: number): Promise<boolean> {
  const actionType = ACTION_TYPES[sampleIndex % ACTION_TYPES.length]!;
  const records = await AdminAuditLogModel.find({
    actionType,
    createdAt: {
      $gte: new Date(DATASET_START_TIME_MS),
      $lt: new Date(DATASET_START_TIME_MS + DATASET_RECORD_COUNT * 1_000)
    }
  })
    .hint({ actionType: 1, createdAt: -1 })
    .sort({ createdAt: -1 })
    .skip(sampleIndex % 100 * PAGE_SIZE)
    .limit(PAGE_SIZE)
    .select({ _id: 0, actionId: 1, actionType: 1, createdAt: 1 })
    .lean()
    .exec();
  return records.length === PAGE_SIZE && records.every(record => record.actionType === actionType);
}

/** Chạy pipeline Dashboard gồm match, sort, limit và $lookup actor để đo truy vấn tổng hợp phức hợp. */
async function executeAggregationLookup(sampleIndex: number): Promise<boolean> {
  const actionType = ACTION_TYPES[sampleIndex % ACTION_TYPES.length]!;
  const records = await AdminAuditLogModel.aggregate<{
    actionId: string;
    actor: { displayName: string };
  }>([
    { $match: { actionType, archiveState: 'HOT' } },
    { $sort: { createdAt: -1 } },
    { $limit: PAGE_SIZE },
    {
      $lookup: {
        from: ACTOR_COLLECTION_NAME,
        localField: 'adminId',
        foreignField: 'adminId',
        as: 'actor'
      }
    },
    { $unwind: '$actor' },
    { $project: { _id: 0, actionId: 1, 'actor.displayName': 1 } }
  ]).hint({ actionType: 1, createdAt: -1 }).exec();
  return records.length === PAGE_SIZE && records.every(record => Boolean(record.actionId && record.actor.displayName));
}

/** Làm nóng ba đường truy vấn để không tính chi phí khởi tạo driver và JIT vào kết quả. */
async function warmUpQueries(): Promise<void> {
  for (let sampleIndex = 0; sampleIndex < WARMUP_REQUEST_COUNT; sampleIndex += 1) {
    await executeSingleIdLookup(sampleIndex);
    await executeFilteredPagination(sampleIndex);
    await executeAggregationLookup(sampleIndex);
  }
}

/** Gộp ba nhóm workload theo số request thực tế để tạo weighted average. */
function calculateOverallMetrics(metrics: QueryBenchmarkMetrics[]): QueryBenchmarkMetrics {
  const totalDurationMs = metrics.reduce((total, metric) => total + metric.totalDurationMs, 0);
  const sampleCount = metrics.reduce((total, metric) => total + metric.sampleCount, 0);
  const successCount = metrics.reduce((total, metric) => total + metric.successCount, 0);
  const errorCount = metrics.reduce((total, metric) => total + metric.errorCount, 0);
  const round = (value: number): number => Number(value.toFixed(3));
  return {
    sampleCount,
    successCount,
    successRatePercent: round(successCount / sampleCount * 100),
    errorCount,
    errorRatePercent: round(errorCount / sampleCount * 100),
    totalDurationMs: round(totalDurationMs),
    meanDurationMs: round(totalDurationMs / sampleCount)
  };
}

benchmarkDescribe('dashboard MongoDB query-workload benchmark', () => {
  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    await AdminAuditLogModel.init();
    await seedDashboardBenchmarkData();
    await warmUpQueries();
  }, 120_000);

  afterAll(async () => {
    console.info(`DCP_DASHBOARD_MONGO_QUERY_BENCHMARK=${JSON.stringify({
      environment: { mongodb: 'MongoMemoryServer', node: process.version, platform: process.platform },
      dataset: { auditRecords: DATASET_RECORD_COUNT, actors: ACTOR_COUNT },
      workload: workloadMetrics
    })}`);
    await mongoose.disconnect();
    await mongoServer.stop();
  });

  it('đo 20.000 query Dashboard trên MongoDB theo độ phức tạp', async () => {
    workloadMetrics.singleIdLookup = await measureQueries(SINGLE_ID_LOOKUP_COUNT, executeSingleIdLookup);
    workloadMetrics.filteredPagination = await measureQueries(FILTERED_PAGINATION_COUNT, executeFilteredPagination);
    workloadMetrics.aggregationLookup = await measureQueries(AGGREGATION_LOOKUP_COUNT, executeAggregationLookup);
    workloadMetrics.overall = calculateOverallMetrics([
      workloadMetrics.singleIdLookup,
      workloadMetrics.filteredPagination,
      workloadMetrics.aggregationLookup
    ]);

    expect(workloadMetrics.overall).toMatchObject({
      sampleCount: TOTAL_REQUEST_COUNT,
      successCount: TOTAL_REQUEST_COUNT,
      errorCount: 0,
      successRatePercent: 100,
      errorRatePercent: 0
    });
  }, 180_000);
});
