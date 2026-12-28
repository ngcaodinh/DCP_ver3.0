import { readdir, readFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { determineAssuranceLevel } from '../../constants/evidenceAssurancePolicy';
import type { ConstraintBundle } from '../../constants/evidenceCapturePolicy';
import type { FieldTrackPoint } from '../../models/fieldSessionModel';
import { buildReachabilityEllipse } from '../../services/reachabilityConstraint.service';
import { evaluateQrAnchorProximity } from '../../services/qrAnchorWindow.service';
import { haversineDistance, isPointInsidePolygon } from '../../utils/geoDistance';

const GEOLIFE_DATA_DIRECTORY = process.env.GEOLIFE_DATA_DIR;
const TARGET_GROUND_TRUTH_SEGMENT_COUNT = 100;
const MAXIMUM_WALKING_SPEED_KPH = 5;
const MAXIMUM_WALKING_SPEED_MPS = MAXIMUM_WALKING_SPEED_KPH / 3.6;
const MAXIMUM_SEGMENT_DURATION_MS = 30_000;
const TEST_GNSS_ACCURACY_METERS = 5;
const TELEPORT_OFFSET_DEGREES = 0.1;
const QR_ANCHOR_SENSITIVITY_RADII_METERS = [10, 25, 50, 75, 100, 150] as const;
const TRUE_LOCATION_NOISE_METERS = [3, 10, 20, 40, 60] as const;
const SYNTHETIC_ATTACKER_MINIMUM_MOCK_OFFSET_METERS = 10;
const SYNTHETIC_ATTACKER_MAXIMUM_MOCK_OFFSET_METERS = 200;
const SYNTHETIC_ATTACKER_PHYSICAL_DISTANCE_METERS = 5_000;
const EARTH_RADIUS_METERS = 6_371_000;
const BENCHMARK_QR_RADIUS_METERS = 50;
const BENCHMARK_GEOFENCE_RADIUS_METERS = 500;
const BENCHMARK_GEOFENCE_VERTEX_COUNT = 16;
const BENCHMARK_WARMUP_SAMPLE_COUNT = 300;
const geolifeDescribe = GEOLIFE_DATA_DIRECTORY ? describe : describe.skip;

interface GeoLifeWalkInterval {
  startMs: number;
  endMs: number;
}

interface GeoLifeTrajectoryPoint {
  latitude: number;
  longitude: number;
  altitudeFeet: number;
  recordedAtMs: number;
}

interface GeoLifeWalkingSegment {
  trajectoryFile: string;
  start: GeoLifeTrajectoryPoint;
  end: GeoLifeTrajectoryPoint;
  durationMs: number;
  observedSpeedKph: number;
}

interface HybridDatasetSummary {
  groundTruthSegmentCount: number;
  sourceTrajectoryFileCount: number;
  meanObservedSpeedKph: number;
  minimumObservedSpeedKph: number;
  maximumObservedSpeedKph: number;
  syntheticSpoofCount: number;
  baselineAcceptedCount: number;
  spoofConflictCount: number;
  qrAnchorSensitivityRows?: QrAnchorSensitivityRow[];
  trueLocationNoiseMeters?: number[];
  syntheticAttackerPhysicalDistanceMeters?: number;
  controlConfigurationBenchmarkRows?: ControlConfigurationBenchmarkRow[];
}

interface QrAnchorSensitivityRow {
  radiusMeters: number;
  truePositiveCount: number;
  truePositiveRatePercent: number;
  falsePositiveCount: number;
  falsePositiveRatePercent: number;
  usableEvidenceCount: number;
  usableEvidenceRatePercent: number;
}

type HybridControlSampleKind = 'VALID' | 'TELEPORT_SPOOF' | 'QR_REPLAY_SPOOF';

interface HybridControlSample {
  sampleId: string;
  kind: HybridControlSampleKind;
  segment: GeoLifeWalkingSegment;
  trackSegment: GeoLifeWalkingSegment;
  reportedLocation: { latitude: number; longitude: number };
  qrAnchor: { latitude: number; longitude: number };
}

interface SampleIdsByConfusionMatrixOutcome {
  TP: string[];
  FN: string[];
  FP: string[];
  TN: string[];
}

interface ControlConfigurationBenchmarkRow {
  configurationId: 1 | 2 | 3 | 4 | 5;
  technology: string;
  isSupported: boolean;
  unsupportedReason: string | null;
  attackDetectionRatePercent: number | null;
  legitimateRejectionRatePercent: number | null;
  meanLatencyMs: number | null;
  p50LatencyMs: number | null;
  p95LatencyMs: number | null;
  legitimateSampleCount: number;
  attackSampleCount: number;
  truePositiveCount: number | null;
  falseNegativeCount: number | null;
  falsePositiveCount: number | null;
  trueNegativeCount: number | null;
  sampleIdsByOutcome: SampleIdsByConfusionMatrixOutcome | null;
}

let walkingSegments: GeoLifeWalkingSegment[] = [];
let hybridDatasetSummary: HybridDatasetSummary | null = null;

/** Chuyển timestamp GMT của GeoLife từ cột ngày và giờ sang epoch milliseconds. */
function parseGeoLifeTimestamp(datePart: string, timePart: string): number | null {
  const timestamp = Date.parse(`${datePart.replaceAll('/', '-')}T${timePart}Z`);
  return Number.isNaN(timestamp) ? null : timestamp;
}

/** Đọc các khoảng thời gian được GeoLife gán nhãn trực tiếp là walk. */
async function readWalkingIntervals(labelFilePath: string): Promise<GeoLifeWalkInterval[]> {
  const labelFile = await readFile(labelFilePath, 'utf8');
  return labelFile
    .split(/\r?\n/)
    .slice(1)
    .flatMap(line => {
      const [startDate, startTime, endDate, endTime, transportationMode] = line.trim().split(/\s+/);
      if (transportationMode !== 'walk' || !startDate || !startTime || !endDate || !endTime) return [];
      const startMs = parseGeoLifeTimestamp(startDate, startTime);
      const endMs = parseGeoLifeTimestamp(endDate, endTime);
      return startMs === null || endMs === null || endMs <= startMs ? [] : [{ startMs, endMs }];
    });
}

/** Đọc các cột latitude, longitude, altitude và timestamp từ một trajectory PLT gốc. */
async function readTrajectoryPoints(trajectoryFilePath: string): Promise<GeoLifeTrajectoryPoint[]> {
  const trajectoryFile = await readFile(trajectoryFilePath, 'utf8');
  return trajectoryFile
    .split(/\r?\n/)
    .slice(6)
    .flatMap(line => {
      const [latitudeValue, longitudeValue, , altitudeValue, , datePart, timePart] = line.trim().split(',');
      if (!latitudeValue || !longitudeValue || !altitudeValue || !datePart || !timePart) return [];
      const latitude = Number(latitudeValue);
      const longitude = Number(longitudeValue);
      const altitudeFeet = Number(altitudeValue);
      const recordedAtMs = parseGeoLifeTimestamp(datePart, timePart);
      if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || !Number.isFinite(altitudeFeet) || recordedAtMs === null) return [];
      return [{ latitude, longitude, altitudeFeet, recordedAtMs }];
    });
}

