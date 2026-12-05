import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { inject, Injectable, signal } from '@angular/core';
import { forkJoin, map, Observable, of, switchMap, tap } from 'rxjs';
import { environment } from '../../../../environments/environment';
import { unwrapApiData } from '../../../models/api.models';
import { TowerSummary } from '../../../models/assets.models';
import { MissionTarget } from '../../../models/missions.models';
import { parseGpsCoordinates } from '../../../shared/utils';
import { humanReviewNote } from '../../../shared/utils/human-review-note';
import { AnomalyHistoryService } from './anomaly-history.service';

export type AnomalyValidationStatus = 'Pending' | 'InReview' | 'Confirmed' | 'Rejected' | 'Resolved' | 'Unknown' | '';

/** Where the AI run that produced the anomaly executed (ERD v2.2 `ai_analysis_runs.execution_location`). */
export type AnomalyExecutionLocation = 'Edge' | 'Cloud' | 'Manual';

export interface AnomalyBoundingBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly isNormalized?: boolean; // true if 0..1 or 0..100%
}

/** One item of `GET /anomalies/pending` (AIInspectionService, api_spec 7.5). */
export interface AnomalyItem {
  readonly id: string;
  readonly mediaUrl: string;
  readonly towerId: string | null;
  readonly towerCode: string | null;
  readonly missionId?: string | null;
  /** `missionCode` from the backend: currently the mission GUID of the media, or empty. */
  readonly missionCode: string | null;
  readonly missionName: string | null;
  readonly latitude?: number | null;
  readonly longitude?: number | null;
  readonly categoryName: string;
  readonly categoryCode: string | null;
  readonly boundingBox?: AnomalyBoundingBox;
  readonly validationStatus: AnomalyValidationStatus;
  readonly analystNotes: string;
  /** Derived source: model name of the run, its execution location, or "Manual". */
  readonly aiSource: string;
  readonly analysisRunId: string | null;
  /** Known only when the backend exposes it (directly, via `aiSource` or via `GET /ai-analysis/{runId}`). */
  readonly executionLocation: AnomalyExecutionLocation | null;
  /** Set on an edge result that a cloud result replaced; points to the replacement. */
  readonly supersededById: string | null;
  readonly createdAt: string;
  readonly severity: number | null;
  readonly isEmergency: boolean;
  /** Optional metadata for Active Learning (whole-image & video-frame labeling). */
  readonly mediaId?: string | null;
  readonly frameIndex?: number | null;
  readonly timestampSeconds?: number | null;
  readonly timestampLabel?: string | null;
  readonly frameImageUrl?: string | null;
  readonly labelStatus?: 'FullyReviewed' | 'Draft' | null;
}

export interface AnomalyPage {
  readonly items: readonly AnomalyItem[];
  readonly totalCount: number;
  readonly pageIndex: number;
  readonly pageSize: number;
  readonly totalPages: number;
}

export interface AnomalyValidateRequest {
  readonly status: 'Confirmed' | 'Rejected';
  readonly analystNotes?: string;
}

export interface AnomalyListParams {
  readonly pageIndex?: number;
  readonly pageSize?: number;
  readonly search?: string;
  readonly sortBy?: string;
  readonly sortOrder?: 'asc' | 'desc';
}

/** Tower as returned by `GET /towers`. */
export type TowerLookupItem = TowerSummary;

export interface TowerSuggestion {
  readonly towerId: string;
  readonly towerCode: string;
  readonly regionId: string;
  readonly address: string | null;
  readonly latitude: number;
  readonly longitude: number;
  readonly distanceMeters: number;
  readonly isCurrent: boolean;
}

/** `GET /anomalies/{id}/tower-suggestions` (api_spec 7.10). */
export interface TowerSuggestions {
  readonly anomalyId: string;
  readonly currentTowerId: string | null;
  /** "Anomaly" (anomaly GPS) or "Media" (capture location of its media). */
  readonly source: string;
  readonly latitude: number;
  readonly longitude: number;
  readonly radiusMeters: number;
  readonly towers: readonly TowerSuggestion[];
}

/** `PUT /anomalies/{id}/tower` response (api_spec 7.9). */
export interface AnomalyTowerAssignment {
  readonly anomalyId: string;
  readonly towerId: string;
  readonly towerCode: string;
  readonly validationStatus: string;
  readonly latitude?: number | null;
  readonly longitude?: number | null;
}

