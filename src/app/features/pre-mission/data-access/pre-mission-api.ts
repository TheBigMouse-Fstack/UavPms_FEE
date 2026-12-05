import { HttpClient, HttpHeaders, HttpParams } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import { forkJoin, map, Observable, of, switchMap } from 'rxjs';
import { environment } from '../../../../environments/environment';
import { unwrapApiData } from '../../../models/api.models';
import { formatVietnamDateTime } from '../../../shared/utils/date-format.util';
import { asRecord, readArray, readOptionalNumber } from '../../../shared/utils';
import {
  CreateMissionFromAssessmentRequest,
  CreatedMission,
} from '../../../models/missions.models';
import {
  AssessmentCreateRequest,
  AssessmentFilterOptions,
  AssessmentPage,
  AssessmentReEvaluateRequest,
  AssessmentTower,
  AssessmentTowerOption,
  DroneTechnicalInspectionResult,
  PersonnelCandidate,
  PreMissionAssessment,
  PreMissionWeatherForecast,
  ReadinessCheck,
  RegionOption,
  ResourceReadiness,
  SiteCheckItem,
  SubsystemHealth,
  TechnicalMetric,
  UavCandidate,
  UavTechnicalEligibility,
} from '../../../models/pre-mission.models';
import { RegionDroneOption } from './candidate-labels';

/** Một chỉ số trong biên bản kiểm định (`DroneInspectionMetricRequest`). */
export interface TechnicalInspectionMetricInput {
  readonly metricCode: string;
  readonly subsystem: string;
  readonly numericValue?: number | null;
  readonly boolValue?: boolean | null;
  readonly valueText?: string | null;
  readonly unit?: string | null;
  readonly passed?: boolean | null;
  readonly isRequired?: boolean;
  readonly critical?: boolean;
  readonly severity?: string;
}

/** Nội dung biên bản kiểm định gửi lên backend; `metrics` bắt buộc và không được rỗng. */
export interface TechnicalInspectionSubmission {
  readonly metrics: readonly TechnicalInspectionMetricInput[];
  readonly flightControllerUid?: string | null;
  readonly preMissionAssessmentId?: string | null;
  readonly notes?: string;
  readonly policyVersion?: string;
}

export function isValidGuid(val?: string | null): boolean {
  if (!val) return false;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val);
}

