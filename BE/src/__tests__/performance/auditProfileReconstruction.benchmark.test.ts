import { performance } from 'node:perf_hooks';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AdminAuditLogModel, type AdminAuditAction, type CanonicalAdminAuditLogRecord } from '../../models/adminAuditLogModel';

const SHOULD_RUN_BENCHMARK = process.env.RUN_AUDIT_PROFILE_RECONSTRUCTION_BENCHMARK === 'true';
const benchmarkDescribe = SHOULD_RUN_BENCHMARK ? describe : describe.skip;
const VALID_PROFILE_COUNT = 100;
const MISSING_EVIDENCE_PROFILE_COUNT = 10;
const CONFLICTING_DATA_PROFILE_COUNT = 10;
const WARMUP_SAMPLE_COUNT = 20;
const EXPECTED_ACTIONS = [
  'MANUAL_APPROVE',
  'DISBURSEMENT_COMMITTEE_VOTE_APPROVE',
  'DISBURSEMENT_COMMITTEE_EXECUTION_RECOVERED'
] as const satisfies readonly AdminAuditAction[];

interface AuditProfile {
  profileId: string;
  records: Pick<CanonicalAdminAuditLogRecord, 'actionId' | 'actionType' | 'targetId' | 'targetType' | 'createdAt'>[];
}

interface ReconstructionResult {
  isReconstructed: boolean;
  hasMissingEvidence: boolean;
  hasConflictingData: boolean;
}

interface LatencyStatistics {
  sampleCount: number;
  meanMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
}

interface ReconstructionMetrics extends LatencyStatistics {
  reconstructionRatePercent: number;
  missingEvidenceRatePercent: number;
  conflictingDataRatePercent: number;
}

let mongoServer: MongoMemoryServer;
let dashboardMetrics: ReconstructionMetrics | null = null;
let apiIndexMetrics: ReconstructionMetrics | null = null;

/** Tạo định danh hồ sơ cố định để benchmark tái lập giữa các lần chạy. */
function createProfileId(prefix: string, profileIndex: number): string {
  return `${prefix}-${profileIndex.toString().padStart(3, '0')}`;
}

/** Tạo các audit event canonical hợp lệ cho một hồ sơ giải ngân đầy đủ. */
function createProfileRecords(profileId: string, options?: { omitExecution?: boolean; addReject?: boolean }): CanonicalAdminAuditLogRecord[] {
  const actions = options?.omitExecution
    ? EXPECTED_ACTIONS.filter(action => action !== 'DISBURSEMENT_COMMITTEE_EXECUTION_RECOVERED')
    : EXPECTED_ACTIONS;
  const createdAtBase = new Date('2026-09-17T00:00:00.000Z').getTime();
  const records = actions.map<CanonicalAdminAuditLogRecord>((actionType, actionIndex) => ({
    actionId: `${profileId}-${actionType}`,
    actorType: 'ADMIN',
    adminId: 'benchmark-admin',
    adminRole: 'admin',
    actionType,
    targetId: profileId,
    targetType: 'DISBURSEMENT_REQUEST',
    reason: 'Dữ liệu benchmark tái dựng hồ sơ kiểm toán.',
    ipAddress: null,
    userAgent: null,
    context: {},
    requiresEscalation: false,
    escalationPolicy: null,
    archiveState: 'HOT',
    archivedAt: null,
    archiveLocator: null,
    archiveChecksum: null,
    createdAt: new Date(createdAtBase + actionIndex * 1_000)
  }));
  if (options?.addReject) {
    records.push({
      actionId: `${profileId}-MANUAL_REJECT`,
      actorType: 'ADMIN',
      adminId: 'benchmark-admin',
      adminRole: 'admin',
      actionType: 'MANUAL_REJECT',
      targetId: profileId,
      targetType: 'DISBURSEMENT_REQUEST',
      reason: 'Lỗi có chủ đích để kiểm tra phát hiện mâu thuẫn.',
      ipAddress: null,
      userAgent: null,
      context: {},
      requiresEscalation: false,
      escalationPolicy: null,
      archiveState: 'HOT',
      archivedAt: null,
      archiveLocator: null,
      archiveChecksum: null,
      createdAt: new Date(createdAtBase + EXPECTED_ACTIONS.length * 1_000)
    });
  }
  return records;
}