/** `GET /ai-analysis/{id}` (api_spec 7.1), only the fields the review page uses. */
export interface AnalysisRunInfo {
  readonly id: string;
  readonly executionLocation: AnomalyExecutionLocation | null;
  readonly modelName: string;
  readonly modelVersion: string;
  readonly status: string;
}

export const REJECT_REASONS = [
  {
    value: 'ImageNoise',
    label: 'Nhiễu ảnh / Góc chụp không rõ ràng',
    suggestion: 'Nhiễu ảnh / Góc chụp không rõ ràng — không đủ căn cứ xác nhận khuyết tật.',
  },
  {
    value: 'ShadowReflection',
    label: 'Bóng đổ / Phản xạ bề mặt kim loại',
    suggestion: 'Bóng đổ / Phản xạ bề mặt kim loại trên chi tiết cột điện, không phải khuyết tật.',
  },
  {
    value: 'NotPowerlineDefect',
    label: 'Không phải khuyết tật lưới điện',
    suggestion: 'Không phải khuyết tật lưới điện — đối tượng nhận diện nằm ngoài phạm vi hư hỏng thiết bị.',
  },
  {
    value: 'Duplicate',
    label: 'Trùng lặp với phát hiện trước đó',
    suggestion: 'Trùng lặp với phát hiện trước đó ở góc chụp hoặc khung hình khác.',
  },
  {
    value: 'Other',
    label: 'Khác (ghi rõ bên dưới)',
    suggestion: '',
  },
] as const;

export const EXECUTION_LOCATION_LABELS: Record<AnomalyExecutionLocation, string> = {
  Edge: 'Edge (trên UAV)',
  Cloud: 'Cloud (máy chủ)',
  Manual: 'Tạo thủ công',
};

/** Vietnamese messages for the business error codes of the anomaly endpoints. */
const ANOMALY_ERROR_MESSAGES: Record<string, string> = {
  TOWER_REQUIRED: 'Bất thường cần được gán cột điện hợp lệ.',
  INVALID_TOWER: 'Mã cột điện không hợp lệ.',
  ANOMALY_SUPERSEDED: 'Kết quả Edge này đã được kết quả Cloud thay thế. Hãy thao tác trên kết quả thay thế.',
  ANOMALY_RESOLVED: 'Bất thường đã được xử lý xong, không thể đổi cột điện.',
  LOCATION_UNKNOWN: 'Bất thường và ảnh gốc đều không có tọa độ GPS. Vui lòng tìm và chọn cột điện thủ công.',
  NOT_FOUND: 'Không tìm thấy bất thường hoặc cột điện.',
  ANOMALY_NOT_IN_REVIEW: 'Sự cố này đã được thẩm định trước đó (không còn ở trạng thái chờ duyệt).',
};

export const apiErrorCode = (error: unknown): string | null => {
  if (!(error instanceof HttpErrorResponse)) return null;
  const body = error.error;
  if (!body || typeof body !== 'object') return null;
  const code = (body as Record<string, unknown>)['errorCode'];
  return typeof code === 'string' && code ? code : null;
};

export const anomalyErrorMessage = (error: unknown, fallback = 'Đã xảy ra lỗi khi xử lý yêu cầu.'): string => {
  if (!(error instanceof HttpErrorResponse)) return fallback;
  const code = apiErrorCode(error);
  if (code && ANOMALY_ERROR_MESSAGES[code]) return ANOMALY_ERROR_MESSAGES[code];
  if (error.status === 0) return 'Không thể kết nối đến máy chủ.';
  if (error.status === 401) return 'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.';
  if (error.status === 403) return 'Bạn không có quyền thực hiện thao tác này.';
  if (error.status === 404) return ANOMALY_ERROR_MESSAGES['NOT_FOUND'];
  const body = error.error as Record<string, unknown> | null;
  const message = body && typeof body === 'object' ? body['message'] : null;
  return typeof message === 'string' && message ? message : fallback;
};

@Injectable({
  providedIn: 'root',
})
export class AnomalyApi {
  private readonly http = inject(HttpClient);
  private readonly history = inject(AnomalyHistoryService);
  private readonly baseUrl = environment.apiBaseUrl;
  private readonly pendingCountState = signal<number | null>(null);
  readonly pendingCount = this.pendingCountState.asReadonly();

