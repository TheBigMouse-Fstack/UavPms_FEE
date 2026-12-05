import { HttpClient, HttpParams } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import { forkJoin, map } from 'rxjs';
import { environment } from '../../../../environments/environment';
import { unwrapApiData } from '../../../models/api.models';
import { DashboardSnapshot, DefectStatistic, InspectionFilters, InspectionRecord, MissionStatus, MonitorAlert, MonitorSummary, PagedResponse, RecentDefect } from '../../../models/monitor.models';
import { asRecord, readArray, readBoolean, readFirstString, readNumber, readOptionalString, readString } from '../../../shared/utils';

export const LOCAL_STORAGE_READ_ALERTS_KEY = 'uav_pms_read_alerts_v1';

export const GUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function getReadAlertIds(): Set<string> {
  try {
    const raw = localStorage.getItem(LOCAL_STORAGE_READ_ALERTS_KEY);
    if (raw) {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) return new Set(arr);
    }
  } catch {
    // ignore storage read errors
  }
  return new Set<string>();
}

export function markAlertIdAsReadLocally(id: string): void {
  try {
    const set = getReadAlertIds();
    set.add(id);
    localStorage.setItem(LOCAL_STORAGE_READ_ALERTS_KEY, JSON.stringify([...set]));
  } catch {
    // ignore storage write errors
  }
}

export function markAllAlertIdsAsReadLocally(ids: readonly string[]): void {
  try {
    const set = getReadAlertIds();
    for (const id of ids) set.add(id);
    localStorage.setItem(LOCAL_STORAGE_READ_ALERTS_KEY, JSON.stringify([...set]));
  } catch {
    // ignore storage write errors
  }
}

/** `/monitor/*` endpoints (OperationsService MonitorController); every response is wrapped in ApiResponse. */
@Injectable({
  providedIn: 'root',
})
export class MonitorApi {
  private readonly http = inject(HttpClient);
  private readonly baseUrl = `${environment.apiBaseUrl}/monitor`;

  getDashboard(page = 1, pageSize = 5) {
    return forkJoin({
      summary: this.get<unknown>('summary'),
      recentDefects: this.get<unknown>('recent-defects', { page, pageSize }),
      defectStatistics: this.get<unknown>('defects-statistics'),
      missionStatus: this.get<unknown>('mission-status'),
      alerts: this.get<unknown>('alerts'),
    }).pipe(map((value): DashboardSnapshot => {
      const readSet = getReadAlertIds();
      const recentDefectsPage = normalizePage(value.recentDefects, page, pageSize, normalizeDefect);
      return {
        summary: normalizeSummary(value.summary),
        recentDefects: {
          ...recentDefectsPage,
          items: sortRecentDefectsByPriority(recentDefectsPage.items),
        },
        defectStatistics: normalizeStatistics(value.defectStatistics),
        missionStatus: normalizeMissionStatuses(value.missionStatus),
        alerts: itemsOf(value.alerts)
          .map((item) => normalizeAlert(item, readSet))
          .sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0)),
      };
    }));
  }

  /** `GET /monitor/alerts`: the signed-in user's own unread notifications, newest first. */
  getAlerts() {
    return this.get<unknown>('alerts').pipe(map((value) => {
      const readSet = getReadAlertIds();
      return itemsOf(value)
        .map((item) => normalizeAlert(item, readSet))
        .sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0));
    }));
  }

  /** `GET /monitor/recent-defects?page&pageSize` (system-wide). */
  getRecentDefects(page = 1, pageSize = 5) {
    return this.get<unknown>('recent-defects', { page, pageSize }).pipe(
      map((value) => {
        const recentDefectsPage = normalizePage(value, page, pageSize, normalizeDefect);
        return {
          ...recentDefectsPage,
          items: sortRecentDefectsByPriority(recentDefectsPage.items),
        };
      }),
    );
  }

  getInspections(filters: InspectionFilters) {
    // The backend binds `missionId` as a Guid; anything else would be a 400.
    if (filters.missionId && !GUID_PATTERN.test(filters.missionId)) filters = { ...filters, missionId: '' };
    const query: Record<string, string | number | boolean> = { page: filters.page, pageSize: filters.pageSize };
    if (filters.missionId) query['missionId'] = filters.missionId;
    if (filters.isDefect !== null) query['isDefect'] = filters.isDefect;
    if (filters.fromDate) query['fromDate'] = new Date(filters.fromDate).toISOString();
    if (filters.toDate) query['toDate'] = new Date(filters.toDate).toISOString();
    return this.get<unknown>('inspections', query).pipe(map((value) => normalizePage(value, filters.page, filters.pageSize, normalizeInspection)));
  }

  private get<T>(path: string, query: Record<string, string | number | boolean> = {}) {
    let params = new HttpParams();
    for (const [key, value] of Object.entries(query)) params = params.set(key, String(value));
    return this.http.get<T>(`${this.baseUrl}/${path}`, { params }).pipe(map((response) => unwrapApiData(response)));
  }
}