/** Tạo tập hồ sơ tốt và hai nhóm lỗi có chủ đích để kiểm chứng công thức ARR. */
async function seedBenchmarkProfiles(): Promise<void> {
  const validProfiles = Array.from({ length: VALID_PROFILE_COUNT }, (_, index) => createProfileRecords(createProfileId('valid', index + 1)));
  const missingEvidenceProfiles = Array.from(
    { length: MISSING_EVIDENCE_PROFILE_COUNT },
    (_, index) => createProfileRecords(createProfileId('missing', index + 1), { omitExecution: true })
  );
  const conflictingProfiles = Array.from(
    { length: CONFLICTING_DATA_PROFILE_COUNT },
    (_, index) => createProfileRecords(createProfileId('conflict', index + 1), { addReject: true })
  );
  await AdminAuditLogModel.insertMany([...validProfiles, ...missingEvidenceProfiles, ...conflictingProfiles].flat());
}

/** Đánh giá đủ evidence và phát hiện hai quyết định cuối cùng đối nghịch trong cùng hồ sơ. */
function reconstructAuditProfile(profile: AuditProfile): ReconstructionResult {
  const actionTypes = new Set(profile.records.map(record => record.actionType));
  const hasMissingEvidence = EXPECTED_ACTIONS.some(action => !actionTypes.has(action));
  const hasConflictingData = actionTypes.has('MANUAL_APPROVE') && actionTypes.has('MANUAL_REJECT');
  return {
    isReconstructed: !hasMissingEvidence && !hasConflictingData,
    hasMissingEvidence,
    hasConflictingData
  };
}

/** Tính latency percentile và các tỷ lệ chất lượng từ từng lần tái dựng độc lập. */
function calculateMetrics(durationsMs: number[], results: ReconstructionResult[]): ReconstructionMetrics {
  const sortedDurations = [...durationsMs].sort((left, right) => left - right);
  const percentile = (value: number): number => sortedDurations[Math.max(0, Math.ceil(sortedDurations.length * value) - 1)] ?? 0;
  const round = (value: number): number => Number(value.toFixed(3));
  return {
    sampleCount: results.length,
    meanMs: round(durationsMs.reduce((sum, duration) => sum + duration, 0) / durationsMs.length),
    p50Ms: round(percentile(0.5)),
    p95Ms: round(percentile(0.95)),
    p99Ms: round(percentile(0.99)),
    reconstructionRatePercent: round(results.filter(result => result.isReconstructed).length / results.length * 100),
    missingEvidenceRatePercent: round(results.filter(result => result.hasMissingEvidence).length / results.length * 100),
    conflictingDataRatePercent: round(results.filter(result => result.hasConflictingData).length / results.length * 100)
  };
}

/** Đọc qua Mongoose và dựng DTO tương đương luồng Dashboard/Explorer. */
async function reconstructForDashboard(profileId: string): Promise<ReconstructionResult> {
  const records = await AdminAuditLogModel.find({ targetId: profileId, targetType: 'DISBURSEMENT_REQUEST' })
    .select({ actionId: 1, actionType: 1, targetId: 1, targetType: 1, createdAt: 1 })
    .sort({ createdAt: 1, actionId: 1 })
    .lean<AuditProfile['records']>()
    .exec();
  return reconstructAuditProfile({ profileId, records });
}

/** Đọc trực tiếp projection qua MongoDB index, tương đương đối soát tự động bằng API. */
async function reconstructForApiIndex(profileId: string): Promise<ReconstructionResult> {
  const records = await mongoose.connection.collection('admin_audit_logs')
    .find<AuditProfile['records'][number]>(
      { targetId: profileId, targetType: 'DISBURSEMENT_REQUEST' },
      { projection: { _id: 0, actionId: 1, actionType: 1, targetId: 1, targetType: 1, createdAt: 1 } }
    )
    .sort({ createdAt: 1, actionId: 1 })
    .toArray();
  return reconstructAuditProfile({ profileId, records });
}