  listPending(params?: AnomalyListParams): Observable<AnomalyPage> {
    const pageIndex = params?.pageIndex ?? 1;
    const pageSize = params?.pageSize ?? 12;
    const sortBy = params?.sortBy ?? 'createdAt';
    const sortOrder = params?.sortOrder ?? 'desc';

    const queryParams: Record<string, string | number> = {
      pageIndex,
      pageSize,
      sortBy,
      sortOrder,
    };
    const search = params?.search?.trim();
    if (search) queryParams['search'] = search;

    return this.http.get<unknown>(`${this.baseUrl}/anomalies/pending`, { params: queryParams }).pipe(
        map((response) => {
          const page = normalizeAnomalyPage(unwrapApiData(response), pageIndex, pageSize);
          const isItemReviewed = (item: AnomalyItem): boolean => {
            if (
              item.validationStatus === 'Confirmed' ||
              item.validationStatus === 'Rejected' ||
              item.validationStatus === 'Resolved'
            ) {
              return true;
            }
            const rev = this.history.getReview(item.id);
            return (
              !!rev &&
              (rev.validationStatus === 'Confirmed' ||
                rev.validationStatus === 'Rejected' ||
                rev.validationStatus === 'Resolved')
            );
          };

          const filteredItems = page.items
            .filter((item) => !isItemReviewed(item))
            .sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0));
          return {
            ...page,
            items: filteredItems,
            totalCount: page.totalCount - (page.items.length - filteredItems.length),
          };
        }),
        tap((page) => {
          if (!search) {
            this.pendingCountState.set(page.totalCount);
          }
        }),
      );
  }

  /**
   * Lấy danh sách các phát hiện đã được thẩm định (Confirmed hoặc Rejected hoặc tất cả đã duyệt)
   */
  listReviewed(
    status: 'ALL_REVIEWED' | 'Confirmed' | 'Rejected' = 'ALL_REVIEWED',
    params?: AnomalyListParams,
  ): Observable<AnomalyPage> {
    const pageIndex = params?.pageIndex ?? 1;
    const pageSize = params?.pageSize ?? 15;
    const sortBy = params?.sortBy ?? 'createdAt';
    const sortOrder = params?.sortOrder ?? 'desc';
    const search = params?.search?.trim();

    if (status === 'ALL_REVIEWED') {
      // Backend does not recognize `status=Reviewed` (returns empty []).
      // Fetch Confirmed, Rejected, and Resolved in parallel and merge cleanly by createdAt desc.
      const fetchSize = Math.max(pageIndex * pageSize, 100);
      const baseQuery: Record<string, string | number> = {
        pageIndex: 1,
        pageSize: fetchSize,
        sortBy,
        sortOrder,
      };
      if (search) baseQuery['search'] = search;

      const fetchByStatus = (st: 'Confirmed' | 'Rejected' | 'Resolved') =>
        this.http
          .get<unknown>(`${this.baseUrl}/anomalies`, { params: { ...baseQuery, status: st } })
          .pipe(
            map((res) => normalizeAnomalyPage(unwrapApiData<Record<string, unknown>>(res), 1, fetchSize)),
          );

      return forkJoin([
        fetchByStatus('Confirmed'),
        fetchByStatus('Rejected'),
        fetchByStatus('Resolved'),
      ]).pipe(
        map(([confirmed, rejected, resolved]) => {
          const mergedMap = new Map<string, AnomalyItem>();
          for (const it of [...confirmed.items, ...rejected.items, ...resolved.items]) {
            mergedMap.set(it.id, it);
            this.history.cacheItem(it);
          }
          const merged = Array.from(mergedMap.values()).sort(
            (a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0),
          );
          const totalCount = Math.max(
            merged.length,
            confirmed.totalCount + rejected.totalCount + resolved.totalCount,
          );
          const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
          const pagedItems = merged.slice((pageIndex - 1) * pageSize, pageIndex * pageSize);
          return {
            items: pagedItems,
            totalCount,
            pageIndex,
            pageSize,
            totalPages,
          };
        }),
      );
    }

    const queryParams: Record<string, string | number> = {
      pageIndex,
      pageSize,
      status,
      sortBy,
      sortOrder,
    };
    if (search) {
      queryParams['search'] = search;
    }

    return this.http.get<unknown>(`${this.baseUrl}/anomalies`, { params: queryParams }).pipe(
      map((res) => {
        const raw = unwrapApiData<Record<string, unknown>>(res);
        const page = normalizeAnomalyPage(raw, pageIndex, pageSize);
        for (const it of page.items) {
          this.history.cacheItem(it);
        }
        return {
          ...page,
          items: [...page.items].sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0)),
        };
      }),
    );
  }

  /**
   * Lấy tất cả phát hiện từ backend (cả Chờ duyệt và Đã duyệt)
   */
  listAll(params?: AnomalyListParams): Observable<AnomalyPage> {
    const pageIndex = params?.pageIndex ?? 1;
    const pageSize = params?.pageSize ?? 15;
    const sortBy = params?.sortBy ?? 'createdAt';
    const sortOrder = params?.sortOrder ?? 'desc';
    const search = params?.search?.trim();

    const queryParams: Record<string, string | number> = {
      status: 'ALL',
      pageIndex,
      pageSize,
      sortBy,
      sortOrder,
    };
    if (search) {
      queryParams['search'] = search;
    }

    return this.http.get<unknown>(`${this.baseUrl}/anomalies`, { params: queryParams }).pipe(
      map((res) => {
        const raw = unwrapApiData<Record<string, unknown>>(res);
        const page = normalizeAnomalyPage(raw, pageIndex, pageSize);
        for (const it of page.items) {
          this.history.cacheItem(it);
        }
        return {
          ...page,
          items: [...page.items].sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0)),
        };
      }),
    );
  }

  /**
   * Lấy chi tiết Anomaly theo ID: tìm trong history cache hoặc gọi GET /anomalies/{id}
   */
  getAnomalyById(id: string): Observable<AnomalyItem | null> {
    const cleanId = id?.trim();
    if (!cleanId || cleanId === '00000000-0000-0000-0000-000000000000') {
      return of(null);
    }

    return this.http.get<unknown>(`${this.baseUrl}/anomalies/${encodeURIComponent(cleanId)}`).pipe(
      map((res) => normalizeAnomalyItem(unwrapApiData(res))),
    );
  }

  validate(id: string, request: AnomalyValidateRequest): Observable<void> {
    return this.http
      .put<unknown>(`${this.baseUrl}/anomalies/${encodeURIComponent(id)}/validate`, request)
      .pipe(
        tap(() => {
          this.pendingCountState.update((count) => (count !== null ? Math.max(0, count - 1) : count));
        }),
        map(() => undefined),
      );
  }

  assignTower(id: string, towerId: string): Observable<AnomalyTowerAssignment> {
    return this.http
      .put<unknown>(`${this.baseUrl}/anomalies/${encodeURIComponent(id)}/tower`, { towerId })
      .pipe(map((response) => normalizeTowerAssignment(unwrapApiData(response), id, towerId)));
  }

  getTowerSuggestions(id: string, radiusMeters = 300, limit = 5): Observable<TowerSuggestions> {
    return this.http
      .get<unknown>(`${this.baseUrl}/anomalies/${encodeURIComponent(id)}/tower-suggestions`, {
        params: { radiusMeters, limit },
      })
      .pipe(map((response) => normalizeTowerSuggestions(unwrapApiData(response), id)));
  }

  /** Manual tower lookup (`GET /towers?search=`), used when no GPS suggestion fits. */
  searchTowers(search: string, pageSize = 10): Observable<readonly TowerLookupItem[]> {
    const params: Record<string, string | number> = { page: 1, pageSize };
    if (search.trim()) params['search'] = search.trim();
    return this.http
      .get<unknown>(`${this.baseUrl}/towers`, { params })
      .pipe(map((response) => itemsOf(unwrapApiData(response)).map(normalizeTower)));
  }

  /** Tải danh sách cột điện thuộc phạm vi nhiệm vụ (`MissionTargets`) để chọn gán cột khi thẩm định. */
  getMissionTargets(missionIdOrCode: string): Observable<readonly MissionTarget[]> {
    const clean = missionIdOrCode.trim();
    if (!clean) return of([]);
    if (GUID_RE.test(clean)) {
      return this.http
        .get<unknown>(`${this.baseUrl}/missions/${encodeURIComponent(clean)}`)
        .pipe(map((response) => normalizeMissionTargets(unwrapApiData(response))));
    }
    return this.http
      .get<unknown>(`${this.baseUrl}/missions`, { params: { search: clean, page: 1, pageSize: 10 } })
      .pipe(
        switchMap((response) => {
          const items = itemsOf(unwrapApiData(response));
          const matched = items.find((item) => {
            const rec = record(item);
            const code = stringValue(rec['missionCode']).trim().toLowerCase();
            const id = stringValue(rec['id']).trim().toLowerCase();
            return code === clean.toLowerCase() || id === clean.toLowerCase();
          });
          if (!matched) return of([] as readonly MissionTarget[]);
          const directTargets = normalizeMissionTargets(matched);
          if (directTargets.length > 0) return of(directTargets);
          const matchedId = stringValue(record(matched)['id']).trim();
          if (!matchedId) return of([] as readonly MissionTarget[]);
          return this.http
            .get<unknown>(`${this.baseUrl}/missions/${encodeURIComponent(matchedId)}`)
            .pipe(map((detail) => normalizeMissionTargets(unwrapApiData(detail))));
        }),
      );
  }

  /** Reads the AI run behind an anomaly to show where it executed. */
  getAnalysisRun(runId: string): Observable<AnalysisRunInfo | null> {
    return this.http
      .get<unknown>(`${this.baseUrl}/ai-analysis/${encodeURIComponent(runId)}`)
      .pipe(map((response) => normalizeAnalysisRun(unwrapApiData(response))));
  }

  /** Lấy danh sách các phát hiện khuyết tật đã được thẩm định & xác nhận (Confirmed) */
  listConfirmed(params?: AnomalyListParams): Observable<AnomalyPage> {
    const pageIndex = params?.pageIndex ?? 1;
    const pageSize = params?.pageSize ?? 15;
    const sortBy = params?.sortBy ?? 'createdAt';
    const sortOrder = params?.sortOrder ?? 'desc';
    return this.http
      .get<unknown>(`${this.baseUrl}/monitor/inspections`, {
        params: { isDefect: true, page: pageIndex, pageSize, sortBy, sortOrder },
      })
      .pipe(
        map((response) => {
          const page = normalizeConfirmedInspectionsPage(unwrapApiData(response), pageIndex, pageSize);
          return {
            ...page,
            items: [...page.items].sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0)),
          };
        }),
      );
  }
}

