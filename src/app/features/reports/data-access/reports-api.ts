import { HttpClient, HttpParams, HttpResponse } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import { map, Observable } from 'rxjs';
import { environment } from '../../../../environments/environment';
import { unwrapApiData } from '../../../models/api.models';
import { asRecord, readArray, readBoolean, readNumber, readOptionalString, readString } from '../../../shared/utils';
import {
  MissionReport,
  MissionReportCreateRequest,
  ReportMissionOptionsPage,
  RegionOption,
  REPORT_STATUS_LABELS,
  REPORT_TYPE_LABELS,
  ReportCreateRequest,
  ReportCreator,
  ReportDetail,
  ReportFile,
  ReportFileFormat,
  ReportFilterParams,
  ReportItem,
  ReportListResult,
  ReportMissionSummary,
  ReportStatistics,
  ReportStatus,
  ReportType,
} from '../../../models/reports.models';

@Injectable({ providedIn: 'root' })
export class ReportsApi {
  private readonly http = inject(HttpClient);
  private readonly baseUrl = `${environment.apiBaseUrl}/reports`;
  private readonly regionsUrl = `${environment.apiBaseUrl}/regions`;

  listMissionOptions(search: string, page: number): Observable<ReportMissionOptionsPage> {
    const params = new HttpParams().set('page', page).set('pageSize', 50).set('search', search.trim());
    return this.http.get<unknown>(`${environment.apiBaseUrl}/missions`, { params }).pipe(
      map((response) => {
        const data = asRecord(unwrapApiData(response));
        if (!data || !Array.isArray(data['items'])) {
          throw new Error('Danh sách nhiệm vụ từ máy chủ không hợp lệ.');
        }
        const pagination = asRecord(data['pagination']);
        const items = readArray(data['items']).map((item) => {
          const mission = asRecord(item);
          const id = readString(mission, 'id');
          if (!id) throw new Error('Danh sách nhiệm vụ thiếu mã định danh.');
          return {
            id,
            missionCode: readString(mission, 'missionCode'),
            title: readString(mission, 'title'),
            plannedStart: readOptionalString(mission, 'plannedStart'),
            plannedEnd: readOptionalString(mission, 'plannedEnd'),
          };
        });
        return {
          items,
          page: readNumber(pagination, 'page', page),
          totalPages: readNumber(pagination, 'totalPages', 1),
        };
      }),
    );
  }

  createMissionReport(request: MissionReportCreateRequest): Observable<ReportDetail> {
    return this.http.post<unknown>(`${this.baseUrl}/missions`, request).pipe(
      map((response) => {
        const data = unwrapApiData(response);
        if (!readString(asRecord(data), 'id')) {
          throw new Error('Máy chủ chưa trả mã báo cáo vừa tạo.');
        }
        return normalizeReportDetail(data);
      }),
    );
  }

  listReports(filters: ReportFilterParams = {}): Observable<ReportListResult> {
    const page = filters.page ?? 1;
    const pageSize = filters.pageSize ?? 10;
    let params = new HttpParams().set('page', page).set('pageSize', pageSize);

    if (filters.search?.trim()) params = params.set('search', filters.search.trim());
    if (filters.type && filters.type !== 'all') params = params.set('type', filters.type);
    if (filters.status && filters.status !== 'all') params = params.set('status', filters.status);
    if (filters.regionId) params = params.set('regionId', filters.regionId);
    if (filters.sortBy) params = params.set('sortBy', filters.sortBy);
    if (filters.sortOrder) params = params.set('sortOrder', filters.sortOrder);

    return this.http
      .get<unknown>(this.baseUrl, { params })
      .pipe(map((response) => normalizeReportPage(unwrapApiData(response), page, pageSize)));
  }

  getStatistics(period?: string): Observable<ReportStatistics> {
    let params = new HttpParams();
    if (period && period !== 'all') params = params.set('period', period);
    return this.http
      .get<unknown>(`${this.baseUrl}/statistics`, { params })
      .pipe(map((response) => normalizeStatistics(unwrapApiData(response))));
  }

  getReport(id: string): Observable<ReportDetail> {
    return this.http
      .get<unknown>(`${this.baseUrl}/${encodeURIComponent(id)}`)
      .pipe(map((response) => normalizeReportDetail(unwrapApiData(response))));
  }

  getMissionReport(missionId: string): Observable<MissionReport> {
    return this.http.get<unknown>(`${this.baseUrl}/missions/${encodeURIComponent(missionId)}`).pipe(
      map((response) => normalizeMissionReport(unwrapApiData(response))),
    );
  }