const itemsOf = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : readArray(asRecord(value)?.['items']);

/** `GET /monitor/summary` → DashboardSummaryDto. */
const normalizeSummary = (value: unknown): MonitorSummary => {
  const s = asRecord(value);
  return {
    totalMissions: readNumber(s, 'totalMissions'),
    pendingMissions: readNumber(s, 'pendingMissions'),
    inProgressMissions: readNumber(s, 'inProgressMissions'),
    completedMissions: readNumber(s, 'completedMissions'),
    totalInspections: readNumber(s, 'totalInspections'),
    totalDefects: readNumber(s, 'totalDefects'),
    criticalDefects: readNumber(s, 'criticalDefects'),
  };
};

/** Paged monitor responses are `{ items, pagination: { page, pageSize, totalItems, totalPages } }`. */
const normalizePage = <T>(value: unknown, page: number, pageSize: number, mapper: (value: unknown) => T): PagedResponse<T> => {
  const items = itemsOf(value).map(mapper);
  const pagination = asRecord(asRecord(value)?.['pagination']);
  const totalCount = readNumber(pagination, 'totalItems') || items.length;
  return {
    items,
    page: readNumber(pagination, 'page') || page,
    pageSize: readNumber(pagination, 'pageSize') || pageSize,
    totalCount,
    totalPages: readNumber(pagination, 'totalPages') || Math.max(1, Math.ceil(totalCount / pageSize)),
  };
};

export function recentDefectPriorityRank(defect: RecentDefect): number {
  if (defect.isEmergency === true) return 4;

  const textRank = (raw: string | null | undefined): number | null => {
    const label = raw?.trim().toLowerCase();
    if (!label) return null;
    if (label === 'emergency' || label === 'critical' || label === 'khẩn cấp') return 4;
    if (label === 'high' || label === 'cao') return 3;
    if (label === 'medium' || label === 'trung bình') return 2;
    if (label === 'low' || label === 'thấp') return 1;
    return null;
  };

  const priorityRank = textRank(defect.priority);
  if (priorityRank !== null) return priorityRank;

  if (typeof defect.severity === 'string') {
    const parsedNum = Number(defect.severity.trim());
    if (Number.isFinite(parsedNum) && defect.severity.trim() !== '') {
      return numericSeverityRank(parsedNum);
    }
    const severityTextRank = textRank(defect.severity);
    if (severityTextRank !== null) return severityTextRank;
  }

  if (typeof defect.severity === 'number' && Number.isFinite(defect.severity)) {
    return numericSeverityRank(defect.severity);
  }

  return 0;
}

function numericSeverityRank(severity: number): number {
  if (severity > 1) {
    if (severity >= 4) return 4;
    if (severity >= 3) return 3;
    if (severity >= 2) return 2;
    if (severity > 0) return 1;
    return 0;
  }
  if (severity >= 0.85) return 4;
  if (severity >= 0.6) return 3;
  if (severity >= 0.35) return 2;
  if (severity > 0) return 1;
  return 0;
}