export const normalizeConfirmedInspectionsPage = (
  value: unknown,
  fallbackPage: number,
  fallbackPageSize: number,
): AnomalyPage => {
  const root = record(value);
  const rawItems = itemsOf(root['items'] ?? root['data'] ?? value);
  const pagination = record(root['pagination'] ?? root['page']);
  const totalCount = numberValue(pick(pagination, 'totalItems', 'totalCount', 'total') ?? rawItems.length);
  const pageSize = numberValue(pick(pagination, 'pageSize', 'size') ?? fallbackPageSize) || fallbackPageSize;
  const pageIndex = numberValue(pick(pagination, 'page', 'pageIndex') ?? fallbackPage) || fallbackPage;
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));

  const items: AnomalyItem[] = rawItems.map((raw) => {
    const r = record(raw);
    const id = stringValue(pick(r, 'inspectionId', 'id', 'defectId'));
    const mediaUrl = stringValue(pick(r, 'imageUrl', 'mediaUrl', 'cropUrl', 'fileUrl'));
    const missionTitle = stringValue(pick(r, 'missionTitle', 'missionCode', 'missionName'));
    const defectType = stringValue(pick(r, 'defectType', 'categoryName', 'name'));
    const detectedAt = stringValue(pick(r, 'detectedAt', 'createdAt', 'timestamp'));
    const rawSeverity = Number(pick(r, 'severity', 'severityWeight'));

    return {
      id,
      mediaUrl,
      towerId: optionalString(pick(r, 'towerId')),
      towerCode: optionalString(pick(r, 'towerCode')),
      missionCode: missionTitle || null,
      missionName: missionTitle || null,
      categoryName: defectType,
      categoryCode: optionalString(pick(r, 'categoryCode')),
      boundingBox: undefined,
      validationStatus: toValidationStatus(pick(r, 'validationStatus')),
      analystNotes: humanReviewNote(stringValue(pick(r, 'analystNotes'))),
      aiSource: stringValue(pick(r, 'aiSource', 'aiModelName')),
      analysisRunId: optionalString(pick(r, 'analysisRunId')),
      executionLocation: toExecutionLocation(pick(r, 'executionLocation')),
      supersededById: optionalString(pick(r, 'supersededById')),
      createdAt: detectedAt,
      severity: Number.isFinite(rawSeverity) && rawSeverity > 0 ? rawSeverity : null,
      isEmergency: Boolean(pick(r, 'isEmergency', 'isEmergencyClass')),
    };
  });

  return {
    items,
    totalCount,
    pageIndex,
    pageSize,
    totalPages,
  };
};

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' ? (value as Record<string, unknown>) : {};

