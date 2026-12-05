import { HttpClient, HttpEvent, HttpEventType, HttpParams } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import { map, Observable, switchMap } from 'rxjs';
import { environment } from '../../../../environments/environment';
import { unwrapApiData } from '../../../models/api.models';
import { humanReviewNote } from '../../../shared/utils/human-review-note';
import {
  asRecord,
  formatGpsPair,
  parseGpsCoordinates,
  readArray,
  readBoolean,
  readFirstNumber,
  readFirstString,
  readNumber,
  readOptionalNumber,
  readOptionalString,
  readString,
} from '../../../shared/utils';
import {
  AssignmentResponseStatus,
  DraftMission,
  IncidentReport,
  Mission,
  MissionAssignment,
  MissionAssignmentsOverview,
  MissionBackendActivity,
  MissionBackendDetection,
  MissionMediaReviewSnapshot,
  MissionSavedMedia,
  MissionBackendMaintenanceTask,
  MissionFlightLog,
  MissionMediaUploadMeta,
  MissionPage,
  MissionTarget,
  MissionTowersRequest,
  SubmitIncidentReportRequest,
  UpdateDraftMissionRequest,
  UpdateMissionPriorityRequest,
  UploadFlightLogRequest,
  normalizeMissionStatus,
  normalizeObjective,
} from '../../../models/missions.models';

export interface MissionFilters {
  readonly page: number;
  readonly pageSize: number;
  readonly search?: string;
  readonly status?: string;
  readonly priority?: string;
  readonly sortBy?: string;
  readonly sortDescending?: boolean;
}

export interface MissionMediaUploadReceipt {
  readonly mediaId?: string;
  readonly requestId?: string;
  readonly duplicate: boolean;
  readonly accepted: boolean;
}

function normalizeMediaUploadReceipt(value: unknown): MissionMediaUploadReceipt {
  const payload = asRecord(value);
  const data = asRecord(unwrapApiData(value));
  return {
    mediaId: readFirstString(data, ['mediaId']) || undefined,
    requestId:
      readFirstString(data, ['requestId']) || readFirstString(payload, ['requestId']) || undefined,
    duplicate: data?.['isDuplicate'] === true || payload?.['isDuplicate'] === true,
    accepted:
      Boolean(data) &&
      payload?.['success'] !== false &&
      data?.['accepted'] !== false &&
      payload?.['accepted'] !== false,
  };
}

export function isValidGuid(val?: string | null): boolean {
  if (!val) return false;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val);
}

/** Giữ lại cho NotificationsStore; dữ liệu nhiệm vụ đọc trực tiếp từ API nên không cần đồng bộ cục bộ. */
export function syncMissionsWithAssessments(): void {
  // Không còn đồng bộ cục bộ.
}

/**
 * API nhiệm vụ bay (MF02/MF03). Mọi endpoint ở đây bọc `ApiResponse { success, message, data }`.
 * Nhiệm vụ chỉ được tạo qua `PreMissionApi.createMission` (`POST /pre-mission-assessments/{id}/create-mission`).
 */
@Injectable({ providedIn: 'root' })
export class MissionsApi {
  private readonly http = inject(HttpClient);
  private readonly url = `${environment.apiBaseUrl}/missions`;

  list(filters: MissionFilters): Observable<MissionPage> {
    let params = new HttpParams().set('page', filters.page).set('pageSize', filters.pageSize);
    if (filters.search?.trim()) params = params.set('search', filters.search.trim());
    if (filters.status) params = params.set('status', filters.status);
    if (filters.priority) params = params.set('priority', filters.priority);
    if (filters.sortBy) params = params.set('sortBy', filters.sortBy);
    if (typeof filters.sortDescending === 'boolean')
      params = params.set('sortDescending', filters.sortDescending);
    return this.http
      .get<unknown>(this.url, { params })
      .pipe(map((response) => normalizePage(unwrapApiData(response), filters)));
  }

  my(): Observable<readonly Mission[]> {
    return this.http
      .get<unknown>(`${this.url}/my`)
      .pipe(map((res) => itemsValue(unwrapApiData(res)).map(normalizeMission)));
  }

  get(id: string): Observable<Mission> {
    return this.http
      .get<unknown>(`${this.url}/${id}`)
      .pipe(map((response) => normalizeMission(unwrapApiData(response))));
  }

  updatePriority(missionId: string, request: UpdateMissionPriorityRequest): Observable<Mission> {
    return this.http
      .patch<unknown>(`${this.url}/${missionId}/priority`, request)
      .pipe(map((res) => normalizeMission(unwrapApiData(res))));
  }

  /** Giải quyết phạm vi cột từ WKT (`POST /missions/{id}/scope/resolve`). */
  resolveScope(missionId: string, boundaryWkt: string): Observable<readonly MissionTarget[]> {
    return this.http
      .post<unknown>(`${this.url}/${missionId}/scope/resolve`, { boundaryWkt })
      .pipe(map((res) => normalizeTargets(unwrapApiData(res))));
  }

