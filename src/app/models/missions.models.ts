import { BaseAuditableEntity } from './api.models';
import { statusLabel } from '../shared/status/status';

export type MissionPriority = 'NORMAL' | 'HIGH' | 'EMERGENCY' | string;

export type InspectionObjective =
  | 'PERIODIC_INSPECTION'
  | 'TARGETED_REINSPECTION'
  | 'INCIDENT_FOLLOW_UP'
  | 'EMERGENCY_INSPECTION'
  | string;

export const PRIORITY_DEFECT_CATEGORIES = [
  { key: 'Insulator', label: 'Khuyết tật cách điện (Insulator defects)' },
  { key: 'Conductor', label: 'Khuyết tật dây dẫn (Conductor defects)' },
  { key: 'SurgeArrester', label: 'Chống sét van (Surge arrester defects)' },
  { key: 'ForeignObject', label: 'Tổ chim / Dị vật (Foreign objects)' },
  { key: 'TowerCorrosion', label: 'Ăn mòn cột (Tower corrosion)' },
  { key: 'Other', label: 'Khác (Other)' },
] as const;

/** Trạng thái nhiệm vụ theo Mission State Machine doc. */
export type MissionStatus =
  | 'Draft'
  | 'PendingAcceptance'
  | 'Postponed'
  | 'Confirmed'
  | 'Ready'
  | 'InProgress'
  | 'Suspended'
  | 'Completed'
  | 'Cancelled'
  | string;

export const MISSION_STATUSES: readonly MissionStatus[] = [
  'Draft',
  'PendingAcceptance',
  'Postponed',
  'Confirmed',
  'Ready',
  'InProgress',
  'Suspended',
  'Completed',
  'Cancelled',
];

export function missionStatusLabel(status: string | null | undefined): string {
  const normalized = normalizeMissionStatus(status);
  // Trạng thái Completed trên màn hình Mission là "Hoàn thành", tách biệt với "Đã tạo nhiệm vụ" ở Pre-Mission.
  if (normalized === 'Completed') return 'Hoàn thành';
  return statusLabel(normalized);
}

/**
 * Chuẩn hóa trạng thái nhiệm vụ theo 9 state chuẩn của Mission State Machine doc.
 */
export function normalizeMissionStatus(status: string | null | undefined): MissionStatus {
  const raw = String(status ?? '').trim();
  if (!raw) return '';
  const key = raw.replace(/[\s_-]/g, '').toUpperCase();
  switch (key) {
    case 'DRAFT':
    case 'PENDING':
      return 'Draft';
    case 'PENDINGACCEPTANCE':
    case 'PENDINGCONFIRMATION':
      return 'PendingAcceptance';
    case 'POSTPONED':
      return 'Postponed';
    case 'CONFIRMED':
    case 'ASSIGNED':
      return 'Confirmed';
    case 'PREPARING':
    case 'READY':
      return 'Ready';
    case 'INPROGRESS':
    case 'EXECUTING':
    case 'STARTED':
      return 'InProgress';
    case 'SUSPENDED':
      return 'Suspended';
    case 'COMPLETED':
      return 'Completed';
    case 'CANCELLED':
    case 'CANCELED':
    case 'ABORTED':
      return 'Cancelled';
    default:
      return raw;
  }
}

/** Ánh xạ mục tiêu kiểm tra từ backend (`PeriodicInspection`) sang mã FE (`PERIODIC_INSPECTION`). */
export function normalizeObjective(value: unknown): InspectionObjective {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  const key = raw.replace(/[\s_-]/g, '').toUpperCase();
  if (key.includes('TARGETED') || key.includes('REINSPECTION')) return 'TARGETED_REINSPECTION';
  if (key.includes('INCIDENT') || key.includes('FOLLOWUP')) return 'INCIDENT_FOLLOW_UP';
  if (key.includes('EMERGENCY')) return 'EMERGENCY_INSPECTION';
  if (key.includes('PERIODIC')) return 'PERIODIC_INSPECTION';
  return raw;
}

export interface MissionCommunicationLog {
  readonly id: string;
  readonly senderId: string;
  readonly senderName: string;
  readonly senderRole: 'MANAGER' | 'INSPECTOR' | 'ANALYST' | 'TECHNICIAN' | 'SYSTEM';
  readonly type:
    | 'DISPATCH'
    | 'CONFIRM'
    | 'POSTPONE'
    | 'SUSPEND'
    | 'RESUME'
    | 'CANCEL'
    | 'REMINDER'
    | 'MESSAGE'
    | 'START'
    | 'COMPLETE';
  readonly content: string;
  readonly timestamp: string;
  readonly metadata?: Record<string, unknown>;
}