const pick = (source: Record<string, unknown>, ...keys: string[]) =>
  keys.map((key) => source[key]).find((value) => value !== undefined && value !== null);

const stringValue = (value: unknown, fallback = '') =>
  value === undefined || value === null ? fallback : String(value);

const optionalString = (value: unknown): string | null => {
  const text = stringValue(value).trim();
  return text ? text : null;
};

const numberValue = (value: unknown) => Number(value ?? 0) || 0;

const itemsOf = (value: unknown): readonly unknown[] => {
  if (Array.isArray(value)) return value;
  const items = record(value)['items'];
  return Array.isArray(items) ? items : [];
};

export const toExecutionLocation = (value: unknown): AnomalyExecutionLocation | null => {
  const text = stringValue(value).trim().toLowerCase();
  if (text === 'edge') return 'Edge';
  if (text === 'cloud') return 'Cloud';
  if (text === 'manual') return 'Manual';
  return null;
};

export const parseBoundingBox = (value: unknown): AnomalyBoundingBox | undefined => {
  if (!value) return undefined;

  let parsed: unknown = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch {
      return undefined;
    }
  }

  if (Array.isArray(parsed) && parsed.length >= 4) {
    const [x, y, w, h] = parsed.map(numberValue);
    if (w <= 0 || h <= 0) return undefined;
    const isNorm = x <= 1 && y <= 1 && w <= 1 && h <= 1;
    return {
      x: isNorm ? x * 100 : x,
      y: isNorm ? y * 100 : y,
      width: isNorm ? w * 100 : w,
      height: isNorm ? h * 100 : h,
      isNormalized: isNorm,
    };
  }

  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    const x = numberValue(obj['x'] ?? obj['left'] ?? obj['xMin'] ?? obj['xmin']);
    const y = numberValue(obj['y'] ?? obj['top'] ?? obj['yMin'] ?? obj['ymin']);
    const w = numberValue(obj['w'] ?? obj['width'] ?? (numberValue(obj['xMax'] ?? obj['xmax']) - x));
    const h = numberValue(obj['h'] ?? obj['height'] ?? (numberValue(obj['yMax'] ?? obj['ymax']) - y));
    if (w <= 0 || h <= 0) return undefined;
    const isNorm = x <= 1 && y <= 1 && w <= 1 && h <= 1 && (x > 0 || y > 0 || w > 0);
    return {
      x: isNorm ? x * 100 : x,
      y: isNorm ? y * 100 : y,
      width: isNorm ? w * 100 : w,
      height: isNorm ? h * 100 : h,
      isNormalized: isNorm,
    };
  }

  return undefined;
};