  /** Chốt danh sách cột của nhiệm vụ (`PUT /missions/{id}/towers`). */
  confirmTowers(missionId: string, request: MissionTowersRequest): Observable<unknown> {
    return this.http.put<unknown>(`${this.url}/${missionId}/towers`, request);
  }

  /** Cập nhật thông tin nhiệm vụ (`PUT /missions/{id}`). */
  update(
    id: string,
    request: {
      title?: string;
      routeData?: string;
      assignedToUserId?: string;
      droneCode?: string;
      status?: string;
      description?: string;
      priority?: string;
      objective?: string;
      managerInstructions?: string;
    },
  ): Observable<unknown> {
    return this.http.put<unknown>(`${this.url}/${id}`, request);
  }

  // --- Nhiệm vụ nháp (tạo bằng `create-mission` với `saveAsDraft: true`) ---

  /** Đọc nội dung nháp để mở lại form sửa (`GET /missions/{id}/draft`). Chỉ hợp lệ khi nhiệm vụ còn `Draft`. */
  getDraft(id: string): Observable<DraftMission> {
    return this.http
      .get<unknown>(`${this.url}/${id}/draft`)
      .pipe(map((res) => normalizeDraftMission(unwrapApiData(res))));
  }

  /**
   * Lưu nháp (`PUT /missions/{id}/draft`). BE thay hẳn danh sách người và UAV bằng danh sách gửi lên,
   * nên luôn gửi đủ lựa chọn hiện tại.
   */
  updateDraft(id: string, request: UpdateDraftMissionRequest): Observable<DraftMission> {
    return this.http
      .put<unknown>(`${this.url}/${id}/draft`, request)
      .pipe(map((res) => normalizeDraftMission(unwrapApiData(res))));
  }

  /**
   * Gửi xác nhận nháp (`POST /missions/{id}/dispatch`): BE kiểm tra đủ định mức, khóa lịch, chuyển
   * `Draft → PendingAcceptance`, đánh dấu hồ sơ đã dùng và báo thành viên. Trượt thì nháp giữ nguyên.
   */
  dispatchDraft(id: string, confirmationDeadline?: string | null): Observable<Mission> {
    return this.http
      .post<unknown>(`${this.url}/${id}/dispatch`, {
        confirmationDeadline: confirmationDeadline ?? null,
      })
      .pipe(switchMap(() => this.get(id)));
  }

  /** Xóa nhiệm vụ (`DELETE /missions/{id}`). */
  delete(id: string): Observable<unknown> {
    return this.http.delete<unknown>(`${this.url}/${id}`);
  }

  /** Kiểm tra xung đột lịch nhân sự & UAV (`POST /missions/check-resource-conflicts`). */
  checkResourceConflicts(request: {
    startAt: string;
    endAt: string;
    userIds?: readonly string[];
    droneIds?: readonly string[];
    excludeMissionId?: string | null;
  }): Observable<unknown> {
    return this.http
      .post<unknown>(`${this.url}/check-resource-conflicts`, request)
      .pipe(map((res) => unwrapApiData(res)));
  }

  // --- Phân công thành viên ---

  getAssignmentsOverview(missionId: string): Observable<MissionAssignmentsOverview> {
    return this.http
      .get<unknown>(`${this.url}/${missionId}/assignments`)
      .pipe(map((res) => normalizeAssignmentsOverview(unwrapApiData(res), missionId)));
  }

  /**
   * Thêm thành viên (`POST /missions/{id}/assignments`). `isRequired` mặc định `true`; thêm người bắt buộc khi nhiệm vụ
   * đang `Assigned`/`Preparing`/`Ready` đưa nhiệm vụ về `PendingAcceptance`.
   */
  assignMember(
    missionId: string,
    userId: string,
    assignmentRole: string,
    isRequired = true,
  ): Observable<MissionAssignment> {
    return this.http
      .post<unknown>(`${this.url}/${missionId}/assignments`, { userId, assignmentRole, isRequired })
      .pipe(map((res) => normalizeAssignment(unwrapApiData(res), missionId)));
  }

  /** Gỡ phân công. Không gỡ được thành viên bắt buộc cuối cùng (`REQUIRED_MEMBER_REQUIRED`). */
  removeAssignment(missionId: string, assignmentId: string): Observable<unknown> {
    return this.http.delete<unknown>(`${this.url}/${missionId}/assignments/${assignmentId}`);
  }

  assignDrone(missionId: string, droneId: string): Observable<unknown> {
    return this.http.put<unknown>(`${this.url}/${missionId}/drone`, { droneId });
  }