/** Vai trò phân công trong nhiệm vụ (`assignmentRole`). */
export type MissionOperationalRole =
  | 'INSPECTOR'
  | 'ANALYST'
  | 'TECHNICIAN'
  | 'PILOT'
  | 'CO_PILOT'
  | 'OBSERVER'
  | string;

export type AssignmentResponseStatus =
  | 'PENDING'
  | 'ACCEPTED'
  | 'POSTPONED'
  | 'REPLACED'
  | 'CANCELLED'
  | string;

/** `GET /missions/{id}/assignments` (`MissionAssignmentsOverviewDto`). */
export interface MissionAssignmentsOverview {
  readonly missionId: string;
  readonly totalRequiredCount: number;
  readonly confirmedCount: number;
  readonly allConfirmed: boolean;
  readonly confirmationDeadline?: string | null;
  readonly assignments: readonly MissionAssignment[];
}

/**
 * Một tệp ảnh/video đã lưu của nhiệm vụ (`InspectionReportDto` của `GET /inspections/mission/{id}`).
 * Trường BE không trả hoặc không hợp lệ để `null`.
 */
export interface MissionSavedMedia {
  readonly id: string;
  readonly kind: 'image' | 'video' | null;
  /** Chỉ giữ URL từ trang, API hoặc kho media đã cấu hình (`trustedMediaOrigins`); URL lạ để `null`. */
  readonly fileUrl: string | null;
  /** `validationStatus` viết thường: `pending`, `pendingreview`, `confirmed`, `rejected`... */
  readonly validationStatus: string;
  readonly capturedAt: string | null;
  readonly createdAt: string | null;
  readonly detectedCount: number;
}

/** `GET /inspections/mission/{id}`: trạng thái từng tệp và danh sách tệp đã lưu (mới nhất trước). */
export interface MissionMediaReviewSnapshot {
  readonly statuses: ReadonlyMap<string, string>;
  readonly hasIncompleteRows: boolean;
  readonly files: readonly MissionSavedMedia[];
}

export interface MissionBackendDetection extends BaseAuditableEntity {
  readonly id: string;
  readonly missionId: string;
  readonly mediaId?: string;
  readonly title: string;
  readonly categoryCode?: string;
  readonly severityWeight?: number;
  readonly isEmergency?: boolean;
  readonly status: 'Pending' | 'Approved' | 'Rejected' | string;
  readonly boundingBox?: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  readonly timestampSeconds?: number | null;
  readonly timestampLabel?: string;
  readonly frameIndex?: number | null;
  readonly imageUrl?: string;
  readonly sourceUrl?: string;
  readonly towerId?: string;
  readonly tower?: string;
  readonly gps?: string;
  readonly latitude?: number | null;
  readonly longitude?: number | null;
  readonly description?: string;
  readonly detectedAt?: string;
  readonly reviewedByUserId?: string | null;
  readonly reviewedAt?: string | null;
  readonly reviewNotes?: string | null;
  readonly createdBy?: string | null;
  readonly updatedBy?: string | null;
  readonly createdAt?: string | null;
  readonly updatedAt?: string | null;
}

/** `GET /missions/{id}/maintenance-tasks` (`MissionMaintenanceTaskDto`). */
export interface MissionBackendMaintenanceTask extends BaseAuditableEntity {
  readonly id: string;
  readonly missionId: string;
  readonly detectionId?: string;
  readonly title: string;
  readonly priority: 'Urgent' | 'High' | 'Medium' | 'Low' | string;
  readonly towerCode?: string;
  readonly defectDescription?: string;
  readonly suggestedAction?: string;
  readonly status: 'Pending' | 'Approved' | 'InProgress' | 'Completed' | string;
  readonly assignedTeam?: string;
  readonly createdAt?: string;
  readonly createdBy?: string | null;
  readonly updatedBy?: string | null;
  readonly updatedAt?: string | null;
}

/** `GET /missions/{id}/activities` (`MissionActivityDto`). */
export interface MissionBackendActivity {
  readonly id: string;
  readonly missionId: string;
  readonly senderUserId?: string;
  readonly senderName: string;
  readonly senderRole: 'MANAGER' | 'INSPECTOR' | 'ANALYST' | 'TECHNICIAN' | 'SYSTEM' | string;
  readonly content: string;
  readonly timestamp: string;
}