const toValidationStatus = (value: unknown): AnomalyValidationStatus => {
  const status = stringValue(value).toLowerCase().replace(/[\s_-]/g, '');
  if (!status) return '';
  if (status === 'pending') return 'Pending';
  if (status === 'confirmed' || status === 'approved') return 'Confirmed';
  if (status === 'rejected' || status === 'dismissed') return 'Rejected';
  if (status === 'resolved' || status === 'closed') return 'Resolved';
  if (status === 'inreview' || status === 'underreview' || status === 'review') return 'InReview';
  return 'Unknown';
};

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VIDEO_EXT_RE = /\.(mp4|mov|avi|webm|mkv)(\?|$)/i;

const normalizeMissionTargets = (value: unknown): readonly MissionTarget[] => {
  const root = record(value);
  const rawTargets = Array.isArray(root['targets']) ? (root['targets'] as unknown[]) : [];
  return rawTargets
    .map((entry, idx): MissionTarget | null => {
      const t = record(entry);
      const towerId = stringValue(pick(t, 'towerId', 'id')).trim();
      if (!towerId) return null;
      const latRaw = t['latitude'];
      const lngRaw = t['longitude'];
      const lat = typeof latRaw === 'number' && Number.isFinite(latRaw) ? latRaw : undefined;
      const lng = typeof lngRaw === 'number' && Number.isFinite(lngRaw) ? lngRaw : undefined;
      const seqRaw = t['sequence'];
      const sequence = typeof seqRaw === 'number' && Number.isFinite(seqRaw) ? seqRaw : idx + 1;
      return {
        id: stringValue(pick(t, 'id', 'towerId'), towerId),
        towerId,
        towerCode: stringValue(pick(t, 'towerCode', 'code'), towerId),
        sequence,
        inspectionStatus: stringValue(t['inspectionStatus']),
        latitude: lat,
        longitude: lng,
        regionId: optionalString(t['regionId']) ?? undefined,
      };
    })
    .filter((item): item is MissionTarget => item !== null)
    .sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0));
};