  /**
   * Telemetry chạy thẳng MQTT trên FE; gói drone tự đặt `drone_id`, có thể trùng mã UAV, số serial hoặc
   * UID Flight Controller đang ghép. Đọc hồ sơ UAV (`GET /drones/{id}`) để lấy đủ các mã định danh thật đó.
   */
  getDroneTelemetryIds(droneId: string): Observable<string[]> {
    return this.http
      .get<unknown>(`${environment.apiBaseUrl}/drones/${droneId}`)
      .pipe(map((res) => normalizeDroneTelemetryIds(unwrapApiData<unknown>(res))));
  }

  /**
   * Thành viên đang đăng nhập nhận nhiệm vụ (backend xác định phân công theo người gọi). Chỉ hợp lệ khi nhiệm vụ
   * `PendingAcceptance`/`Assigned`/`Preparing`/`Ready` (ngược lại `409 INVALID_MISSION_STATE`).
   */
  acceptAssignment(id: string, assignmentId?: string): Observable<Mission> {
    return this.http
      .post<unknown>(`${this.url}/${id}/assignments/accept`, assignmentId ? { assignmentId } : {})
      .pipe(switchMap(() => this.get(id)));
  }

  /** Thành viên đang đăng nhập xin hoãn nhiệm vụ (cùng điều kiện trạng thái như `acceptAssignment`). */
  postponeAssignment(id: string, reason: string): Observable<Mission> {
    return this.http
      .post<unknown>(`${this.url}/${id}/assignments/postpone`, { reason })
      .pipe(switchMap(() => this.get(id)));
  }

  /**
   * Đổi người cho một phân công. Backend thu hồi phân công cũ và tạo phân công MỚI (id mới), nên luôn tải lại
   * nhiệm vụ (kèm danh sách thành viên) sau khi đổi. Lỗi: `404` (phân công không tồn tại),
   * `409 ASSIGNEE_ALREADY_ASSIGNED`, `400 ASSIGNMENT_ID_REQUIRED`.
   */
  reassignAssignment(
    id: string,
    assignmentId: string,
    newUserId: string,
    reason?: string,
  ): Observable<Mission> {
    return this.http
      .post<unknown>(`${this.url}/${id}/assignments/${assignmentId}/reassign`, {
        assignmentId,
        newUserId,
        reason: reason || null,
      })
      .pipe(switchMap(() => this.get(id)));
  }

  // --- Điều phối vòng đời ---

  /**
   * Người gọi xác nhận phân công CỦA CHÍNH MÌNH (tương đương `assignments/accept`). Người không phải thành viên nhận
   * `403 USER_NOT_ASSIGNED`.
   */
  confirmMission(id: string, reason?: string): Observable<Mission> {
    return this.http
      .post<unknown>(`${this.url}/${id}/confirm`, { reason: reason || null })
      .pipe(switchMap(() => this.get(id)));
  }

  /**
   * Hoãn cả nhiệm vụ: CHỈ Manager/SystemAdmin của vùng. Thành viên (Inspector...) tự hoãn phải dùng
   * `postponeAssignment` (`/assignments/postpone`).
   */
  postponeMission(id: string, reason: string): Observable<Mission> {
    return this.http
      .post<unknown>(`${this.url}/${id}/postpone`, { reason })
      .pipe(switchMap(() => this.get(id)));
  }

  suspendMission(id: string, reason: string): Observable<Mission> {
    return this.http
      .post<unknown>(`${this.url}/${id}/suspend`, { reason })
      .pipe(switchMap(() => this.get(id)));
  }

  resumeMission(id: string, reason?: string): Observable<Mission> {
    return this.http
      .post<unknown>(`${this.url}/${id}/resume`, { reason: reason || null })
      .pipe(switchMap(() => this.get(id)));
  }

  cancelMissionWithReason(id: string, reason: string): Observable<Mission> {
    return this.http
      .post<unknown>(`${this.url}/${id}/cancel`, { reason })
      .pipe(switchMap(() => this.get(id)));
  }

  sendReminder(id: string, reason?: string): Observable<Mission> {
    return this.http
      .post<unknown>(`${this.url}/${id}/remind`, { reason: reason || null })
      .pipe(switchMap(() => this.get(id)));
  }

  sendCommunication(id: string, message: string): Observable<unknown> {
    return this.http.post<unknown>(`${this.url}/${id}/communications`, { message });
  }

  getCommunications(id: string): Observable<readonly unknown[]> {
    return this.http
      .get<unknown>(`${this.url}/${id}/communications`)
      .pipe(map((res) => itemsValue(unwrapApiData(res))));
  }

  checkIn(id: string, position: { latitude: number; longitude: number }): Observable<unknown> {
    return this.http.post<unknown>(`${this.url}/${id}/check-in`, {
      latitude: position.latitude,
      longitude: position.longitude,
    });
  }

  start(id: string): Observable<unknown> {
    return this.http.post<unknown>(`${this.url}/${id}/start`, {});
  }

  complete(id: string): Observable<unknown> {
    return this.http.post<unknown>(`${this.url}/${id}/complete`, {});
  }

  // --- Thực thi hiện trường (MF03) ---