export interface MissionAssignment extends BaseAuditableEntity {
  readonly id: string;
  readonly missionId?: string;
  readonly userId: string;
  readonly userName: string;
  readonly userFullName?: string;
  readonly assignmentRole: MissionOperationalRole;
  readonly status: string; // 'Active' | 'Unavailable' | 'Revoked' | string
  readonly responseStatus?: AssignmentResponseStatus;
  readonly isRequired?: boolean;
  readonly assignedAt?: string;
  readonly respondedAt?: string | null;
  readonly responseReason?: string | null;
  readonly checkedInAt?: string | null;
  readonly createdBy?: string | null;
  readonly updatedBy?: string | null;
  readonly createdAt?: string | null;
  readonly updatedAt?: string | null;
}

/** Cột điện thuộc phạm vi nhiệm vụ (`MissionTargetDto`). */
export interface MissionTarget extends BaseAuditableEntity {
  readonly id: string;
  readonly towerId: string;
  readonly towerCode: string;
  readonly sequence: number | null;
  readonly inspectionStatus: string;
  readonly latitude?: number;
  readonly longitude?: number;
  readonly regionId?: string;
  readonly createdBy?: string | null;
  readonly updatedBy?: string | null;
  readonly createdAt?: string | null;
  readonly updatedAt?: string | null;
}

/** `GET /missions/{id}` (`MissionDto`). */
export interface Mission extends BaseAuditableEntity {
  readonly id: string;
  readonly missionCode: string;
  readonly title: string;
  readonly routeData: string;
  readonly assignedToUserId: string;
  readonly assignedToFullName?: string;
  readonly assignedToUsername: string;
  readonly droneCode: string;
  readonly droneId?: string | null;
  readonly status: MissionStatus;
  readonly description: string;
  readonly managerId: string;
  readonly createdByFullName?: string;
  readonly managerUsername: string;
  readonly createdAt: string;
  readonly updatedAt: string | null;
  readonly createdBy?: string | null;
  readonly updatedBy?: string | null;
  readonly targets: readonly MissionTarget[];
  readonly sourceAssessmentId?: string | null;
  readonly sourceAssessmentCode?: string | null;
  readonly scheduledStartAt?: string | null;
  readonly regionId?: string;
  readonly regionName?: string;
  readonly missionType?: string;
  readonly triggerReason?: string | null;
  readonly plannedStart?: string | null;
  readonly plannedEnd?: string | null;
  readonly actualStart?: string | null;
  readonly actualCompleted?: string | null;
  readonly boundaryWkt?: string | null;
  readonly team?: readonly MissionAssignment[];
  readonly confirmationDeadline?: string | null;
  readonly managerInstructions?: string | null;
  readonly postponeReason?: string | null;
  readonly suspendedReason?: string | null;
  readonly cancellationReason?: string | null;
  readonly priority?: MissionPriority;
  readonly objective?: InspectionObjective;
  readonly priorityDefects?: readonly string[];
  readonly emergencyReason?: string | null;
  readonly isImmediate?: boolean;
  readonly communicationLogs?: readonly MissionCommunicationLog[];
  // Tiến độ xác nhận của các thành viên
  readonly confirmedAt?: string | null;
  readonly confirmedCount?: number;
  readonly totalRequiredCount?: number;
  readonly confirmationProgress?: number | string;
  readonly allConfirmed?: boolean;
  readonly pendingRoles?: readonly string[];
  readonly requiresReassignment?: boolean;
  // Ngưỡng động từ SystemSettings, chỉ có khi BE trả về; thiếu thì FE không tự bịa giá trị.
  readonly checkInRadiusMeters?: number | null;
  readonly startToleranceMinutes?: number | null;
  readonly inProgressOverdueHours?: number | null;
  readonly isOverdue?: boolean | null;
}

export interface MissionPage {
  readonly items: readonly Mission[];
  readonly page: number;
  readonly pageSize: number;
  readonly totalCount: number;
  readonly totalPages: number;
}

/** Nhân sự được phân công khi tạo nhiệm vụ từ hồ sơ đánh giá (`MissionPersonnelAssignmentRequest`). */
export interface MissionPersonnelAssignment {
  readonly userId: string;
  readonly role: MissionOperationalRole;
  readonly isRequired: boolean;
}

/**
 * Body của `POST /pre-mission-assessments/{id}/create-mission` (`CreateMissionFromAssessmentRequest`).
 * Đây là cách duy nhất để tạo nhiệm vụ: `POST /missions` đã bị gỡ.
 */