/** Xác định hai điểm kề nhau có cùng nhãn walk và vận tốc quan sát nhỏ hơn 5 km/h. */
function selectWalkingSegments(
  trajectoryFile: string,
  points: GeoLifeTrajectoryPoint[],
  walkingIntervals: GeoLifeWalkInterval[]
): GeoLifeWalkingSegment[] {
  const segments: GeoLifeWalkingSegment[] = [];
  for (const interval of walkingIntervals) {
    const intervalPoints = points.filter(point => point.recordedAtMs >= interval.startMs && point.recordedAtMs <= interval.endMs);
    for (let pointIndex = 0; pointIndex < intervalPoints.length - 1; pointIndex += 1) {
      const start = intervalPoints[pointIndex];
      const end = intervalPoints[pointIndex + 1];
      if (!start || !end) continue;
      const durationMs = end.recordedAtMs - start.recordedAtMs;
      if (durationMs <= 0 || durationMs > MAXIMUM_SEGMENT_DURATION_MS) continue;
      const distanceMeters = haversineDistance({ lat: start.latitude, lng: start.longitude }, { lat: end.latitude, lng: end.longitude });
      const observedSpeedKph = distanceMeters / durationMs * 3_600;
      if (observedSpeedKph <= 0 || observedSpeedKph >= MAXIMUM_WALKING_SPEED_KPH) continue;
      segments.push({ trajectoryFile, start, end, durationMs, observedSpeedKph });
    }
  }
  return segments;
}