  uploadFlightLog(id: string, request: UploadFlightLogRequest): Observable<MissionFlightLog> {
    return this.http
      .post<unknown>(`${this.url}/${id}/flight-log`, request)
      .pipe(map((res) => unwrapApiData<MissionFlightLog>(res)));
  }

  getFlightLogs(id: string): Observable<readonly MissionFlightLog[]> {
    return this.http
      .get<unknown>(`${this.url}/${id}/flight-logs`)
      .pipe(map((res) => itemsValue(unwrapApiData(res)) as readonly MissionFlightLog[]));
  }

  submitIncidentReport(
    id: string,
    request: SubmitIncidentReportRequest,
  ): Observable<IncidentReport> {
    return this.http
      .post<unknown>(`${this.url}/${id}/incidents`, request)
      .pipe(map((res) => unwrapApiData<IncidentReport>(res)));
  }

  getIncidentReports(id: string): Observable<readonly IncidentReport[]> {
    return this.http
      .get<unknown>(`${this.url}/${id}/incidents`)
      .pipe(map((res) => itemsValue(unwrapApiData(res)) as readonly IncidentReport[]));
  }

  /**
   * Tải một tệp ảnh/video lên nhiệm vụ (`POST /missions/{id}/media`).
   * `towerId` tùy chọn: bỏ trống khi là video quét hành lang đi qua nhiều cột.
   */
  uploadMedia(
    id: string,
    file: File,
    meta?: MissionMediaUploadMeta,
  ): Observable<HttpEvent<MissionMediaUploadReceipt>> {
    const form = new FormData();
    form.append('file', file, file.name);
    if (meta?.towerId) form.append('towerId', meta.towerId);
    form.append('capturedAt', meta?.capturedAt || new Date().toISOString());
    if (meta?.latitude != null && meta?.longitude != null) {
      form.append('latitude', String(meta.latitude));
      form.append('longitude', String(meta.longitude));
    }
    return this.http
      .post<unknown>(`${this.url}/${id}/media`, form, { observe: 'events', reportProgress: true })
      .pipe(
        map((event) =>
          event.type === HttpEventType.Response
            ? event.clone({ body: normalizeMediaUploadReceipt(event.body) })
            : event,
        ),
      );
  }

  // --- Kết quả AI, bảo trì, hoạt động ---

  getMissionMediaReviewStatuses(missionId: string): Observable<MissionMediaReviewSnapshot> {
    return this.http
      .get<unknown>(`${environment.apiBaseUrl}/inspections/mission/${missionId}`)
      .pipe(
        map((response) => {
          const items = readInspectionItems(unwrapApiData(response));
          const statuses = new Map<string, string>();
          const files: MissionSavedMedia[] = [];
          let hasIncompleteRows = false;
          for (const item of items) {
            const media = asRecord(item);
            const id = readFirstString(media, ['id']);
            const status = readFirstString(media, ['validationStatus']);
            if (!id || !status) {
              hasIncompleteRows = true;
              continue;
            }
            const normalizedStatus = status.trim().toLowerCase();
            statuses.set(id, normalizedStatus);
            files.push(normalizeSavedMedia(media, id, normalizedStatus));
          }
          files.sort(compareSavedMediaNewestFirst);
          return { statuses, hasIncompleteRows, files };
        }),
      );
  }

  getMissionDetections(missionId: string): Observable<readonly MissionBackendDetection[]> {
    return this.http
      .get<unknown>(`${this.url}/${missionId}/detections`)
      .pipe(map((res) => readInspectionItems(unwrapApiData(res)).map(normalizeBackendDetection)));
  }

  reviewDetection(
    missionId: string,
    detectionId: string,
    payload: { status: 'Approved' | 'Rejected'; reviewNotes?: string },
  ): Observable<unknown> {
    return this.http.post<unknown>(
      `${this.url}/${missionId}/detections/${detectionId}/review`,
      payload,
    );
  }

  assignDetectionTower(
    detectionId: string,
    towerId: string,
  ): Observable<{
    readonly anomalyId: string;
    readonly towerId: string;
    readonly towerCode: string;
  }> {
    return this.http
      .put<unknown>(
        `${environment.apiBaseUrl}/anomalies/${encodeURIComponent(detectionId)}/tower`,
        { towerId },
      )
      .pipe(
        map((res) => {
          const data = asRecord(unwrapApiData(res));
          return {
            anomalyId: readFirstString(data, ['anomalyId', 'id'], detectionId),
            towerId: readFirstString(data, ['towerId'], towerId),
            towerCode: readFirstString(data, ['towerCode']),
          };
        }),
      );
  }

  getMissionMaintenanceTasks(
    missionId: string,
  ): Observable<readonly MissionBackendMaintenanceTask[]> {
    return this.http
      .get<unknown>(`${this.url}/${missionId}/maintenance-tasks`)
      .pipe(map((res) => itemsValue(unwrapApiData(res)).map(normalizeBackendMaintenanceTask)));
  }