export function generateGuid(): string {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

/** Mô tả mã thời tiết WMO; trả `null` khi backend không gửi mã hoặc mã lạ (không bịa mô tả). */
export function getWeatherDescription(code: number | null | undefined): string | null {
  if (code == null) return null;
  if (code === 0) return 'Trời quang đãng, nắng tốt';
  if (code === 1 || code === 2) return 'Ít mây, tầm nhìn thoáng';
  if (code === 3) return 'Nhiều mây, mây phân tán';
  if (code === 45 || code === 48) return 'Có sương mù nhẹ';
  if (code >= 51 && code <= 55) return 'Mưa phùn nhẹ rải rác';
  if (code >= 61 && code <= 65) return 'Mưa rào';
  if (code >= 80 && code <= 82) return 'Mưa rào diện rộng';
  if (code >= 95) return 'Dông sét nguy hiểm';
  return null;
}

/** Số trang tối đa khi tải toàn bộ cột của một khu vực (100 cột/trang theo giới hạn backend). */
const MAX_TOWER_PAGES = 20;
const TOWER_PAGE_SIZE = 100;

/**
 * API đánh giá tiền khả thi (MF01). Endpoint `pre-mission-assessments` trả DTO trực tiếp (không bọc `ApiResponse`).
 */
@Injectable({ providedIn: 'root' })
export class PreMissionApi {
  private readonly http = inject(HttpClient);
  private readonly baseUrl = environment.apiBaseUrl;
  private readonly url = `${environment.apiBaseUrl}/pre-mission-assessments`;

  list(filters: AssessmentFilterOptions = {}): Observable<AssessmentPage> {
    const page = filters.page ?? 1;
    const pageSize = filters.pageSize ?? 20;
    let params = new HttpParams().set('page', page).set('pageSize', pageSize);
    if (filters.status) params = params.set('status', filters.status);
    if (filters.search?.trim()) params = params.set('search', filters.search.trim());

    return this.http
      .get<unknown>(this.url, { params, observe: 'response' })
      .pipe(map((response) => normalizePage(response.body, page, pageSize, response.headers)));
  }

  get(id: string): Observable<PreMissionAssessment> {
    return this.http
      .get<unknown>(`${this.url}/${id}`)
      .pipe(map((response) => normalizeAssessment(unwrapApiData(response))));
  }

  create(request: AssessmentCreateRequest): Observable<PreMissionAssessment> {
    const inspectorCount = request.inspectorCount ?? request.requiredInspectors ?? 1;
    const analystCount = request.analystCount ?? request.requiredAnalysts ?? 1;
    const technicianCount = request.technicianCount ?? request.requiredTechnicians ?? 1;
    const payload = {
      regionId: request.regionId,
      plannedStart: toBoundaryIsoString(request.plannedStart, 'start'),
      plannedEnd: toBoundaryIsoString(request.plannedEnd, 'end'),
      towerIds: request.towerIds,
      boundaryWkt: request.boundaryWkt || null,
      idempotencyKey: request.idempotencyKey || null,
      inspectorCount,
      analystCount,
      technicianCount,
      maxDronesLimit: request.maxDronesLimit ?? Math.max(1, request.droneIds?.length ?? 1),
      ...(request.droneIds?.length ? { droneIds: [...request.droneIds] } : {}),
    };
    return this.http
      .post<unknown>(this.url, payload)
      .pipe(map((response) => normalizeAssessment(unwrapApiData(response))));
  }

  evaluate(id: string): Observable<PreMissionAssessment> {
    return this.http
      .post<unknown>(`${this.url}/${id}/evaluate`, {})
      .pipe(map((response) => normalizeAssessment(unwrapApiData(response))));
  }

  /**
   * Chạy lại đánh giá (`POST /{id}/re-evaluate`) và trả về hồ sơ đầy đủ sau khi đánh giá (cùng DTO với `GET /{id}`).
   * Hỗ trợ truyền phạm vi cập nhật (`regionId`, `plannedStart`, `plannedEnd`, `towerIds`) và định mức nhân sự/UAV.
   */
  reEvaluate(id: string, request?: AssessmentReEvaluateRequest): Observable<PreMissionAssessment> {
    if (!request) {
      return this.http
        .post<unknown>(`${this.url}/${id}/re-evaluate`, {})
        .pipe(map((response) => normalizeAssessment(unwrapApiData(response))));
    }

    const body: Record<string, unknown> = { ...request };
    if (request.plannedStart !== undefined) {
      body['plannedStart'] = toBoundaryIsoString(request.plannedStart, 'start');
    }
    if (request.plannedEnd !== undefined) {
      body['plannedEnd'] = toBoundaryIsoString(request.plannedEnd, 'end');
    }
    if (request.towerIds !== undefined) {
      body['towerIds'] = [...request.towerIds];
    }

    return this.http
      .post<unknown>(`${this.url}/${id}/re-evaluate`, body)
      .pipe(map((response) => normalizeAssessment(unwrapApiData(response))));
  }

  /** Quản lý xác nhận hồ sơ đạt (`POST /{id}/confirm`), sau đó tải lại hồ sơ. */
  confirm(id: string): Observable<PreMissionAssessment> {
    return this.http
      .post<unknown>(`${this.url}/${id}/confirm`, {})
      .pipe(switchMap(() => this.get(id)));
  }

  cancel(id: string, reason = ''): Observable<PreMissionAssessment> {
    return this.http
      .post<unknown>(`${this.url}/${id}/cancel`, { reason: reason || null })
      .pipe(map((response) => normalizeAssessment(unwrapApiData(response))));
  }

  markCompleted(id: string, missionId?: string): Observable<PreMissionAssessment> {
    return this.http
      .post<unknown>(`${this.url}/${id}/mark-completed`, { missionId: missionId || null })
      .pipe(map((response) => normalizeAssessment(unwrapApiData(response))));
  }

  /**
   * Kết quả nhân sự/drone của lần đánh giá gần nhất. CHỈ ĐỌC: không đánh giá lại, không gia hạn `validUntil`.
   * Muốn làm mới, dùng `reEvaluate()`.
   */
  getResourceReadiness(id: string): Observable<ResourceReadiness> {
    return this.http
      .get<unknown>(`${this.url}/${id}/resource-readiness`)
      .pipe(map((response) => normalizeResourceReadiness(unwrapApiData(response), id)));
  }

  /**
   * Tạo nhiệm vụ chính thức từ hồ sơ `READY` (`POST /pre-mission-assessments/{id}/create-mission`).
   * Backend tự đánh dấu hồ sơ `COMPLETED` và giữ chỗ nhân sự, drone.
   * Quy tắc: đúng 1 `droneIds`, không trùng `userId`, ít nhất 1 người `isRequired: true`;
   * `confirmationDeadline` gửi dạng ISO UTC (`Z`), `managerInstructions` tối đa 2.000 ký tự.
   */
  createMission(request: CreateMissionFromAssessmentRequest): Observable<CreatedMission> {
    const payload = {
      ...request,
      confirmationDeadline: request.confirmationDeadline
        ? toIsoString(request.confirmationDeadline)
        : null,
      managerInstructions: request.managerInstructions?.trim() || null,
    };
    return this.http
      .post<unknown>(`${this.url}/${request.assessmentId}/create-mission`, payload)
      .pipe(
        map((response) => {
          const x = objectOf(unwrapApiData(response));
          return {
            id: stringOf(x['id']),
            missionCode: stringOf(x['missionCode']),
            title: stringOf(x['title']),
            status: stringOf(x['status']),
          };
        }),
      );
  }

  // --- Danh mục phục vụ lập hồ sơ ---

  getRegions(): Observable<readonly RegionOption[]> {
    const params = new HttpParams().set('page', 1).set('pageSize', 100);
    return this.http.get<unknown>(`${this.baseUrl}/regions`, { params }).pipe(
      map((response) =>
        itemsOf(unwrapApiData(response)).map((item) => {
          const r = objectOf(item);
          return { id: stringOf(r['id']), name: stringOf(r['regionName'] ?? r['name']) };
        }),
      ),
    );
  }

  /** Tải toàn bộ cột của một khu vực (`GET /towers?regionId=`), gộp các trang. */
  getRegionTowers(regionId: string): Observable<readonly AssessmentTowerOption[]> {
    return this.fetchTowerPage(regionId, 1).pipe(
      switchMap((first) => {
        const totalPages = Math.min(first.totalPages, MAX_TOWER_PAGES);
        if (totalPages <= 1) return of(first.items);
        const rest = Array.from({ length: totalPages - 1 }, (_, index) =>
          this.fetchTowerPage(regionId, index + 2),
        );
        return forkJoin(rest).pipe(
          map((pages) => [...first.items, ...pages.flatMap((p) => p.items)]),
        );
      }),
    );
  }

  private fetchTowerPage(
    regionId: string,
    page: number,
  ): Observable<{ items: readonly AssessmentTowerOption[]; totalPages: number }> {
    const params = new HttpParams()
      .set('page', page)
      .set('pageSize', TOWER_PAGE_SIZE)
      .set('regionId', regionId);
    return this.http.get<unknown>(`${this.baseUrl}/towers`, { params }).pipe(
      map((response) => {
        const data = unwrapApiData(response);
        const pagination = objectOf(objectOf(data)['pagination']);
        return {
          items: itemsOf(data).map(normalizeTowerOption),
          totalPages: Number(pagination['totalPages'] ?? 1),
        };
      }),
    );
  }

  /** Danh sách UAV theo khu vực để chọn khi tạo MF01 (chỉ cho chọn UAV `Ready`). */
  getRegionDrones(regionId?: string): Observable<readonly RegionDroneOption[]> {
    let params = new HttpParams().set('detailed', 'true');
    if (regionId) params = params.set('regionId', regionId);
    return this.http.get<unknown>(`${this.baseUrl}/drones`, { params }).pipe(
      map((response) => {
        const drones = itemsOf(unwrapApiData(response)).map((item) => {
          const d = objectOf(item);
          const technicalHealth = stringOf(d['technicalHealth'], 'Unknown');
          const operationalStatus = stringOf(d['operationalStatus'], 'Unknown');
          const controller = asRecord(d['activeFlightController']);
          const inspection = asRecord(d['lastTechnicalInspection']);
          const inspectionValidUntil = optionalStringOf(inspection?.['validUntil']);
          let reasonCode = optionalStringOf(d['reasonCode'])?.trim().toUpperCase() ?? null;
          if (d['hasActiveFlightController'] === false || controller?.['isActive'] === false) {
            reasonCode = 'FLIGHT_CONTROLLER_NOT_PAIRED';
          } else if (
            !reasonCode &&
            d['hasActiveFlightController'] !== true &&
            !(controller?.['isActive'] === true && stringOf(controller['flightControllerUid']))
          ) {
            reasonCode = 'FLIGHT_CONTROLLER_NOT_PAIRED';
          }
          // Bỏ check hết hạn 7 ngày (ValidUntil); chỉ cần biên bản kiểm định gần nhất đạt chuẩn (Passed).
          if (!reasonCode && stringOf(inspection?.['status']).toUpperCase() !== 'PASSED') {
            reasonCode = 'NO_VALID_TECHNICAL_INSPECTION';
          }
          if (
            !reasonCode &&
            (operationalStatus.toUpperCase() !== 'AVAILABLE' || d['isAvailable'] === false)
          ) {
            reasonCode = 'DRONE_NOT_AVAILABLE';
          }
          const readiness = reasonCode ? 'MaintenanceRequired' : 'Ready';
          return {
            id: stringOf(d['id']),
            regionId: stringOf(d['assignedRegionId'] ?? d['regionId']),
            code: stringOf(d['code']),
            name: stringOf(d['name']),
            model: stringOf(d['model']),
            readiness,
            operationalStatus,
            technicalHealth,
            reasonCode,
            inspectionValidUntil,
          } satisfies RegionDroneOption;
        });
        if (!regionId) return drones;
        return drones.filter((drone) => drone.regionId === regionId);
      }),
    );
  }
}

const objectOf = (value: unknown): Record<string, unknown> => asRecord(value) ?? {};

const arrayOf = readArray;

const itemsOf = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : readArray(asRecord(value)?.['items']);

const stringOf = (value: unknown, fallback = '') => (value == null ? fallback : String(value));

const optionalStringOf = (value: unknown): string | null =>
  value == null || value === '' ? null : String(value);

const optionalNumberOf = (value: unknown): number | null => readOptionalNumber({ value }, 'value');

const ISO_DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const VIETNAM_START_UTC_SUFFIX = 'T00:00:00.000Z';
const VIETNAM_END_UTC_SUFFIX = 'T16:59:59.000Z';

function toIsoString(value: string): string {
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? value : d.toISOString();
}

function toBoundaryIsoString(value: string, boundary: 'start' | 'end'): string {
  const trimmed = value.trim();
  if (ISO_DATE_ONLY_PATTERN.test(trimmed)) {
    const suffix = boundary === 'end' ? VIETNAM_END_UTC_SUFFIX : VIETNAM_START_UTC_SUFFIX;
    return `${trimmed}${suffix}`;
  }
  return toIsoString(trimmed);
}

const WEATHER_NUMERIC_KEYS = [
  'windSpeedMs', 'windSpeed', 'windGustMs', 'windGust', 'peakGustMetersPerSecond', 'temperatureC', 'temperature',
  'humidityPercent', 'humidity', 'precipitationMm', 'weatherCode', 'windDirectionDeg', 'windDirection',
  'peakWindMetersPerSecond', 'limitMetersPerSecond',
] as const;

const WEATHER_OTHER_KEYS = [
  'isSafe', 'isSafeToFly', 'isMeteoSafe', 'status', 'reason', 'forecastTimeUtc', 'windowStartUtc',
] as const;

/**
 * Đọc dự báo thời tiết BE trả về (kể cả `findings.weather` v2.1). Thiếu số liệu -> `null`, không ép về 0.
 * Fail-Closed: không đủ dữ liệu để kết luận thì `isSafe = null`.
 */
export function normalizeWeather(
  raw: unknown,
  findingsObj: Record<string, unknown> = {},
  fallbackEvaluatedAt: string | null = null,
  towers: readonly AssessmentTower[] = [],
): PreMissionWeatherForecast | null {
  const x = objectOf(raw);
  const fromFindings = objectOf(findingsObj['weather'] ?? findingsObj['weatherForecast']);
  const source = Object.keys(x).length > 0 ? x : fromFindings;
  const hasRealField =
    WEATHER_NUMERIC_KEYS.some((key) => source[key] != null) || WEATHER_OTHER_KEYS.some((key) => source[key] != null);
  if (!hasRealField) return null;

  const windSpeedMs = optionalNumberOf(source['peakWindMetersPerSecond'] ?? source['windSpeedMs'] ?? source['windSpeed']);
  const maxWindSpeedMs = optionalNumberOf(
    source['limitMetersPerSecond'] ?? source['maxWindSpeedMs'] ?? source['windSpeedThresholdMs'],
  );
  const reason = optionalStringOf(source['reason']);
  const rawStatus = stringOf(source['status']).toUpperCase();
  const explicitSafe = [source['isSafe'], source['isSafeToFly'], source['isMeteoSafe']].find(
    (value) => typeof value === 'boolean',
  );

  let isSafe: boolean | null = null;
  let status = 'UNAVAILABLE';
  if (typeof explicitSafe === 'boolean') {
    isSafe = explicitSafe;
    status = explicitSafe ? 'PASS' : 'FAIL';
  } else if (rawStatus === 'PASS' || rawStatus === 'FAIL') {
    isSafe = rawStatus === 'PASS';
    status = rawStatus;
  } else if (reason) {
    // BE báo lỗi lấy dự báo: không được coi là an toàn.
    isSafe = false;
    status = 'FAIL';
  } else if (windSpeedMs !== null && maxWindSpeedMs !== null) {
    isSafe = windSpeedMs <= maxWindSpeedMs;
    status = isSafe ? 'PASS' : 'FAIL';
  }

  const weatherCode = optionalNumberOf(source['weatherCode']);
  const warning = stringOf(source['warningLevel']).toLowerCase();
  let warningLevel: 'low' | 'medium' | 'high' | null = null;
  if (warning === 'low' || warning === 'medium' || warning === 'high') {
    warningLevel = warning;
  } else if (isSafe === false) {
    warningLevel = 'high';
  } else if (isSafe === true) {
    warningLevel = 'low';
  }

  const towerId = optionalStringOf(source['towerId']);
  const towerCodeFromList = towerId ? towers.find((tower) => tower.towerId === towerId)?.towerCode : null;
  return {
    status,
    isSafe,
    reason,
    source: optionalStringOf(source['source']),
    forecastForStart: optionalStringOf(source['forecastForStart'] ?? source['windowStartUtc']),
    forecastForEnd: optionalStringOf(source['forecastForEnd'] ?? source['windowEndUtc']),
    // Không lấy forecastTimeUtc làm giờ đánh giá: đó là thời điểm tương lai của đỉnh gió.
    evaluatedAt: optionalStringOf(source['evaluatedAt']) ?? fallbackEvaluatedAt ?? null,
    forecastTimeUtc: optionalStringOf(source['forecastTimeUtc']),
    towerId,
    windSpeedMs,
    windGustMs: optionalNumberOf(
      source['windGustMs'] ?? source['windGust'] ?? source['peakGustMetersPerSecond'],
    ),
    maxWindSpeedMs,
    windDirectionDeg: optionalNumberOf(source['windDirectionDeg'] ?? source['windDirection']),
    temperatureC: optionalNumberOf(source['temperatureC'] ?? source['temperature']),
    humidityPercent: optionalNumberOf(source['humidityPercent'] ?? source['humidity']),
    precipitationMm: optionalNumberOf(source['precipitationMm']),
    weatherCode,
    weatherDescription: optionalStringOf(source['weatherDescription']) ?? getWeatherDescription(weatherCode),
    warningLevel,
    referenceTowerCode: optionalStringOf(source['referenceTowerCode']) ?? towerCodeFromList ?? null,
    latitude: optionalNumberOf(source['latitude']),
    longitude: optionalNumberOf(source['longitude']),
  };
}

const formatMetric = (label: string, value: number | null, unit: string): string | null =>
  value === null ? null : `${label} ${value}${unit}`;

/** Ghép các chỉ số thật BE trả về; chỉ số thiếu thì bỏ qua. */
function describeWeatherMetrics(weather: PreMissionWeatherForecast): string {
  let windText: string | null = null;
  if (weather.windSpeedMs !== null && weather.maxWindSpeedMs !== null) {
    windText = `Gió đỉnh ${weather.windSpeedMs} m/s (ngưỡng ≤ ${weather.maxWindSpeedMs} m/s)`;
  } else if (weather.windSpeedMs !== null) {
    windText = `Gió đỉnh ${weather.windSpeedMs} m/s`;
  } else if (weather.maxWindSpeedMs !== null) {
    windText = `Ngưỡng gió ≤ ${weather.maxWindSpeedMs} m/s`;
  }
  const peakTime = weather.forecastTimeUtc
    ? `đỉnh lúc ${formatVietnamDateTime(weather.forecastTimeUtc, weather.forecastTimeUtc)}`
    : null;
  const parts = [
    windText,
    peakTime,
    weather.source ? `nguồn ${weather.source}` : null,
    formatMetric('Gió giật', weather.windGustMs, ' m/s'),
    formatMetric('Nhiệt độ', weather.temperatureC, '°C'),
    formatMetric('Độ ẩm', weather.humidityPercent, '%'),
    formatMetric('Lượng mưa', weather.precipitationMm, ' mm'),
    weather.weatherDescription,
  ];
  return parts.filter((part): part is string => !!part).join(', ');
}

/** Bảng kiểm tra tab Mặt bằng & Khí tượng, dựng hoàn toàn từ dữ liệu BE (Fail-Closed khi thiếu thời tiết). */
export function buildSiteChecks(assessment: PreMissionAssessment): readonly SiteCheckItem[] {
  const normalizedStatus = (assessment.status || '').trim().toUpperCase().replace(/[\s_-]/g, '');
  const isFrozenCompleted =
    normalizedStatus === 'COMPLETED' ||
    normalizedStatus === 'MISSIONCREATED' ||
    Boolean(assessment.completedMissionId);

  const siteIsPass = isFrozenCompleted || assessment.site.status.toUpperCase() === 'PASS';
  const geometryCheck: SiteCheckItem = {
    code: 'SITE_GEOMETRY',
    name: 'Mặt bằng & Hành lang tuyến cột',
    status: siteIsPass ? 'PASS' : 'FAIL',
    details: assessment.site.reason || '—',
    severity: siteIsPass ? 'low' : 'high',
  };

  const weather = assessment.weather ?? null;
  const meteoName = 'Dự báo thời tiết khung giờ bay';
  // Hồ sơ đã phê duyệt & tạo nhiệm vụ: đóng băng kết quả thời tiết Đạt tại thời điểm phê duyệt, không báo Fail-Closed.
  if (isFrozenCompleted) {
    const metrics = weather ? describeWeatherMetrics(weather) : '';
    return [
      geometryCheck,
      {
        code: 'METEO_FORECAST',
        name: meteoName,
        status: 'PASS',
        severity: 'low',
        details:
          metrics ||
          'Dữ liệu khí tượng và điều kiện an toàn bay đã được phê duyệt và bảo lưu theo thời điểm tạo nhiệm vụ.',
      },
    ];
  }

  if (weather === null || weather.isSafe === null) {
    return [
      geometryCheck,
      {
        code: 'METEO_FORECAST',
        name: meteoName,
        status: 'FAIL',
        severity: 'high',
        details:
          'Máy chủ chưa trả dữ liệu dự báo thời tiết cho khung giờ bay — không thể xác nhận an toàn bay (Fail-Closed).',
      },
    ];
  }

  const metrics = describeWeatherMetrics(weather);
  if (weather.isSafe === false) {
    const failDetails = [weather.reason, metrics].filter((part) => !!part).join('. ');
    return [
      geometryCheck,
      { code: 'METEO_FORECAST', name: meteoName, status: 'FAIL', severity: 'high', details: failDetails || '—' },
    ];
  }

  return [
    geometryCheck,
    {
      code: 'METEO_FORECAST',
      name: meteoName,
      status: 'PASS',
      severity: weather.warningLevel ?? 'low',
      details: metrics || '—',
    },
  ];
}

/** Chuẩn hóa vai trò ứng viên từ backend (`Inspector`, `Analyst`, `Technician`, `MaintenanceTechnician`...). */
export function normalizeOperationalRole(role: string): string {
  const r = role.toUpperCase();
  if (r.includes('INSPECT') || r.includes('PILOT')) return 'INSPECTOR';
  if (r.includes('ANALYST')) return 'ANALYST';
  if (r.includes('TECH') || r.includes('MAINTENANCE')) return 'TECHNICIAN';
  return r;
}

const normalizePersonnel = (value: unknown): PersonnelCandidate => {
  const c = objectOf(value);
  const rawRole = stringOf(c['role']);
  return {
    id: stringOf(c['userId']),
    candidateId: stringOf(c['id']),
    name: stringOf(c['fullName']) || stringOf(c['userId']),
    role: normalizeOperationalRole(rawRole),
    rawRole,
    isEligible: c['isEligible'] === true,
    eligibilityStatus: stringOf(c['eligibilityStatus'], 'Unknown'),
    availabilityStatus: stringOf(c['availabilityStatus'], 'Unknown'),
    reasonCode: optionalStringOf(c['reasonCode']),
    regionName: optionalStringOf(c['regionName'] ?? c['assignedRegionName'] ?? c['scopeName']),
    findings: stringOf(c['findings']),
  };
};

const normalizeSuitability = (value: unknown): string | null => {
  const s = stringOf(value)
    .replace(/[\s_-]/g, '')
    .toUpperCase();
  if (!s) return null;
  if (s === 'SUITABLEWITHSPLIT') return 'SUITABLE_WITH_SPLIT';
  return s;
};

const TECHNICAL_REASON: Readonly<Record<string, UavTechnicalEligibility>> = {
  FLIGHT_CONTROLLER_NOT_PAIRED: 'UNKNOWN',
  NO_VALID_TECHNICAL_INSPECTION: 'REQUIRES_INSPECTION',
  TECHNICAL_HEALTH_CRITICAL: 'CRITICAL',
  TECHNICAL_HEALTH_DEGRADED: 'DEGRADED',
};

/**
 * Kết quả kỹ thuật của một ứng viên UAV. Backend lưu `TechnicalEligibilityStatus` nhưng DTO chỉ trả `reasonCode`
 * (lý do đầu tiên theo thứ tự ưu tiên), nên khi UAV không khả dụng hoặc trùng lịch thì kết quả kỹ thuật bị che.
 */
function technicalEligibilityOf(
  d: Record<string, unknown>,
  reasonCode: string | null,
): UavTechnicalEligibility {
  const code = reasonCode ?? '';
  if (TECHNICAL_REASON[code]) return TECHNICAL_REASON[code];
  const explicit = stringOf(d['technicalEligibilityStatus'])
    .replace(/[\s_-]/g, '')
    .toUpperCase();
  if (explicit === 'ELIGIBLE') return 'ELIGIBLE';
  if (explicit === 'REQUIRESINSPECTION') return 'REQUIRES_INSPECTION';
  if (typeof d['isTechnicallyReady'] === 'boolean' && d['isTechnicallyReady']) return 'ELIGIBLE';

  if (explicit === 'INELIGIBLE') return 'CRITICAL';
  // Kết quả tổng hợp của backend đã bao gồm kiểm tra lịch và kỹ thuật.
  if (
    d['isEligible'] === true ||
    (code === 'SCOPE_EXCEEDS_CAPABILITY' && d['technicalInspectionId'])
  )
    return 'ELIGIBLE';
  if (stringOf(d['technicalHealth']).toUpperCase() === 'CRITICAL') return 'CRITICAL';
  if (!d['technicalInspectionId']) return 'REQUIRES_INSPECTION';
  return 'UNKNOWN';
}

const realBatteryLevelOf = (
  d: Record<string, unknown>,
  inspection: Record<string, unknown> | null,
): number | null => {
  const metrics = arrayOf(inspection?.['metrics']);
  for (const item of metrics) {
    const m = objectOf(item);
    const metricKey = stringOf(m['metricType'] ?? m['type'] ?? m['key'])
      .trim()
      .toUpperCase();
    if (metricKey === 'BATTERY_PERCENT') {
      const val = optionalNumberOf(m['value'] ?? m['measuredValue']);
      if (val !== null && val >= 0 && val <= 100) return val;
    }
  }
  const raw = optionalNumberOf(d['batteryLevel'] ?? d['batteryPercent']);
  // Tránh hiển thị 100% giả khi BE không có dữ liệu pin thật hoặc mặc định 100.
  if (raw !== null && raw > 0 && raw < 100) return raw;
  return null;
};

const normalizeDrone = (value: unknown): UavCandidate => {
  const d = objectOf(value);
  const droneId = stringOf(d['droneId']);
  const rawHealth = stringOf(d['technicalHealth'], 'Unknown');
  const rawInspectionId = optionalStringOf(d['technicalInspectionId']);
  const backendReasonCode = optionalStringOf(d['reasonCode'])?.trim().toUpperCase() ?? null;
  let rawReasonCode = backendReasonCode;
  const controller = asRecord(d['activeFlightController']);
  const inspection = asRecord(d['lastTechnicalInspection'] ?? d['latestInspection']);
  // Bỏ check hết hạn 7 ngày (ValidUntil); chỉ yêu cầu trạng thái Passed của biên bản gần nhất.
  if (inspection && stringOf(inspection['status']).toUpperCase() !== 'PASSED') {
    rawReasonCode = 'NO_VALID_TECHNICAL_INSPECTION';
  }
  if (d['hasActiveFlightController'] === false || controller?.['isActive'] === false) {
    rawReasonCode = 'FLIGHT_CONTROLLER_NOT_PAIRED';
  }
  const rawEligible = d['isEligible'] === true;

  const operationalStatus = stringOf(d['operationalStatus'], 'Unknown');
  const status = operationalStatus.toUpperCase();
  const isAvailable =
    d['isAvailable'] !== false &&
    backendReasonCode !== 'DRONE_NOT_AVAILABLE' &&
    backendReasonCode !== 'SCHEDULE_CONFLICT' &&
    (status === 'AVAILABLE' || (status === 'UNKNOWN' && d['isAvailable'] === true));
  const techElig = technicalEligibilityOf(d, rawReasonCode);
  const isCritical =
    rawHealth.toUpperCase() === 'CRITICAL' ||
    techElig === 'CRITICAL' ||
    rawReasonCode === 'TECHNICAL_HEALTH_CRITICAL';
  const isEligible =
    rawEligible && !rawReasonCode && !isCritical && isAvailable && techElig === 'ELIGIBLE';

  return {
    isAvailable,
    technicalEligibility: isCritical ? 'CRITICAL' : techElig,
    readiness: isEligible ? 'Ready' : 'MaintenanceRequired',
    id: droneId,
    regionId: optionalStringOf(d['assignedRegionId'] ?? d['regionId']),
    candidateId: stringOf(d['id']),
    code: stringOf(d['uavCode']),
    model: stringOf(d['model']),
    isEligible,
    operationalStatus,
    technicalHealth: rawHealth,
    technicalInspectionId: rawInspectionId,
    reasonCode: isCritical && !rawReasonCode ? 'TECHNICAL_HEALTH_CRITICAL' : rawReasonCode,
    batteryLevel: realBatteryLevelOf(d, inspection),
    suitability: normalizeSuitability(d['suitability']),
    estimatedFlightsNeeded: optionalNumberOf(d['estimatedFlightsNeeded']),
    coverageDistanceKm: optionalNumberOf(d['coverageDistanceKm']),
    suitabilityReason: optionalStringOf(d['suitabilityReason']),
  };
};

const normalizeTower = (value: unknown): AssessmentTower => {
  const t = objectOf(value);
  return {
    id: stringOf(t['id']),
    towerId: stringOf(t['towerId']),
    sequence: Number(t['sequence'] ?? 0),
    towerCode: optionalStringOf(t['towerCode']),
    poleType: optionalStringOf(t['poleType']),
  };
};

const normalizeTowerOption = (value: unknown): AssessmentTowerOption => {
  const t = objectOf(value);
  return {
    id: stringOf(t['id']),
    regionId: stringOf(t['regionId']),
    regionName: optionalStringOf(t['regionName']),
    towerCode: stringOf(t['towerCode']),
    poleType: optionalStringOf(t['poleType']),
    address: optionalStringOf(t['address']),
    latitude: Number(t['latitude'] ?? 0),
    longitude: Number(t['longitude'] ?? 0),
  };
};

const checkOf = (value: unknown): ReadinessCheck => {
  const x = objectOf(value);
  return {
    status: stringOf(x['status'], 'FAIL').toUpperCase(),
    reason: optionalStringOf(x['reason']),
    evaluatedAt: optionalStringOf(x['evaluatedAt']),
  };
};

/** Chuẩn hóa trạng thái hồ sơ theo State Machine doc (Evaluating, Ready, NotReady, Completed, Cancelled, Expired). */
export function normalizeAssessmentStatus(value: unknown): string {
  const s = stringOf(value)
    .replace(/[\s_-]/g, '')
    .toUpperCase();
  switch (s) {
    case 'READY':
      return 'Ready';
    case 'NOTREADY':
    case 'INCOMPLETE':
    case 'NOT_READY':
      return 'NotReady';
    case 'EVALUATING':
    case 'DRAFT':
      return 'Evaluating';
    case 'COMPLETED':
    case 'CONSUMED':
      return 'Completed';
    case 'CANCELLED':
    case 'CANCELED':
      return 'Cancelled';
    case 'EXPIRED':
      return 'Expired';
    default:
      return stringOf(value) || 'Evaluating';
  }
}

export const normalizeAssessment = (value: unknown): PreMissionAssessment => {
  const x = objectOf(value);
  const regionId = stringOf(x['regionId']);
  // Danh sách chính thức có thể rỗng sau khi backend loại drone ở lần đánh giá lại.
  const droneCandidates = x['droneCandidates'] ?? x['uavCandidates'];
  const uavCandidates = arrayOf(droneCandidates)
    .map((drone) => normalizeDrone(drone))
    .filter((drone) => {
      // DTO cũ chưa trả vùng của từng drone. Backend đã giới hạn danh sách theo vùng hồ sơ.
      return drone.id && (!drone.regionId || drone.regionId === regionId);
    });
  const eligibleDrones = uavCandidates.filter((d) => d.isEligible);
  let uavCheck = checkOf(x['uav']);
  let techCheck = checkOf(x['technical']);
  let status = normalizeAssessmentStatus(x['status']);

  if (Array.isArray(droneCandidates) && eligibleDrones.length === 0) {
    uavCheck = {
      status: 'FAIL',
      reason: 'Chưa có UAV nào đạt hạn kiểm định hoặc khả dụng trong khung giờ này.',
      evaluatedAt: uavCheck.evaluatedAt,
    };
    techCheck = {
      status: 'FAIL',
      reason: 'Không có thiết bị bay đạt yêu cầu kỹ thuật và an toàn bay.',
      evaluatedAt: techCheck.evaluatedAt,
    };
    if (status === 'READY' || status === 'Ready') {
      status = 'NotReady';
    }
  }

  let overallTech = stringOf(x['overallTechnicalHealth'], 'Unknown');
  if (eligibleDrones.length > 0) {
    const healths = eligibleDrones.map((d) => (d.technicalHealth || '').toUpperCase());
    if (healths.includes('HEALTHY')) overallTech = 'Healthy';
    else if (healths.includes('WARNING')) overallTech = 'Warning';
  } else if (uavCandidates.some((d) => (d.technicalHealth || '').toUpperCase() === 'CRITICAL')) {
    overallTech = 'Critical';
  }

  const findingsRaw = stringOf(x['findings']);
  let findingsObj: Record<string, unknown> = {};
  if (findingsRaw.startsWith('{')) {
    try {
      findingsObj = objectOf(JSON.parse(findingsRaw));
    } catch {
      findingsObj = {};
    }
  }
  const inspectorCount =
    optionalNumberOf(
      x['inspectorCount'] ?? findingsObj['inspectorCount'] ?? findingsObj['requiredInspectors'],
    ) ?? undefined;
  const analystCount =
    optionalNumberOf(
      x['analystCount'] ?? findingsObj['analystCount'] ?? findingsObj['requiredAnalysts'],
    ) ?? undefined;
  const technicianCount =
    optionalNumberOf(
      x['technicianCount'] ?? findingsObj['technicianCount'] ?? findingsObj['requiredTechnicians'],
    ) ?? undefined;

  const siteCheck = checkOf(x['site']);
  const towers = arrayOf(x['towers']).map(normalizeTower).sort((a, b) => a.sequence - b.sequence);

  return {
    id: stringOf(x['id']),
    assessmentCode: stringOf(x['assessmentCode']),
    managerId: stringOf(x['managerId']),
    regionId,
    regionName: stringOf(x['regionName']),
    plannedStart: stringOf(x['plannedStart']),
    plannedEnd: stringOf(x['plannedEnd']),
    status,
    overallTechnicalHealth: overallTech,
    siteFeasibilityStatus: stringOf(x['siteFeasibilityStatus'], 'Pending'),
    validUntil: optionalStringOf(x['validUntil']),
    version: Number(x['version'] ?? 0),
    findings: findingsRaw,
    inspectorCount,
    analystCount,
    technicianCount,
    maxDronesLimit:
      optionalNumberOf(x['maxDronesLimit'] ?? findingsObj['maxDronesLimit']) ?? undefined,
    selectedDroneIds: arrayOf(x['droneIds'] ?? findingsObj['droneIds']).filter(
      (id): id is string => typeof id === 'string' && isValidGuid(id),
    ),
    evaluationPolicyVersion: optionalStringOf(x['evaluationPolicyVersion']),
    completedMissionId: optionalStringOf(x['completedMissionId'] ?? x['consumedByMissionId']),
    completedMissionCode: optionalStringOf(x['completedMissionCode'] ?? x['consumedByMissionCode']),
    completedMissionTitle: optionalStringOf(
      x['completedMissionTitle'] ?? x['consumedByMissionTitle'],
    ),
    createdByName: optionalStringOf(
      x['createdByName'] ?? x['createdByFullName'] ?? x['managerName'],
    ),
    createdByRole: optionalStringOf(x['createdByRole'] ?? x['managerRole']),
    towers: arrayOf(x['towers'])
      .map(normalizeTower)
      .sort((a, b) => a.sequence - b.sequence),
    personnelCandidates: arrayOf(x['personnelCandidates']).map(normalizePersonnel),
    uavCandidates,
    site: siteCheck,
    personnel: checkOf(x['personnel']),
    uav: uavCheck,
    technical: techCheck,
    weather: normalizeWeather(
      x['weather'] ?? x['weatherForecast'] ?? x['meteo'],
      findingsObj,
      siteCheck.evaluatedAt ?? null,
      towers,
    ),
    createdAt: stringOf(x['createdAt']),
    updatedAt: optionalStringOf(x['updatedAt']),
  };
};

const normalizeResourceReadiness = (value: unknown, assessmentId: string): ResourceReadiness => {
  const x = objectOf(value);
  const regionId = optionalStringOf(x['regionId']);
  const droneCandidates = x['droneCandidates'] ?? x['uavCandidates'];
  const uavCandidates = arrayOf(droneCandidates)
    .map((drone) => normalizeDrone(drone))
    .filter((drone) => drone.id && (!regionId || !drone.regionId || drone.regionId === regionId));
  const hasEligibleUav =
    !Array.isArray(droneCandidates) || uavCandidates.some((drone) => drone.isEligible);
  return {
    assessmentId: stringOf(x['assessmentId'] ?? x['id'], assessmentId),
    status: normalizeAssessmentStatus(x['status']),
    siteFeasibilityStatus: stringOf(x['siteFeasibilityStatus']),
    overallTechnicalHealth: stringOf(x['overallTechnicalHealth']),
    isReady:
      hasEligibleUav &&
      (x['isReady'] === true || normalizeAssessmentStatus(x['status']).toUpperCase() === 'READY'),
    personnelCandidates: arrayOf(x['personnelCandidates']).map(normalizePersonnel),
    uavCandidates,
    evaluatedAt: stringOf(x['evaluatedAt'] ?? x['updatedAt']),
  };
};

const healthOf = (value: unknown): SubsystemHealth['status'] => {
  const h = stringOf(value).toUpperCase();
  return h === 'HEALTHY' || h === 'WARNING' || h === 'CRITICAL' ? h : 'UNKNOWN';
};

/** Chuẩn hóa `DroneTechnicalInspectionDto` (hoặc `DroneTechnicalInspectionSummaryDto`). */
export const normalizeInspectionResult = (
  value: unknown,
  droneId: string,
): DroneTechnicalInspectionResult => {
  const x = objectOf(value);
  const metrics: TechnicalMetric[] = arrayOf(x['metrics']).map((item) => {
    const m = objectOf(item);
    const raw = m['numericValue'] ?? m['boolValue'] ?? m['valueText'];
    let formattedVal: string | number = '-';
    if (typeof raw === 'number') {
      formattedVal = raw;
    } else if (typeof raw === 'boolean') {
      formattedVal = raw ? 'Đạt chuẩn' : 'Không đạt';
    } else if (raw != null) {
      formattedVal = String(raw);
    }
    return {
      subsystem: stringOf(m['subsystem']),
      metric: stringOf(m['metricCode']),
      value: formattedVal,
      unit: optionalStringOf(m['unit']),
      required: m['isRequired'] === true,
      severity: optionalStringOf(m['severity']),
      passed: typeof m['passed'] === 'boolean' ? m['passed'] : null,
    };
  });

  const subsystemNames = Array.from(new Set(metrics.map((m) => m.subsystem).filter(Boolean)));
  const subsystems: SubsystemHealth[] = subsystemNames.map((name) => {
    const items = metrics.filter((m) => m.subsystem === name);
    const failed = items.filter((m) => m.passed === false);
    const criticalFail = failed.some((m) => (m.severity || '').toUpperCase() === 'CRITICAL');
    const status: SubsystemHealth['status'] = criticalFail
      ? 'CRITICAL'
      : failed.length
        ? 'WARNING'
        : 'HEALTHY';
    return {
      id: name,
      name,
      status,
      description: failed.length
        ? `${failed.length}/${items.length} chỉ số không đạt`
        : `${items.length} chỉ số đạt`,
    };
  });

  const status = stringOf(x['status']);
  return {
    id: stringOf(x['id']),
    droneId: stringOf(x['droneId'], droneId),
    status,
    overallHealth: healthOf(x['health']),
    eligibility: status.toUpperCase() === 'PASSED' ? 'ELIGIBLE' : 'NOT_ELIGIBLE',
    technicianName: optionalStringOf(x['technicianName']),
    policyVersion: optionalStringOf(x['policyVersion']),
    notes: optionalStringOf(x['notes']),
    inspectionSource: optionalStringOf(x['sourceType']),
    sourceVersion: optionalStringOf(x['sourceVersion']),
    inspectedAt: stringOf(x['completedAt'] ?? x['startedAt']),
    validUntil: optionalStringOf(x['validUntil']),
    subsystems,
    metrics,
  };
};

const positiveNumberOf = (value: unknown): number | null => {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
};

const parseHeaderPagination = (headers?: HttpHeaders): Record<string, unknown> => {
  if (!headers) return {};
  const result: Record<string, unknown> = {};
  const xPagination = headers.get('X-Pagination') ?? headers.get('x-pagination');
  if (xPagination) {
    try {
      Object.assign(result, objectOf(JSON.parse(xPagination)));
    } catch {
      // Ignore malformed header JSON
    }
  }
  const xTotal =
    headers.get('X-Total-Count') ??
    headers.get('x-total-count') ??
    headers.get('X-Total-Items') ??
    headers.get('x-total-items');
  if (xTotal !== null) result['totalCount'] = xTotal;

  const xTotalPages = headers.get('X-Total-Pages') ?? headers.get('x-total-pages');
  if (xTotalPages !== null) result['totalPages'] = xTotalPages;
  return result;
};

const normalizePage = (
  rawResponse: unknown,
  page: number,
  pageSize: number,
  headers?: HttpHeaders,
): AssessmentPage => {
  const outer = objectOf(rawResponse);
  const unwrapped = unwrapApiData<unknown>(rawResponse);
  const x = objectOf(unwrapped);
  const headerPag = parseHeaderPagination(headers);
  const pagination = objectOf(
    x['pagination'] ??
      x['Pagination'] ??
      outer['pagination'] ??
      outer['Pagination'] ??
      x['meta'] ??
      outer['meta'],
  );
  const items = itemsOf(unwrapped)
    .map(normalizeAssessment)
    .sort((a, b) => {
      const timeA = Date.parse(a.createdAt || '') || 0;
      const timeB = Date.parse(b.createdAt || '') || 0;
      return timeB - timeA;
    });

  const resolvedPageSize =
    positiveNumberOf(
      pagination['pageSize'] ??
        pagination['PageSize'] ??
        headerPag['pageSize'] ??
        headerPag['PageSize'] ??
        x['pageSize'] ??
        x['PageSize'] ??
        outer['pageSize'] ??
        outer['PageSize'],
    ) || pageSize;
  const resolvedPage =
    positiveNumberOf(
      pagination['page'] ??
        pagination['Page'] ??
        pagination['pageIndex'] ??
        pagination['currentPage'] ??
        headerPag['page'] ??
        headerPag['currentPage'] ??
        x['page'] ??
        x['Page'] ??
        outer['page'] ??
        outer['Page'],
    ) || page;

  const explicitTotalCount = positiveNumberOf(
    pagination['totalItems'] ??
      pagination['TotalItems'] ??
      pagination['totalCount'] ??
      pagination['TotalCount'] ??
      pagination['totalRecords'] ??
      pagination['TotalRecords'] ??
      pagination['total'] ??
      pagination['Total'] ??
      headerPag['totalCount'] ??
      headerPag['TotalCount'] ??
      headerPag['totalItems'] ??
      headerPag['TotalItems'] ??
      x['totalCount'] ??
      x['TotalCount'] ??
      x['totalItems'] ??
      x['TotalItems'] ??
      x['totalRecords'] ??
      x['TotalRecords'] ??
      x['total'] ??
      x['count'] ??
      outer['totalCount'] ??
      outer['TotalCount'] ??
      outer['totalItems'] ??
      outer['TotalItems'] ??
      outer['totalRecords'] ??
      outer['total'],
  );

  const explicitTotalPages = positiveNumberOf(
    pagination['totalPages'] ??
      pagination['TotalPages'] ??
      headerPag['totalPages'] ??
      headerPag['TotalPages'] ??
      x['totalPages'] ??
      x['TotalPages'] ??
      outer['totalPages'] ??
      outer['TotalPages'],
  );

  // Backend trả mảng JSON thuần không kèm totalCount/totalPages:
  // nếu trang đầy (`items.length >= resolvedPageSize`), chưa biết tổng chính xác nhưng có thể còn trang kế.
  const totalKnown =
    explicitTotalCount !== null || explicitTotalPages !== null || items.length < resolvedPageSize;

  const totalCount = explicitTotalCount ?? (resolvedPage - 1) * resolvedPageSize + items.length;

  const computedTotalPages = totalKnown
    ? Math.max(1, Math.ceil(totalCount / Math.max(1, resolvedPageSize)))
    : resolvedPage + 1;

  return {
    items,
    page: resolvedPage,
    pageSize: resolvedPageSize,
    totalCount,
    totalPages: Math.max(1, explicitTotalPages ?? computedTotalPages),
    totalKnown,
  };
};