  downloadMissionReport(missionId: string, format: ReportFileFormat): Observable<ReportFile> {
    return this.downloadFile(`${this.baseUrl}/missions/${encodeURIComponent(missionId)}/download`, format);
  }

  createReport(request: ReportCreateRequest): Observable<ReportDetail> {
    const payload: Record<string, unknown> = { title: request.title.trim(), type: request.type };
    if (request.regionId) payload['regionId'] = request.regionId;
    if (request.missionIds?.length) payload['missionIds'] = request.missionIds;
    if (request.description) payload['description'] = request.description;
    if (request.dateFrom) payload['dateFrom'] = request.dateFrom;
    if (request.dateTo) payload['dateTo'] = request.dateTo;

    return this.http
      .post<unknown>(this.baseUrl, payload)
      .pipe(map((response) => normalizeReportDetail(unwrapApiData(response))));
  }

  updateReport(id: string, request: ReportCreateRequest): Observable<ReportDetail> {
    const payload: Record<string, unknown> = { title: request.title.trim(), type: request.type };
    if (request.regionId) payload['regionId'] = request.regionId;
    if (request.missionIds?.length) payload['missionIds'] = request.missionIds;
    if (request.description !== undefined) payload['description'] = request.description;
    if (request.dateFrom) payload['dateFrom'] = request.dateFrom;
    if (request.dateTo) payload['dateTo'] = request.dateTo;

    return this.http
      .put<unknown>(`${this.baseUrl}/${encodeURIComponent(id)}`, payload)
      .pipe(map((response) => normalizeReportDetail(unwrapApiData(response))));
  }

  /**
   * `GET /reports/{id}/download?format=pdf|excel`: the file is generated on request and streamed back
   * (approved reports with a snapshot are generated from the snapshot).
   */
  downloadReportFile(id: string, format: ReportFileFormat): Observable<ReportFile> {
    return this.downloadFile(`${this.baseUrl}/${encodeURIComponent(id)}/download`, format);
  }

  private downloadFile(url: string, format: ReportFileFormat): Observable<ReportFile> {
    const params = new HttpParams().set('format', format);
    return this.http
      .get(url, { params, responseType: 'blob', observe: 'response' })
      .pipe(map((response: HttpResponse<Blob>) => {
        if (!response.body?.size) throw new Error('Máy chủ trả tệp báo cáo rỗng.');
        return {
          blob: response.body,
          fileName: fileNameFromDisposition(response.headers.get('Content-Disposition')),
        };
      }));
  }

  submitReport(id: string): Observable<unknown> {
    return this.http.put<unknown>(`${this.baseUrl}/${encodeURIComponent(id)}/submit`, {});
  }

  approveReport(id: string): Observable<unknown> {
    return this.http.put<unknown>(`${this.baseUrl}/${encodeURIComponent(id)}/approve`, {});
  }

  rejectReport(id: string, reason: string): Observable<unknown> {
    return this.http.put<unknown>(`${this.baseUrl}/${encodeURIComponent(id)}/reject`, { reason });
  }

  deleteReport(id: string): Observable<unknown> {
    return this.http.delete<unknown>(`${this.baseUrl}/${encodeURIComponent(id)}`);
  }

  /** `GET /regions` (page size is capped at 100 by the backend). */
  getRegions(): Observable<readonly RegionOption[]> {
    const params = new HttpParams().set('page', 1).set('pageSize', 100);
    return this.http
      .get<unknown>(this.regionsUrl, { params })
      .pipe(map((response) => readArray(asRecord(unwrapApiData(response))?.['items']).map(normalizeRegion)));
  }
}

function normalizeMissionReport(response: unknown): MissionReport {
  const record = asRecord(response);
  const missionCode = readString(record, 'missionCode');
  const sections = record?.['sections'];
  if (!missionCode || !Array.isArray(sections) || !sections.length) {
    throw new Error('Máy chủ chưa trả đủ hồ sơ báo cáo nhiệm vụ.');
  }
  return {
    missionCode,
    title: readString(record, 'title'),
    findingStatus: readOptionalString(record, 'findingStatus'),
    sections: sections.map((section: unknown) => {
      const group = asRecord(section);
      const title = readString(group, 'title');
      const entries = group?.['entries'];
      if (!title || !Array.isArray(entries)) throw new Error('Máy chủ trả mục báo cáo không hợp lệ.');
      return {
        title,
        entries: entries.map((entry: unknown) => {
          const row = asRecord(entry);
          const label = readString(row, 'label');
          if (!label) throw new Error('Máy chủ trả trường báo cáo không hợp lệ.');
          return { label, value: readOptionalString(row, 'value') };
        }),
      };
    }),
  };
}