  getMissionActivities(missionId: string): Observable<readonly MissionBackendActivity[]> {
    return this.http
      .get<unknown>(`${this.url}/${missionId}/activities`)
      .pipe(map((res) => itemsValue(unwrapApiData(res)).map(normalizeBackendActivity)));
  }

  addMissionActivity(missionId: string, content: string, senderRole?: string): Observable<unknown> {
    return this.http.post<unknown>(`${this.url}/${missionId}/activities`, {
      content,
      senderRole: senderRole || null,
    });
  }
}

const optionalText = (source: Record<string, unknown> | null, key: string): string | undefined =>
  readOptionalString(source, key) ?? undefined;

const optionalNum = (source: Record<string, unknown> | null, key: string): number | undefined =>
  readOptionalNumber(source, key) ?? undefined;

const normalizeTargets = (source: unknown): readonly MissionTarget[] => {
  if (!Array.isArray(source)) return [];
  return source.map((item) => {
    const r = asRecord(item);
    return {
      id: readFirstString(r, ['id', 'towerId']),
      towerId: readString(r, 'towerId'),
      towerCode: readString(r, 'towerCode'),
      sequence: readOptionalNumber(r, 'sequence'),
      inspectionStatus: readString(r, 'inspectionStatus'),
      latitude: optionalNum(r, 'latitude'),
      longitude: optionalNum(r, 'longitude'),
      regionId: optionalText(r, 'regionId'),
    };
  });
};

function normalizeResponseStatus(val: unknown): AssignmentResponseStatus {
  const s = String(val || '')
    .trim()
    .toUpperCase();
  if (s === 'PENDING') return 'PENDING';
  if (s === 'ACCEPTED') return 'ACCEPTED';
  if (s === 'POSTPONED') return 'POSTPONED';
  if (s === 'REPLACED') return 'REPLACED';
  if (s === 'CANCELLED') return 'CANCELLED';
  return s;
}

const normalizeAssignment = (item: unknown, missionId?: string): MissionAssignment => {
  const r = asRecord(item);
  const fullName = readFirstString(r, [
    'userFullName',
    'fullName',
    'assigneeFullName',
    'displayName',
  ]);
  return {
    id: readString(r, 'id'),
    missionId: optionalText(r, 'missionId') ?? missionId,
    userId: readString(r, 'userId'),
    userName: fullName || readString(r, 'userName'),
    userFullName: fullName || undefined,
    assignmentRole: readString(r, 'assignmentRole').toUpperCase(),
    status: readString(r, 'status'),
    responseStatus: normalizeResponseStatus(r?.['responseStatus']),
    isRequired: r?.['isRequired'] !== false,
    assignedAt: optionalText(r, 'assignedAt'),
    respondedAt: readOptionalString(r, 'respondedAt'),
    responseReason: readOptionalString(r, 'responseReason'),
    checkedInAt:
      readFirstString(r, ['checkedInAt', 'checkInAt', 'checkedInTime', 'checkInTime']) || null,
  };
};

export const normalizeAssignmentsOverview = (
  source: unknown,
  missionId: string,
): MissionAssignmentsOverview => {
  const r = asRecord(source);
  const assignments = readArray(r?.['assignments']).map((a) => normalizeAssignment(a, missionId));
  return {
    missionId: readString(r, 'missionId', missionId),
    totalRequiredCount: readNumber(r, 'totalRequiredCount'),
    confirmedCount: readNumber(r, 'confirmedCount'),
    allConfirmed: readBoolean(r, 'allConfirmed'),
    confirmationDeadline: readOptionalString(r, 'confirmationDeadline'),
    assignments,
  };
};