export const normalizeAnomalyItem = (item: unknown): AnomalyItem => {
  const source = record(item);
  const rawUrl = stringValue(pick(source, 'mediaUrl', 'imageUrl', 'fileUrl'));
  const normalizedRawUrl = !rawUrl || /^(https?:|blob:|data:|\/)/.test(rawUrl) ? rawUrl : `/${rawUrl}`;
  const rawFrameUrl = optionalString(pick(source, 'frameImageUrl', 'frameUrl', 'thumbnailUrl'));
  const frameImageUrl = rawFrameUrl && !/^(https?:|blob:|data:|\/)/.test(rawFrameUrl) ? `/${rawFrameUrl}` : rawFrameUrl;
  const mediaUrl = frameImageUrl && VIDEO_EXT_RE.test(normalizedRawUrl) ? frameImageUrl : normalizedRawUrl;

  const aiSource = stringValue(pick(source, 'aiSource', 'aiModelName'));
  const analysisRunId = optionalString(source['analysisRunId']);
  const towerId = optionalString(source['towerId']);
  // The backend falls back to the tower GUID when the code is unknown; do not show a GUID as a code.
  const rawTowerCode = optionalString(source['towerCode']);
  const towerCode = rawTowerCode && rawTowerCode !== towerId ? rawTowerCode : null;
  const missionCode = optionalString(source['missionCode']);
  const explicitMissionId = optionalString(source['missionId']);
  const missionId = explicitMissionId ?? (missionCode && GUID_RE.test(missionCode) ? missionCode : null);
  const severity = Number(pick(source, 'severity', 'severityWeight'));
  const coords = parseGpsCoordinates(
    pick(source, 'gps', 'coordinates', 'location'),
    pick(source, 'latitude', 'captureLatitude', 'lat'),
    pick(source, 'longitude', 'captureLongitude', 'lng'),
  );

  return {
    id: stringValue(pick(source, 'id', 'anomalyId')),
    mediaUrl,
    towerId,
    towerCode,
    missionId,
    missionCode,
    missionName: optionalString(source['missionName']),
    latitude: coords?.lat ?? null,
    longitude: coords?.lng ?? null,
    categoryName: stringValue(pick(source, 'categoryName', 'title')),
    categoryCode: optionalString(source['categoryCode']),
    boundingBox: parseBoundingBox(pick(source, 'boundingBox', 'rawBoundingBox')),
    validationStatus: toValidationStatus(source['validationStatus']),
    analystNotes: humanReviewNote(stringValue(source['analystNotes'])),
    aiSource,
    analysisRunId,
    executionLocation: toExecutionLocation(source['executionLocation']) ?? toExecutionLocation(aiSource),
    supersededById: optionalString(source['supersededById']),
    createdAt: stringValue(source['createdAt']),
    severity: Number.isFinite(severity) && severity > 0 ? severity : null,
    isEmergency: Boolean(pick(source, 'isEmergency', 'isEmergencyClass')),
    mediaId: optionalString(pick(source, 'mediaId', 'imageId', 'fileId')),
    frameIndex: source['frameIndex'] !== undefined && source['frameIndex'] !== null ? numberValue(source['frameIndex']) : null,
    timestampSeconds:
      source['timestampSeconds'] !== undefined && source['timestampSeconds'] !== null
        ? numberValue(source['timestampSeconds'])
        : null,
    timestampLabel: optionalString(pick(source, 'timestampLabel', 'videoTimestamp')),
    frameImageUrl,
    labelStatus:
      source['labelStatus'] === 'FullyReviewed' || source['labelStatus'] === 'Draft'
        ? source['labelStatus']
        : null,
  };
};