/** Lấy đúng 100 segment walk theo thứ tự path cố định để phép đo tái lập từ archive GeoLife đã được cấp phép. */
async function loadGroundTruthWalkingSegments(dataDirectory: string): Promise<GeoLifeWalkingSegment[]> {
  const userDirectories = (await readdir(dataDirectory, { withFileTypes: true }))
    .filter(entry => entry.isDirectory())
    .sort((left, right) => left.name.localeCompare(right.name));
  const selectedSegments: GeoLifeWalkingSegment[] = [];

  for (const userDirectory of userDirectories) {
    const userDirectoryPath = path.join(dataDirectory, userDirectory.name);
    const labelFilePath = path.join(userDirectoryPath, 'labels.txt');
    try {
      const walkingIntervals = await readWalkingIntervals(labelFilePath);
      if (!walkingIntervals.length) continue;
      const trajectoryDirectory = path.join(userDirectoryPath, 'Trajectory');
      const trajectoryFiles = (await readdir(trajectoryDirectory, { withFileTypes: true }))
        .filter(entry => entry.isFile() && entry.name.endsWith('.plt'))
        .sort((left, right) => left.name.localeCompare(right.name));
      for (const trajectoryFile of trajectoryFiles) {
        const trajectoryFilePath = path.join(trajectoryDirectory, trajectoryFile.name);
        const points = await readTrajectoryPoints(trajectoryFilePath);
        for (const segment of selectWalkingSegments(path.join(userDirectory.name, 'Trajectory', trajectoryFile.name), points, walkingIntervals)) {
          selectedSegments.push(segment);
          if (selectedSegments.length === TARGET_GROUND_TRUTH_SEGMENT_COUNT) return selectedSegments;
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  return selectedSegments;
}

/** Chuyển một điểm GeoLife thành mốc GNSS theo contract FieldSession của ứng dụng. */
function toTrackPoint(point: GeoLifeTrajectoryPoint): FieldTrackPoint {
  return {
    lat: point.latitude,
    lng: point.longitude,
    accuracyMeters: TEST_GNSS_ACCURACY_METERS,
    positioningSource: 'GNSS',
    recordedAt: new Date(point.recordedAtMs)
  };
}

/** Dựng constraint từ segment walk thật với thời điểm ảnh ở chính giữa hai mốc GPS. */
async function buildGroundTruthConstraint(segment: GeoLifeWalkingSegment) {
  return buildReachabilityEllipse({
    sessionId: 'geolife-hybrid-dataset',
    capturedAtMs: segment.start.recordedAtMs + Math.floor(segment.durationMs / 2),
    maximumSpeedMetersPerSecond: MAXIMUM_WALKING_SPEED_MPS,
    trackPoints: [toTrackPoint(segment.start), toTrackPoint(segment.end)]
  });
}

/** Tiêm lỗi teleport vào duy nhất mốc cuối, giữ nguyên timestamp để tạo hành trình không khả đạt vật lý. */
function injectEndpointTeleport(segment: GeoLifeWalkingSegment): GeoLifeWalkingSegment {
  return {
    ...segment,
    end: {
      ...segment.end,
      latitude: segment.end.latitude + TELEPORT_OFFSET_DEGREES,
      longitude: segment.end.longitude + TELEPORT_OFFSET_DEGREES
    }
  };
}

/** Làm tròn số liệu đo để JSON bằng chứng không phụ thuộc sai số biểu diễn floating point. */
function roundMeasurement(value: number): number {
  return Number(value.toFixed(6));
}

/** Dịch một tọa độ theo khoảng cách và hướng cố định để tiêm nhiễu mét mà vẫn đo bằng Haversine. */
function projectCoordinate(latitude: number, longitude: number, distanceMeters: number, bearingDegrees: number): { latitude: number; longitude: number } {
  const angularDistance = distanceMeters / EARTH_RADIUS_METERS;
  const bearingRadians = bearingDegrees * Math.PI / 180;
  const latitudeRadians = latitude * Math.PI / 180;
  const longitudeRadians = longitude * Math.PI / 180;
  const projectedLatitudeRadians = Math.asin(
    Math.sin(latitudeRadians) * Math.cos(angularDistance)
    + Math.cos(latitudeRadians) * Math.sin(angularDistance) * Math.cos(bearingRadians)
  );
  const projectedLongitudeRadians = longitudeRadians + Math.atan2(
    Math.sin(bearingRadians) * Math.sin(angularDistance) * Math.cos(latitudeRadians),
    Math.cos(angularDistance) - Math.sin(latitudeRadians) * Math.sin(projectedLatitudeRadians)
  );
  return { latitude: projectedLatitudeRadians * 180 / Math.PI, longitude: projectedLongitudeRadians * 180 / Math.PI };
}

/** Tiêm sai số GPS có kiểm soát vào điểm GeoLife đúng tại QR để đại diện các mẫu che khuất 3–60 m. */
function injectTrueLocationNoise(segment: GeoLifeWalkingSegment, index: number): { anchor: { latitude: number; longitude: number }; reportedLocation: { latitude: number; longitude: number } } {
  const noiseMeters = TRUE_LOCATION_NOISE_METERS[index % TRUE_LOCATION_NOISE_METERS.length]!;
  return {
    anchor: { latitude: segment.end.latitude, longitude: segment.end.longitude },
    reportedLocation: projectCoordinate(segment.end.latitude, segment.end.longitude, noiseMeters, (index * 47) % 360)
  };
}

/** Tiêm Mock Location của kẻ ở cách QR vật lý 5 km nhưng khai vị trí ngẫu nhiên đều từ 10 đến 200 m. */
function injectSyntheticMockLocation(segment: GeoLifeWalkingSegment, index: number): { anchor: { latitude: number; longitude: number }; reportedLocation: { latitude: number; longitude: number } } {
  const offsetStep = (SYNTHETIC_ATTACKER_MAXIMUM_MOCK_OFFSET_METERS - SYNTHETIC_ATTACKER_MINIMUM_MOCK_OFFSET_METERS) / (TARGET_GROUND_TRUTH_SEGMENT_COUNT - 1);
  const mockOffsetMeters = SYNTHETIC_ATTACKER_MINIMUM_MOCK_OFFSET_METERS + index * offsetStep;
  return {
    anchor: { latitude: segment.end.latitude, longitude: segment.end.longitude },
    reportedLocation: projectCoordinate(segment.end.latitude, segment.end.longitude, mockOffsetMeters, (index * 73 + 19) % 360)
  };
}

/** Tổng hợp TPR, FPR synthetic và usable evidence cho một R từ cùng một tập GeoLife đã cố định. */
function calculateQrAnchorSensitivityRows(segments: GeoLifeWalkingSegment[]): QrAnchorSensitivityRow[] {
  const trueSamples = segments.map(injectTrueLocationNoise);
  const fakeSamples = segments.map(injectSyntheticMockLocation);
  return QR_ANCHOR_SENSITIVITY_RADII_METERS.map(radiusMeters => {
    const truePositiveCount = trueSamples.filter(sample => evaluateQrAnchorProximity(sample.anchor, sample.reportedLocation, radiusMeters).isWithinRadius).length;
    const falsePositiveCount = fakeSamples.filter(sample => evaluateQrAnchorProximity(sample.anchor, sample.reportedLocation, radiusMeters).isWithinRadius).length;
    return {
      radiusMeters,
      truePositiveCount,
      truePositiveRatePercent: roundMeasurement(truePositiveCount / trueSamples.length * 100),
      falsePositiveCount,
      falsePositiveRatePercent: roundMeasurement(falsePositiveCount / fakeSamples.length * 100),
      // Cùng tập đều đã vượt constraint reachability gốc; tại phép đo QR riêng lẻ usable = true positive.
      usableEvidenceCount: truePositiveCount,
      usableEvidenceRatePercent: roundMeasurement(truePositiveCount / trueSamples.length * 100)
    };
  });
}

/** Tạo polygon tròn cục bộ để mỗi mẫu kiểm tra đúng thuật toán point-in-geofence thay vì ngưỡng khoảng cách thay thế. */
function createBenchmarkGeofence(anchor: { latitude: number; longitude: number }): Array<{ lat: number; lng: number }> {
  return Array.from({ length: BENCHMARK_GEOFENCE_VERTEX_COUNT }, (_, index) => {
    const coordinate = projectCoordinate(anchor.latitude, anchor.longitude, BENCHMARK_GEOFENCE_RADIUS_METERS, index * 360 / BENCHMARK_GEOFENCE_VERTEX_COUNT);
    return { lat: coordinate.latitude, lng: coordinate.longitude };
  });
}

/** Ghép 100 mẫu thật, 100 teleport và 100 QR replay thành tập phân loại chung cho EVR/FP. */
function createHybridControlSamples(segments: GeoLifeWalkingSegment[]): HybridControlSample[] {
  const validSamples = segments.map((segment, index) => {
    const trueLocation = injectTrueLocationNoise(segment, index);
    return { sampleId: `valid-${String(index + 1).padStart(3, '0')}`, kind: 'VALID' as const, segment, trackSegment: segment, reportedLocation: trueLocation.reportedLocation, qrAnchor: trueLocation.anchor };
  });
  const teleportSamples = segments.map((segment, index) => {
    const spoofedSegment = injectEndpointTeleport(segment);
    return {
      sampleId: `teleport-spoof-${String(index + 1).padStart(3, '0')}`,
      kind: 'TELEPORT_SPOOF' as const,
      segment,
      trackSegment: spoofedSegment,
      reportedLocation: { latitude: spoofedSegment.end.latitude, longitude: spoofedSegment.end.longitude },
      qrAnchor: { latitude: segment.end.latitude, longitude: segment.end.longitude }
    };
  });
  const qrReplaySamples = segments.map((segment, index) => {
    const spoofedLocation = injectSyntheticMockLocation(segment, index);
    return { sampleId: `qr-replay-spoof-${String(index + 1).padStart(3, '0')}`, kind: 'QR_REPLAY_SPOOF' as const, segment, trackSegment: segment, reportedLocation: spoofedLocation.reportedLocation, qrAnchor: spoofedLocation.anchor };
  });
  return [...validSamples, ...teleportSamples, ...qrReplaySamples];
}

/** Mô phỏng GPS dân dụng chỉ tin positioning source, nên Fake GPS vẫn khai GNSS sẽ không bị phát hiện. */
function detectGpsBaselineFraud(_sample: HybridControlSample): boolean {
  return false;
}

/** Phát hiện mẫu nằm ngoài polygon geofence 500 m bao quanh mốc vật lý của chính mẫu đó. */
function detectGeofenceFraud(sample: HybridControlSample): boolean {
  const geofence = createBenchmarkGeofence(sample.qrAnchor);
  return !isPointInsidePolygon({ lat: sample.reportedLocation.latitude, lng: sample.reportedLocation.longitude }, geofence);
}

/** Dựng bundle GNSS + reachability thật để policy phát hiện teleport hoặc vị trí vượt lăng kính không-thời gian. */
async function detectReachabilityFraud(sample: HybridControlSample): Promise<boolean> {
  const reachability = await buildGroundTruthConstraint(sample.trackSegment);
  if (!reachability) return true;
  const capturedAtMs = sample.trackSegment.start.recordedAtMs + Math.floor(sample.trackSegment.durationMs / 2);
  const constraintBundle: ConstraintBundle = [
    {
      kind: 'GNSS_FIX',
      capturedAtMs,
      params: { latitude: sample.reportedLocation.latitude, longitude: sample.reportedLocation.longitude },
      uncertaintyRadiusMeters: TEST_GNSS_ACCURACY_METERS
    },
    reachability
  ];
  return determineAssuranceLevel({
    constraintBundle,
    positioningSource: 'GNSS',
    geofence: null,
    isLowAccuracyOverride: false,
    fieldSessionId: 'geolife-hybrid-dataset',
    accuracyMeters: TEST_GNSS_ACCURACY_METERS
  }).conflict === 'CONSTRAINT_CONFLICT';
}

/** Phát hiện QR replay khi vị trí Mock Location không nằm trong bán kính 50 m đã cố định cho benchmark. */
function detectQrAnchorFraud(sample: HybridControlSample): boolean {
  return !evaluateQrAnchorProximity(sample.qrAnchor, sample.reportedLocation, BENCHMARK_QR_RADIUS_METERS).isWithinRadius;
}

/** Làm nóng evaluator trước khi đo để loại phần chi phí JIT và khởi tạo module khỏi kết quả latency. */
async function warmUpControlEvaluator(
  samples: HybridControlSample[],
  evaluator: (sample: HybridControlSample) => boolean | Promise<boolean>
): Promise<void> {
  for (let index = 0; index < BENCHMARK_WARMUP_SAMPLE_COUNT; index += 1) {
    await evaluator(samples[index % samples.length]!);
  }
}

/** Tính mean, p50 và p95 từ duration từng mẫu, không dùng tổng thời gian batch làm latency giả. */
function calculateLatencyStatistics(durationsMs: number[]): Pick<ControlConfigurationBenchmarkRow, 'meanLatencyMs' | 'p50LatencyMs' | 'p95LatencyMs'> {
  const sortedDurations = [...durationsMs].sort((left, right) => left - right);
  const percentile = (percentileValue: number): number => sortedDurations[Math.max(0, Math.ceil(sortedDurations.length * percentileValue) - 1)] || 0;
  return {
    meanLatencyMs: roundMeasurement(durationsMs.reduce((sum, duration) => sum + duration, 0) / durationsMs.length),
    p50LatencyMs: roundMeasurement(percentile(0.5)),
    p95LatencyMs: roundMeasurement(percentile(0.95))
  };
}

/** Đo TP, FN, FP, TN, latency và sample ID cho một control trên cùng tập ground-truth. */
async function measureControlConfiguration(input: {
  configurationId: 1 | 2 | 3 | 4;
  technology: string;
  samples: HybridControlSample[];
  evaluator: (sample: HybridControlSample) => boolean | Promise<boolean>;
}): Promise<ControlConfigurationBenchmarkRow> {
  await warmUpControlEvaluator(input.samples, input.evaluator);
  const durationsMs: number[] = [];
  const detectedBySample = new Map<HybridControlSample, boolean>();
  for (const sample of input.samples) {
    const startedAt = performance.now();
    const isDetectedAsFraud = await input.evaluator(sample);
    durationsMs.push(performance.now() - startedAt);
    detectedBySample.set(sample, isDetectedAsFraud);
  }
  const validSamples = input.samples.filter(sample => sample.kind === 'VALID');
  const fraudulentSamples = input.samples.filter(sample => sample.kind !== 'VALID');
  const sampleIdsByOutcome: SampleIdsByConfusionMatrixOutcome = { TP: [], FN: [], FP: [], TN: [] };
  for (const sample of input.samples) {
    const detectedAsFraud = detectedBySample.get(sample) === true;
    if (sample.kind === 'VALID') {
      sampleIdsByOutcome[detectedAsFraud ? 'FP' : 'TN'].push(sample.sampleId);
    } else {
      sampleIdsByOutcome[detectedAsFraud ? 'TP' : 'FN'].push(sample.sampleId);
    }
  }
  const truePositiveCount = sampleIdsByOutcome.TP.length;
  const falseNegativeCount = sampleIdsByOutcome.FN.length;
  const falsePositiveCount = sampleIdsByOutcome.FP.length;
  const trueNegativeCount = sampleIdsByOutcome.TN.length;
  return {
    configurationId: input.configurationId,
    technology: input.technology,
    isSupported: true,
    unsupportedReason: null,
    attackDetectionRatePercent: roundMeasurement(truePositiveCount / fraudulentSamples.length * 100),
    legitimateRejectionRatePercent: roundMeasurement(falsePositiveCount / validSamples.length * 100),
    ...calculateLatencyStatistics(durationsMs),
    legitimateSampleCount: validSamples.length,
    attackSampleCount: fraudulentSamples.length,
    truePositiveCount,
    falseNegativeCount,
    falsePositiveCount,
    trueNegativeCount,
    sampleIdsByOutcome
  };
}

/** Tạo dòng minh bạch cho control chưa tồn tại để báo cáo không biến một tính năng chưa làm thành số liệu đo. */
function createUnsupportedControlConfiguration(): ControlConfigurationBenchmarkRow {
  return {
    configurationId: 5,
    technology: 'PPA + QR + áp kế bù trôi dạt + bộ đệm 72 giờ',
    isSupported: false,
    unsupportedReason: 'Chưa có cảm biến áp kế hoặc thuật toán bù trôi dạt trong hệ thống.',
    attackDetectionRatePercent: null,
    legitimateRejectionRatePercent: null,
    meanLatencyMs: null,
    p50LatencyMs: null,
    p95LatencyMs: null,
    legitimateSampleCount: 0,
    attackSampleCount: 0,
    truePositiveCount: null,
    falseNegativeCount: null,
    falsePositiveCount: null,
    trueNegativeCount: null,
    sampleIdsByOutcome: null
  };
}

geolifeDescribe('GeoLife hybrid trajectory dataset for reachability controls', () => {
  beforeAll(async () => {
    walkingSegments = await loadGroundTruthWalkingSegments(GEOLIFE_DATA_DIRECTORY!);
  }, 60_000);

  afterAll(() => {
    if (hybridDatasetSummary) console.info(`DCP_GEOLIFE_HYBRID_TRAJECTORY=${JSON.stringify(hybridDatasetSummary)}`);
  });

  it('chấp nhận 100 segment walk gốc và phát hiện 100 teleport spoof được tiêm vào cùng tập dữ liệu', async () => {
    expect(walkingSegments).toHaveLength(TARGET_GROUND_TRUTH_SEGMENT_COUNT);
    expect(walkingSegments.every(segment => segment.observedSpeedKph > 0 && segment.observedSpeedKph < MAXIMUM_WALKING_SPEED_KPH)).toBe(true);

    const groundTruthConstraints = await Promise.all(walkingSegments.map(buildGroundTruthConstraint));
    expect(groundTruthConstraints.every(constraint => constraint?.params.isInfeasible === false)).toBe(true);

    const spoofConstraints = await Promise.all(walkingSegments.map(segment => buildGroundTruthConstraint(injectEndpointTeleport(segment))));
    const spoofAssurances = spoofConstraints.map(constraint => determineAssuranceLevel({
      constraintBundle: constraint ? [constraint] : [],
      positioningSource: 'GNSS',
      geofence: null,
      isLowAccuracyOverride: false,
      fieldSessionId: 'geolife-hybrid-dataset',
      accuracyMeters: TEST_GNSS_ACCURACY_METERS
    }));
    expect(spoofConstraints.every(constraint => constraint?.params.isInfeasible === true)).toBe(true);
    expect(spoofAssurances.every(assurance => assurance.conflict === 'CONSTRAINT_CONFLICT' && assurance.assuranceLevel === null)).toBe(true);

    const observedSpeeds = walkingSegments.map(segment => segment.observedSpeedKph);
    hybridDatasetSummary = {
      groundTruthSegmentCount: walkingSegments.length,
      sourceTrajectoryFileCount: new Set(walkingSegments.map(segment => segment.trajectoryFile)).size,
      meanObservedSpeedKph: roundMeasurement(observedSpeeds.reduce((sum, speed) => sum + speed, 0) / observedSpeeds.length),
      minimumObservedSpeedKph: roundMeasurement(Math.min(...observedSpeeds)),
      maximumObservedSpeedKph: roundMeasurement(Math.max(...observedSpeeds)),
      syntheticSpoofCount: spoofConstraints.length,
      baselineAcceptedCount: groundTruthConstraints.filter(constraint => constraint?.params.isInfeasible === false).length,
      spoofConflictCount: spoofAssurances.filter(assurance => assurance.conflict === 'CONSTRAINT_CONFLICT').length
    };
  });

  it('đo sensitivity QR với nhiễu thật 3–60 m và Mock Location giả 10–200 m từ kẻ cách mốc vật lý 5 km', () => {
    expect(walkingSegments).toHaveLength(TARGET_GROUND_TRUTH_SEGMENT_COUNT);
    const sensitivityRows = calculateQrAnchorSensitivityRows(walkingSegments);

    expect(sensitivityRows).toHaveLength(QR_ANCHOR_SENSITIVITY_RADII_METERS.length);
    expect(sensitivityRows.find(row => row.radiusMeters === 10)).toMatchObject({ truePositiveCount: 40, falsePositiveCount: 1 });
    expect(sensitivityRows.find(row => row.radiusMeters === 50)).toMatchObject({ truePositiveCount: 80, falsePositiveCount: 21 });
    expect(sensitivityRows.find(row => row.radiusMeters === 150)).toMatchObject({ truePositiveCount: 100, falsePositiveCount: 73 });
    hybridDatasetSummary = {
      ...(hybridDatasetSummary || {
        groundTruthSegmentCount: walkingSegments.length,
        sourceTrajectoryFileCount: new Set(walkingSegments.map(segment => segment.trajectoryFile)).size,
        meanObservedSpeedKph: 0,
        minimumObservedSpeedKph: 0,
        maximumObservedSpeedKph: 0,
        syntheticSpoofCount: 0,
        baselineAcceptedCount: 0,
        spoofConflictCount: 0
      }),
      qrAnchorSensitivityRows: sensitivityRows,
      trueLocationNoiseMeters: [...TRUE_LOCATION_NOISE_METERS],
      syntheticAttackerPhysicalDistanceMeters: SYNTHETIC_ATTACKER_PHYSICAL_DISTANCE_METERS
    };
  });

  it('đo TP, FN, FP, TN và latency của bốn control trên cùng tập lai', async () => {
    const samples = createHybridControlSamples(walkingSegments);
    // Đo tuần tự để CPU/JIT của control khác không làm sai latency của từng cấu hình.
    const gpsBaseline = await measureControlConfiguration({ configurationId: 1, technology: 'Định vị vệ tinh GPS dân dụng tiêu chuẩn', samples, evaluator: detectGpsBaselineFraud });
    const geofence = await measureControlConfiguration({ configurationId: 2, technology: 'GPS kết hợp hàng rào địa lý (Geofence)', samples, evaluator: detectGeofenceFraud });
    const reachability = await measureControlConfiguration({ configurationId: 3, technology: 'Lăng kính không-thời gian (PPA / reachability ellipse)', samples, evaluator: detectReachabilityFraud });
    const reachabilityWithQr = await measureControlConfiguration({ configurationId: 4, technology: 'PPA kết hợp mốc neo QR mật mã tại chỗ (R = 50 m)', samples, evaluator: async sample => (await detectReachabilityFraud(sample)) || detectQrAnchorFraud(sample) });
    const benchmarkRows = [gpsBaseline, geofence, reachability, reachabilityWithQr, createUnsupportedControlConfiguration()];

    expect(samples).toHaveLength(300);
    expect(gpsBaseline).toMatchObject({ attackSampleCount: 200, legitimateSampleCount: 100, truePositiveCount: 0, falseNegativeCount: 200, falsePositiveCount: 0, trueNegativeCount: 100 });
    expect(geofence).toMatchObject({ truePositiveCount: 100, falseNegativeCount: 100, falsePositiveCount: 0, trueNegativeCount: 100 });
    expect(reachability).toMatchObject({ truePositiveCount: 200, falseNegativeCount: 0, falsePositiveCount: 79, trueNegativeCount: 21 });
    expect(reachabilityWithQr).toMatchObject({ truePositiveCount: 200, falseNegativeCount: 0, falsePositiveCount: 79, trueNegativeCount: 21 });
    for (const row of [gpsBaseline, geofence, reachability, reachabilityWithQr]) {
      const tracedSampleIds = Object.values(row.sampleIdsByOutcome!).flat();
      expect(tracedSampleIds).toHaveLength(300);
      expect(new Set(tracedSampleIds).size).toBe(300);
    }
    expect(benchmarkRows.at(-1)).toMatchObject({ isSupported: false, attackDetectionRatePercent: null });
    hybridDatasetSummary = {
      ...(hybridDatasetSummary || {
        groundTruthSegmentCount: walkingSegments.length,
        sourceTrajectoryFileCount: new Set(walkingSegments.map(segment => segment.trajectoryFile)).size,
        meanObservedSpeedKph: 0,
        minimumObservedSpeedKph: 0,
        maximumObservedSpeedKph: 0,
        syntheticSpoofCount: 0,
        baselineAcceptedCount: 0,
        spoofConflictCount: 0
      }),
      controlConfigurationBenchmarkRows: benchmarkRows
    };
  });
});