export const normalizeMission = (source: unknown): Mission => {
  const r = asRecord(source);
  const id = readString(r, 'id');
  const team = readArray(r?.['team']).map((a) => normalizeAssignment(a, id));
  const activeAssignments = team.filter(
    (assignment) =>
      assignment.status !== 'Revoked' &&
      assignment.responseStatus !== 'REPLACED' &&
      assignment.responseStatus !== 'CANCELLED',
  );
  const confirmedCount = activeAssignments.filter(
    (assignment) => assignment.responseStatus === 'ACCEPTED',
  ).length;
  const totalRequiredCount = activeAssignments.length;
  const allConfirmed = totalRequiredCount > 0 && confirmedCount >= totalRequiredCount;

  const rawStatus = readString(r, 'status');
  let status = normalizeMissionStatus(rawStatus);
  if (
    allConfirmed &&
    (status === 'Assigned' ||
      status === 'PendingAcceptance' ||
      rawStatus === 'Assigned' ||
      rawStatus === 'CONFIRMED')
  ) {
    status = 'Confirmed';
  }

  // Ưu tiên tên đầy đủ từ backend hoặc phân công Inspector để không rơi về email trên UI.
  const inspectorMemberName = activeAssignments
    .filter((assignment) => assignment.assignmentRole === 'INSPECTOR')
    .map((assignment) => (assignment.userFullName ?? '').trim())
    .find((name) => Boolean(name) && !name.includes('@'));
  const assignedToFullName =
    readFirstString(r, ['assignedToFullName', 'assignedToName', 'inspectorFullName']) ||
    inspectorMemberName ||
    '';
  const managerRecord = asRecord(r?.['manager']);
  const createdByFullName =
    readFirstString(r, [
      'createdByFullName',
      'createdByName',
      'managerFullName',
      'approvedByFullName',
    ]) || readFirstString(managerRecord, ['fullName', 'name']);
  const regionRecord = asRecord(r?.['region']) ?? asRecord(r?.['administrativeArea']);
  const regionName =
    readFirstString(r, ['regionName', 'administrativeAreaName']) ||
    readFirstString(regionRecord, ['name', 'regionName']);

  return {
    id,
    missionCode: readString(r, 'missionCode', id),
    title: readString(r, 'title'),
    routeData: readString(r, 'routeData'),
    assignedToUserId: readFirstString(r, ['assignedToUserId', 'inspectorId']),
    assignedToFullName: assignedToFullName || undefined,
    assignedToUsername:
      assignedToFullName ||
      readFirstString(r, ['assignedToUsername', 'assignedToEmail', 'inspectorEmail']),
    droneCode: readString(r, 'droneCode'),
    droneId: readFirstString(r, ['droneId', 'uavId']) || null,
    status,
    description: readString(r, 'description'),
    managerId: readString(r, 'managerId'),
    createdByFullName: createdByFullName || undefined,
    managerUsername:
      createdByFullName || readFirstString(r, ['managerUsername', 'managerEmail', 'createdBy']),
    createdAt: readString(r, 'createdAt'),
    updatedAt: readOptionalString(r, 'updatedAt'),
    scheduledStartAt: readFirstString(r, ['scheduledStartAt', 'plannedStart']) || null,
    plannedStart: readOptionalString(r, 'plannedStart'),
    plannedEnd: readOptionalString(r, 'plannedEnd'),
    actualStart: readOptionalString(r, 'actualStart'),
    actualCompleted: readOptionalString(r, 'actualCompleted'),
    regionId: optionalText(r, 'regionId'),
    regionName: regionName || undefined,
    missionType: optionalText(r, 'missionType'),
    triggerReason: readOptionalString(r, 'triggerReason'),
    boundaryWkt: readOptionalString(r, 'boundaryWkt'),
    confirmationDeadline: readOptionalString(r, 'confirmationDeadline'),
    managerInstructions: readOptionalString(r, 'managerInstructions'),
    priority: readString(r, 'priority').toUpperCase(),
    objective: normalizeObjective(r?.['objective']),
    priorityDefects: readArray(r?.['priorityDefects']).map(String),
    emergencyReason: readOptionalString(r, 'emergencyReason'),
    isImmediate: readBoolean(r, 'isImmediate'),
    checkInRadiusMeters: readOptionalNumber(r, 'checkInRadiusMeters'),
    startToleranceMinutes: readOptionalNumber(r, 'startToleranceMinutes'),
    inProgressOverdueHours: readOptionalNumber(r, 'inProgressOverdueHours'),
    isOverdue: typeof r?.['isOverdue'] === 'boolean' ? r['isOverdue'] : null,
    team,
    confirmedCount,
    totalRequiredCount,
    allConfirmed,
    confirmationProgress: `${confirmedCount}/${totalRequiredCount}`,
    communicationLogs: [],
    sourceAssessmentId:
      readFirstString(r, ['sourceAssessmentId', 'preMissionAssessmentId', 'assessmentId']) || null,
    sourceAssessmentCode:
      readFirstString(r, ['sourceAssessmentCode', 'preMissionAssessmentCode', 'assessmentCode']) ||
      null,
    targets: normalizeTargets(r?.['targets']),
  };
};

/**
 * Mã định danh thật của UAV mà drone có thể dùng làm `drone_id` khi publish MQTT: mã UAV (`code`),
 * số serial (`serialNumber`) và UID Flight Controller đang ghép (`activeFlightController.flightControllerUid`).
 * Bỏ trường rỗng và mã trùng nhau (không phân biệt hoa thường).
 */
export const normalizeDroneTelemetryIds = (source: unknown): string[] => {
  const uav = asRecord(source);
  const flightController = asRecord(uav?.['activeFlightController']);
  const candidates = [
    readString(uav, 'code'),
    readString(uav, 'serialNumber'),
    readString(flightController, 'flightControllerUid'),
  ];

  const ids: string[] = [];
  for (const candidate of candidates) {
    const id = candidate.trim();
    if (!id) continue;
    const alreadyAdded = ids.some((existing) => existing.toUpperCase() === id.toUpperCase());
    if (!alreadyAdded) ids.push(id);
  }
  return ids;
};