/** Làm nóng query path trước khi lấy mẫu latency để loại chi phí khởi tạo index và driver. */
async function warmUp(reconstruct: (profileId: string) => Promise<ReconstructionResult>): Promise<void> {
  for (let index = 0; index < WARMUP_SAMPLE_COUNT; index += 1) {
    await reconstruct(createProfileId('valid', index % VALID_PROFILE_COUNT + 1));
  }
}

/** Đo tuần tự từng hồ sơ để p50 là latency một hồ sơ, không phải throughput đồng thời. */
async function measureValidProfiles(reconstruct: (profileId: string) => Promise<ReconstructionResult>): Promise<ReconstructionMetrics> {
  await warmUp(reconstruct);
  const durationsMs: number[] = [];
  const results: ReconstructionResult[] = [];
  for (let index = 0; index < VALID_PROFILE_COUNT; index += 1) {
    const startedAt = performance.now();
    const result = await reconstruct(createProfileId('valid', index + 1));
    durationsMs.push(performance.now() - startedAt);
    results.push(result);
  }
  return calculateMetrics(durationsMs, results);
}

benchmarkDescribe('audit-profile reconstruction benchmark on real MongoDB', () => {
  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    await AdminAuditLogModel.init();
    await seedBenchmarkProfiles();
  }, 60_000);

  afterAll(async () => {
    console.info(`DCP_AUDIT_PROFILE_RECONSTRUCTION_BENCHMARK=${JSON.stringify({
      environment: { mongodb: 'MongoMemoryServer', node: process.version, platform: process.platform },
      dataset: {
        validProfiles: VALID_PROFILE_COUNT,
        missingEvidenceProfiles: MISSING_EVIDENCE_PROFILE_COUNT,
        conflictingDataProfiles: CONFLICTING_DATA_PROFILE_COUNT,
        eventsPerCompleteProfile: EXPECTED_ACTIONS.length
      },
      dashboardExplorer: dashboardMetrics,
      apiIndexReconciliation: apiIndexMetrics
    })}`);
    await mongoose.disconnect();
    await mongoServer.stop();
  });

  it('tái dựng đúng hồ sơ hoàn chỉnh và phát hiện riêng thiếu evidence hoặc mâu thuẫn', async () => {
    const validResults = await Promise.all(Array.from(
      { length: VALID_PROFILE_COUNT },
      (_, index) => reconstructForDashboard(createProfileId('valid', index + 1))
    ));
    const missingResults = await Promise.all(Array.from(
      { length: MISSING_EVIDENCE_PROFILE_COUNT },
      (_, index) => reconstructForDashboard(createProfileId('missing', index + 1))
    ));
    const conflictingResults = await Promise.all(Array.from(
      { length: CONFLICTING_DATA_PROFILE_COUNT },
      (_, index) => reconstructForDashboard(createProfileId('conflict', index + 1))
    ));

    expect(validResults.every(result => result.isReconstructed && !result.hasMissingEvidence && !result.hasConflictingData)).toBe(true);
    expect(missingResults.every(result => !result.isReconstructed && result.hasMissingEvidence && !result.hasConflictingData)).toBe(true);
    expect(conflictingResults.every(result => !result.isReconstructed && !result.hasMissingEvidence && result.hasConflictingData)).toBe(true);
  });

  it('đo p50 tái dựng 100 hồ sơ hợp lệ qua Dashboard/Explorer và API/index', async () => {
    dashboardMetrics = await measureValidProfiles(reconstructForDashboard);
    apiIndexMetrics = await measureValidProfiles(reconstructForApiIndex);

    expect(dashboardMetrics).toMatchObject({
      sampleCount: VALID_PROFILE_COUNT,
      reconstructionRatePercent: 100,
      missingEvidenceRatePercent: 0,
      conflictingDataRatePercent: 0
    });
    expect(apiIndexMetrics).toMatchObject({
      sampleCount: VALID_PROFILE_COUNT,
      reconstructionRatePercent: 100,
      missingEvidenceRatePercent: 0,
      conflictingDataRatePercent: 0
    });
  });
});