export function sortRecentDefectsByPriority(items: readonly RecentDefect[]): readonly RecentDefect[] {
  return [...items].sort((a, b) => {
    const diff = recentDefectPriorityRank(b) - recentDefectPriorityRank(a);
    if (diff !== 0) return diff;
    return (Date.parse(b.detectedAt) || 0) - (Date.parse(a.detectedAt) || 0);
  });
}

/** `RecentDefectDto { anomalyId?, inspectionId, missionId, missionTitle, imageUrl, defectType, detectedAt }`. */
const normalizeDefect = (value: unknown): RecentDefect => {
  const s = asRecord(value);
  const rawIsEmergency = s?.['isEmergency'];
  const isEmergency = typeof rawIsEmergency === 'boolean' ? rawIsEmergency : undefined;
  const rawSeverity = s?.['severity'] ?? s?.['severityWeight'] ?? s?.['severityLevel'];
  const severity =
    typeof rawSeverity === 'number' && Number.isFinite(rawSeverity)
      ? rawSeverity
      : typeof rawSeverity === 'string' && rawSeverity.trim() !== ''
        ? rawSeverity.trim()
        : undefined;
  const priority = readOptionalString(s, 'priority') ?? undefined;
  return {
    id: readFirstString(s, ['anomalyId', 'defectId', 'inspectionId', 'id']),
    missionId: readOptionalString(s, 'missionId') ?? undefined,
    missionName: readFirstString(s, ['missionTitle', 'missionName']),
    defectType: readString(s, 'defectType'),
    detectedAt: readString(s, 'detectedAt'),
    imageUrl: readFirstString(s, ['imageUrl', 'mediaUrl', 'thumbnailUrl', 'cropUrl', 'fileUrl']) || undefined,
    isEmergency,
    severity,
    priority,
  };
};

/** `InspectionHistoryDto` = RecentDefectDto + `isDefect`. */
const normalizeInspection = (value: unknown): InspectionRecord => {
  const d = normalizeDefect(value);
  const s = asRecord(value);
  const defectType = readOptionalString(s, 'defectType');
  const thumbnailUrl = readFirstString(s, ['thumbnailUrl', 'cropUrl']) || undefined;
  return {
    id: d.id,
    missionId: d.missionId ?? '',
    missionName: d.missionName,
    imageUrl: d.imageUrl,
    thumbnailUrl: thumbnailUrl && thumbnailUrl !== d.imageUrl ? thumbnailUrl : undefined,
    isDefect: readBoolean(s, 'isDefect'),
    defectType: defectType ?? undefined,
    detectedAt: d.detectedAt,
  };
};

/** `DefectStatisticsDto { totalDefects, byType: [{ type, count }] }`. */
const normalizeStatistics = (value: unknown): readonly DefectStatistic[] => {
  const byType = asRecord(value)?.['byType'];
  const list = Array.isArray(byType) ? byType : itemsOf(value);
  return list.map((item) => {
    const s = asRecord(item);
    return { defectType: readFirstString(s, ['type', 'defectType']), count: readNumber(s, 'count') };
  });
};

/** `ActiveAlertDto { notificationId, title, message, createdAt, isRead }` inside `{ items }`. */
const normalizeAlert = (value: unknown, readSet: Set<string> = new Set()): MonitorAlert => {
  const s = asRecord(value);
  const id = readFirstString(s, ['notificationId', 'id']);
  const isRead = readBoolean(s, 'isRead') || readSet.has(id);
  return {
    id,
    title: readString(s, 'title'),
    message: readString(s, 'message'),
    createdAt: readString(s, 'createdAt'),
    isRead,
  };
};

/** `MissionStatusOverviewDto { pending, inProgress, completed }`. */
const normalizeMissionStatuses = (value: unknown): readonly MissionStatus[] => {
  const s = asRecord(value);
  return [
    { status: 'Pending', count: readNumber(s, 'pending') },
    { status: 'InProgress', count: readNumber(s, 'inProgress') },
    { status: 'Completed', count: readNumber(s, 'completed') },
  ];
};