const normalizeAnomalyPage = (value: unknown, pageIndex: number, pageSize: number): AnomalyPage => {
  const raw = record(value);
  const items = itemsOf(value).map((item) => normalizeAnomalyItem(item));
  const totalCount = numberValue(raw['totalCount']) || items.length;
  const totalPages = numberValue(raw['totalPages']) || Math.ceil(totalCount / pageSize);

  return {
    items,
    totalCount,
    pageIndex: numberValue(raw['pageIndex']) || pageIndex,
    pageSize: numberValue(raw['pageSize']) || pageSize,
    totalPages: Math.max(1, totalPages),
  };
};

const normalizeTower = (value: unknown): TowerLookupItem => {
  const source = record(value);
  return {
    id: stringValue(source['id']),
    regionId: stringValue(source['regionId']),
    regionName: optionalString(source['regionName']) ?? undefined,
    towerCode: stringValue(source['towerCode']),
    poleType: optionalString(source['poleType']) ?? undefined,
    address: optionalString(source['address']) ?? undefined,
    latitude: numberValue(source['latitude']),
    longitude: numberValue(source['longitude']),
  };
};

const normalizeTowerSuggestions = (value: unknown, anomalyId: string): TowerSuggestions => {
  const source = record(value);
  const towers = Array.isArray(source['towers']) ? (source['towers'] as unknown[]) : [];
  return {
    anomalyId: stringValue(source['anomalyId'], anomalyId),
    currentTowerId: optionalString(source['currentTowerId']),
    source: stringValue(source['source']),
    latitude: numberValue(source['latitude']),
    longitude: numberValue(source['longitude']),
    radiusMeters: numberValue(source['radiusMeters']),
    towers: towers.map((tower) => {
      const t = record(tower);
      return {
        towerId: stringValue(t['towerId']),
        towerCode: stringValue(t['towerCode']),
        regionId: stringValue(t['regionId']),
        address: optionalString(t['address']),
        latitude: numberValue(t['latitude']),
        longitude: numberValue(t['longitude']),
        distanceMeters: numberValue(t['distanceMeters']),
        isCurrent: Boolean(t['isCurrent']),
      };
    }),
  };
};

const normalizeTowerAssignment = (value: unknown, anomalyId: string, towerId: string): AnomalyTowerAssignment => {
  const source = record(value);
  const coords = parseGpsCoordinates(
    pick(source, 'gps', 'coordinates', 'location'),
    pick(source, 'latitude', 'lat'),
    pick(source, 'longitude', 'lng'),
  );
  return {
    anomalyId: stringValue(source['anomalyId'], anomalyId),
    towerId: stringValue(source['towerId'], towerId),
    towerCode: stringValue(source['towerCode']),
    validationStatus: stringValue(source['validationStatus']),
    latitude: coords?.lat ?? null,
    longitude: coords?.lng ?? null,
  };
};

const normalizeAnalysisRun = (value: unknown): AnalysisRunInfo | null => {
  const source = record(value);
  const id = optionalString(source['id']);
  if (!id) return null;
  return {
    id,
    executionLocation: toExecutionLocation(source['executionLocation']),
    modelName: stringValue(source['modelName']),
    modelVersion: stringValue(source['modelVersion']),
    status: stringValue(source['status']),
  };
};

/** The anomalies to show, with superseded edge results grouped under their cloud replacement. */
export interface SupersededGrouping {
  readonly visible: readonly AnomalyItem[];
  readonly supersededByReplacement: ReadonlyMap<string, readonly AnomalyItem[]>;
  readonly hiddenCount: number;
}

export const groupSuperseded = (items: readonly AnomalyItem[]): SupersededGrouping => {
  const visible: AnomalyItem[] = [];
  const grouped = new Map<string, AnomalyItem[]>();
  for (const item of items) {
    if (!item.supersededById) {
      visible.push(item);
      continue;
    }
    grouped.set(item.supersededById, [...(grouped.get(item.supersededById) ?? []), item]);
  }
  return { visible, supersededByReplacement: grouped, hiddenCount: items.length - visible.length };
};