/** `DraftMissionDto`. Trường thiếu giữ rỗng/`null`, không tự điền giá trị mặc định. */
export const normalizeDraftMission = (source: unknown): DraftMission => {
  const r = asRecord(source);
  const personnel = readArray(r?.['personnel']).map((item) => {
    const p = asRecord(item);
    return {
      userId: readString(p, 'userId'),
      role: readString(p, 'role').toUpperCase(),
      isRequired: p?.['isRequired'] !== false,
    };
  });
  return {
    missionId: readString(r, 'missionId'),
    missionCode: readString(r, 'missionCode'),
    assessmentId: readString(r, 'assessmentId'),
    title: readString(r, 'title'),
    description: readOptionalString(r, 'description'),
    personnel: personnel.filter((p) => Boolean(p.userId)),
    droneIds: readArray(r?.['droneIds']).map(String).filter(Boolean),
    priority: readString(r, 'priority').toUpperCase(),
    objective: normalizeObjective(r?.['objective']),
    priorityDefects: readArray(r?.['priorityDefects']).map(String),
    emergencyReason: readOptionalString(r, 'emergencyReason'),
    isImmediate: readBoolean(r, 'isImmediate'),
    confirmationDeadline: readOptionalString(r, 'confirmationDeadline'),
    managerInstructions: readOptionalString(r, 'managerInstructions'),
  };
};

/** `ListMissions` trả `{ items, pagination: { page, pageSize, totalItems, totalPages } }`. */
export const normalizePage = (source: unknown, filters: MissionFilters): MissionPage => {
  const r = asRecord(source);
  const pagination = asRecord(r?.['pagination']);
  const items = itemsValue(source).map(normalizeMission);
  const totalCount =
    readFirstNumber(pagination, ['totalItems', 'totalCount'], -1) >= 0
      ? readFirstNumber(pagination, ['totalItems', 'totalCount'])
      : readFirstNumber(r, ['totalCount', 'totalItems'], items.length);
  const pageSize = readNumber(pagination, 'pageSize', filters.pageSize);
  const fallbackPages = Math.max(1, Math.ceil(totalCount / pageSize));
  const totalPages =
    readOptionalNumber(pagination, 'totalPages') ??
    readOptionalNumber(r, 'totalPages') ??
    fallbackPages;

  return {
    items,
    page: readNumber(pagination, 'page', filters.page),
    pageSize,
    totalCount,
    totalPages,
  };
};

export const itemsValue = (source: unknown): unknown[] =>
  Array.isArray(source) ? source : readArray(asRecord(source)?.['items']);

function readInspectionItems(source: unknown): unknown[] {
  const items = Array.isArray(source) ? source : asRecord(source)?.['items'];
  if (!Array.isArray(items)) throw new Error('Máy chủ thiếu danh sách tệp hoặc kết quả khảo sát.');
  return items;
}

const VIDEO_URL_RE = /\.(mp4|mov|avi|webm|mkv)(\?|$)/i;

/** Origin của một URL tuyệt đối hoặc tương đối (theo trang); `null` nếu không đọc được. */
function originOf(url: string, pageOrigin: string): string | null {
  try {
    return new URL(url, pageOrigin).origin;
  } catch {
    return null;
  }
}

/**
 * Chỉ nhận URL tệp từ nguồn của hệ thống: đường dẫn gốc `/...` (không phải `//host`), hoặc URL http(s) có
 * origin là trang, API (`apiBaseUrl`) hay kho media đã cấu hình (`trustedMediaOrigins`, MinIO của hệ thống).
 * URL khác trả `null` để không tải ảnh/video khảo sát từ nguồn lạ.
 */