export interface CreateMissionFromAssessmentRequest {
  readonly assessmentId: string;
  readonly title: string;
  readonly description?: string | null;
  readonly personnel: readonly MissionPersonnelAssignment[];
  readonly droneIds: readonly string[];
  readonly priority: MissionPriority;
  readonly objective: InspectionObjective;
  readonly priorityDefects?: readonly string[] | null;
  readonly emergencyReason?: string | null;
  readonly isImmediate: boolean;
  readonly idempotencyKey?: string | null;
  /**
   * Hạn chót để thành viên xác nhận (ISO-8601 UTC có `Z`). Phải ở tương lai và không sau `plannedStart`;
   * bỏ trống thì backend dùng `now + 24h` (tối đa bằng `plannedStart`).
   */
  readonly confirmationDeadline?: string | null;
  /** Chỉ thị của quản lý, gửi kèm thông báo `MISSION_DISPATCH` (tối đa 2.000 ký tự). */
  readonly managerInstructions?: string | null;
  /**
   * Khi `true`, BE lưu nhiệm vụ ở `Draft`: được phép thiếu người/UAV, chưa khóa lịch, hồ sơ vẫn READY, chưa báo ai.
   * Gửi xác nhận sau qua `POST /missions/{id}/dispatch`.
   */
  readonly saveAsDraft?: boolean;
}

/** Body của `PUT /missions/{id}/draft`: cùng trường như lúc tạo, trừ hồ sơ (nháp luôn gắn hồ sơ đã chọn). */
export interface UpdateDraftMissionRequest {
  readonly title: string;
  readonly description?: string | null;
  readonly personnel: readonly MissionPersonnelAssignment[];
  readonly droneIds: readonly string[];
  readonly priority: MissionPriority;
  readonly objective: InspectionObjective;
  readonly priorityDefects?: readonly string[] | null;
  readonly emergencyReason?: string | null;
  readonly isImmediate: boolean;
  readonly confirmationDeadline?: string | null;
  readonly managerInstructions?: string | null;
}

/** Nội dung nhiệm vụ nháp (`GET /missions/{id}/draft`, `DraftMissionDto`) để mở lại form sửa. */
export interface DraftMission {
  readonly missionId: string;
  readonly missionCode: string;
  readonly assessmentId: string;
  readonly title: string;
  readonly description: string | null;
  readonly personnel: readonly MissionPersonnelAssignment[];
  /** UAV chính đứng đầu danh sách. */
  readonly droneIds: readonly string[];
  readonly priority: MissionPriority;
  readonly objective: InspectionObjective;
  readonly priorityDefects: readonly string[];
  readonly emergencyReason: string | null;
  readonly isImmediate: boolean;
  readonly confirmationDeadline: string | null;
  readonly managerInstructions: string | null;
}

/** Nhiệm vụ vừa tạo (backend trả về thực thể nhiệm vụ). */
export interface CreatedMission {
  readonly id: string;
  readonly missionCode: string;
  readonly title: string;
  readonly status: string;
}

/** Body của `PUT /missions/{id}/towers`. */
export interface MissionTowersRequest {
  readonly boundaryWkt: string;
  readonly towerIds: readonly string[];
}

/** Body của `POST /missions/{id}/incidents` (`SubmitIncidentReportRequest`). Sự cố không có tệp đính kèm. */
export interface SubmitIncidentReportRequest {
  readonly incidentType: string;
  readonly severity: string;
  readonly description: string;
  readonly towerId?: string | null;
}

/** `IncidentReportDto`. */
export interface IncidentReport {
  readonly id: string;
  readonly missionId: string;
  readonly reportedBy: string;
  readonly reporterName: string;
  readonly towerId?: string | null;
  readonly incidentType: string;
  readonly severity: string;
  readonly description: string;
  readonly status: string;
  readonly reportedAt: string;
}

/** Body của `POST /missions/{id}/flight-log` (`UploadFlightLogRequest`). */
export interface UploadFlightLogRequest {
  readonly gpsTrack: string;
  readonly minBatteryRecorded: number;
  readonly maxAltitudeM: number;
  readonly flightDurationSeconds: number;
  readonly connectionStatus: string;
}

/** `MissionFlightLogDto`. */
export interface MissionFlightLog {
  readonly id: string;
  readonly missionId: string;
  readonly gpsTrack: string;
  readonly minBatteryRecorded: number;
  readonly maxAltitudeM: number;
  readonly flightDurationSeconds: number;
  readonly connectionStatus: string;
  readonly recordedAt: string;
}

/** Metadata gửi kèm `POST /missions/{id}/media`. Bỏ trống `towerId` = video quét hành lang. */
export interface MissionMediaUploadMeta {
  readonly towerId?: string | null;
  readonly capturedAt?: string;
  readonly latitude?: number;
  readonly longitude?: number;
}

export interface UpdateMissionPriorityRequest {
  readonly priority: MissionPriority;
  readonly objective?: InspectionObjective;
  readonly priorityDefects?: readonly string[];
  readonly emergencyReason?: string;
}