// ---------------- Normalization ----------------

const toType = (value: string): ReportType => {
  const type = value.toLowerCase();
  if (type === 'missionreport') return 'mission';
  return type;
};

const toStatus = (value: string): ReportStatus => {
  const status = value.toLowerCase();
  return status in REPORT_STATUS_LABELS ? (status as ReportStatus) : 'draft';
};

const normalizePerson = (value: unknown): ReportCreator | null => {
  const source = asRecord(value);
  const id = readOptionalString(source, 'id');
  return id ? { id, fullName: readString(source, 'fullName') } : null;
};

const normalizeRegion = (value: unknown): RegionOption => {
  const source = asRecord(value);
  return {
    id: readString(source, 'id'),
    name: readString(source, 'name') || readString(source, 'regionName'),
  };
};

export function normalizeReportItem(value: unknown): ReportItem {
  const r = asRecord(value);
  const type = toType(readString(r, 'type'));
  const status = toStatus(readString(r, 'status'));
  const region = r?.['region'] ? normalizeRegion(r['region']) : null;

  return {
    id: readString(r, 'id'),
    code: readString(r, 'code'),
    title: readString(r, 'title'),
    type,
    typeName: REPORT_TYPE_LABELS[type] ?? (type || 'Thiếu loại báo cáo'),
    status,
    statusName: REPORT_STATUS_LABELS[status],
    createdAt: readString(r, 'createdAt'),
    region: region?.id ? region : null,
    creator: normalizePerson(r?.['creator']),
    defectCount: readNumber(r, 'defectCount'),
    hasSnapshot: readBoolean(r, 'hasSnapshot'),
  };
}

function normalizeReportDetail(value: unknown): ReportDetail {
  const r = asRecord(value);
  return {
    ...normalizeReportItem(value),
    description: readOptionalString(r, 'description'),
    updatedAt: readOptionalString(r, 'updatedAt'),
    dateFrom: readOptionalString(r, 'dateFrom'),
    dateTo: readOptionalString(r, 'dateTo'),
    rejectionReason: readOptionalString(r, 'rejectionReason'),
    approvedBy: normalizePerson(r?.['approvedBy']),
    approvedAt: readOptionalString(r, 'approvedAt'),
    missions: readArray(r?.['missions']).map((mission): ReportMissionSummary => {
      const m = asRecord(mission);
      return {
        id: readString(m, 'id'),
        missionCode: readString(m, 'missionCode'),
        title: readString(m, 'title'),
        status: readString(m, 'status'),
        plannedStart: readOptionalString(m, 'plannedStart'),
      };
    }),
  };
}

function normalizeReportPage(value: unknown, page: number, pageSize: number): ReportListResult {
  const r = asRecord(value);
  const items = readArray(r?.['items']).map(normalizeReportItem);
  const pagination = asRecord(r?.['pagination']);
  const totalItems = readNumber(pagination, 'totalItems', items.length);

  return {
    items,
    pagination: {
      page: readNumber(pagination, 'page', page),
      pageSize: readNumber(pagination, 'pageSize', pageSize),
      totalItems,
      totalPages: Math.max(1, readNumber(pagination, 'totalPages', Math.ceil(totalItems / pageSize))),
    },
  };
}

function normalizeStatistics(value: unknown): ReportStatistics {
  const r = asRecord(value);
  const byType = asRecord(r?.['byType']);
  const byStatus = asRecord(r?.['byStatus']);

  return {
    total: readNumber(r, 'total'),
    byType: {
      defect: readNumber(byType, 'defect'),
      periodic: readNumber(byType, 'periodic'),
      thermal: readNumber(byType, 'thermal'),
      corridor: readNumber(byType, 'corridor'),
    },
    byStatus: {
      approved: readNumber(byStatus, 'approved'),
      pending: readNumber(byStatus, 'pending'),
      draft: readNumber(byStatus, 'draft'),
    },
  };
}

/** Reads `filename*=UTF-8''...` or `filename="..."` from a Content-Disposition header. */
export function fileNameFromDisposition(header: string | null): string | null {
  if (!header) return null;
  const encoded = /filename\*\s*=\s*(?:UTF-8'')?([^;]+)/i.exec(header);
  if (encoded) {
    try {
      return decodeURIComponent(encoded[1].trim().replace(/^"|"$/g, ''));
    } catch {
      // fall through to the plain filename
    }
  }
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(header);
  return plain ? plain[1].trim() : null;
}