export function trustedMediaUrl(
  raw: string | null | undefined,
  trustedOrigins: readonly string[] = environment.trustedMediaOrigins,
): string | null {
  const url = (raw ?? '').trim();
  if (!url) return null;
  if (url.startsWith('/')) return url.startsWith('//') ? null : url;
  if (!/^https?:\/\//i.test(url)) return null;

  const pageOrigin = globalThis.location?.origin;
  if (!pageOrigin) return null;
  const allowedOrigins = new Set<string>([pageOrigin]);
  const apiOrigin = originOf(environment.apiBaseUrl, pageOrigin);
  if (apiOrigin) allowedOrigins.add(apiOrigin);
  for (const origin of trustedOrigins) {
    const normalized = originOf(origin, pageOrigin);
    if (normalized) allowedOrigins.add(normalized);
  }

  const fileOrigin = originOf(url, pageOrigin);
  return fileOrigin && allowedOrigins.has(fileOrigin) ? url : null;
}

/** Một dòng `InspectionReportDto`. Không tự điền giá trị khi BE thiếu trường. */
function normalizeSavedMedia(
  media: Record<string, unknown> | null,
  id: string,
  validationStatus: string,
): MissionSavedMedia {
  const mediaType = (readOptionalString(media, 'mediaType') ?? '').trim().toLowerCase();
  let kind: MissionSavedMedia['kind'] = null;
  if (mediaType === 'image') kind = 'image';
  if (mediaType === 'video') kind = 'video';

  return {
    id,
    kind,
    fileUrl: trustedMediaUrl(readOptionalString(media, 'fileUrl')),
    validationStatus,
    capturedAt: readOptionalString(media, 'capturedAt'),
    createdAt: readOptionalString(media, 'createdAt'),
    detectedCount: readArray(media?.['detectedAnomalies']).length,
  };
}

/** Tệp tải lên gần nhất lên đầu; tệp thiếu thời gian tải lên xếp cuối. */
function compareSavedMediaNewestFirst(a: MissionSavedMedia, b: MissionSavedMedia): number {
  const timeA = a.createdAt ? Date.parse(a.createdAt) : Number.NaN;
  const timeB = b.createdAt ? Date.parse(b.createdAt) : Number.NaN;
  const hasA = Number.isFinite(timeA);
  const hasB = Number.isFinite(timeB);
  if (hasA && hasB) return timeB - timeA;
  if (hasA) return -1;
  if (hasB) return 1;
  return 0;
}

export function normalizeBackendDetection(raw: unknown): MissionBackendDetection {
  const r = asRecord(raw);
  const box = asRecord(r?.['boundingBox']);
  const boxWidth = box ? readNumber(box, 'width') : 0;
  const boxHeight = box ? readNumber(box, 'height') : 0;
  const boundingBox =
    box && boxWidth > 0 && boxHeight > 0
      ? { x: readNumber(box, 'x'), y: readNumber(box, 'y'), width: boxWidth, height: boxHeight }
      : undefined;
  const coords = parseGpsCoordinates(
    r?.['gps'] ?? r?.['coordinates'] ?? r?.['location'],
    r?.['latitude'] ?? r?.['captureLatitude'] ?? r?.['lat'],
    r?.['longitude'] ?? r?.['captureLongitude'] ?? r?.['lng'],
  );
  const rawFrameOrImage =
    optionalText(r, 'frameImageUrl') ??
    optionalText(r, 'frameUrl') ??
    optionalText(r, 'imageUrl') ??
    optionalText(r, 'thumbnailUrl');
  const imageUrl =
    rawFrameOrImage && !VIDEO_URL_RE.test(rawFrameOrImage) ? rawFrameOrImage : undefined;

  return {
    id: readString(r, 'id'),
    missionId: readString(r, 'missionId'),
    mediaId: optionalText(r, 'mediaId'),
    towerId: optionalText(r, 'towerId'),
    tower: optionalText(r, 'tower'),
    gps: formatGpsPair(coords) || undefined,
    latitude: coords?.lat ?? null,
    longitude: coords?.lng ?? null,
    title: readString(r, 'title'),
    categoryCode: optionalText(r, 'categoryCode'),
    severityWeight: optionalNum(r, 'severityWeight'),
    isEmergency: readBoolean(r, 'isEmergency'),
    status: readString(r, 'status'),
    boundingBox,
    timestampSeconds: readOptionalNumber(r, 'timestampSeconds'),
    timestampLabel: optionalText(r, 'timestampLabel'),
    frameIndex: readOptionalNumber(r, 'frameIndex'),
    imageUrl,
    sourceUrl: optionalText(r, 'sourceUrl'),
    description: humanReviewNote(optionalText(r, 'description')) || undefined,
    detectedAt: optionalText(r, 'detectedAt'),
    reviewedByUserId: readOptionalString(r, 'reviewedByUserId'),
    reviewedAt: readOptionalString(r, 'reviewedAt'),
    reviewNotes: humanReviewNote(readOptionalString(r, 'reviewNotes')) || null,
  };
}

export function normalizeBackendMaintenanceTask(raw: unknown): MissionBackendMaintenanceTask {
  const r = asRecord(raw);
  return {
    id: readString(r, 'id'),
    missionId: readString(r, 'missionId'),
    detectionId: optionalText(r, 'detectionId'),
    title: readString(r, 'title'),
    priority: readString(r, 'priority'),
    towerCode: optionalText(r, 'towerCode'),
    defectDescription: optionalText(r, 'defectDescription'),
    suggestedAction: optionalText(r, 'suggestedAction'),
    status: readString(r, 'status'),
    assignedTeam: optionalText(r, 'assignedTeam'),
    createdAt: optionalText(r, 'createdAt'),
  };
}

export function normalizeBackendActivity(raw: unknown): MissionBackendActivity {
  const r = asRecord(raw);
  return {
    id: readString(r, 'id'),
    missionId: readString(r, 'missionId'),
    senderUserId: optionalText(r, 'senderUserId'),
    senderName: readString(r, 'senderName'),
    senderRole: readString(r, 'senderRole'),
    content: readString(r, 'content'),
    timestamp: readString(r, 'timestamp'),
  };
}
