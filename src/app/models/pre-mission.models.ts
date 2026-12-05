import { BaseAuditableEntity } from './api.models';

/**
 * Trạng thái hồ sơ đánh giá tiền khả thi theo State Machine doc:
 * Evaluating, Ready, NotReady, Completed, Cancelled, Expired.
 */
export type AssessmentStatus =
  | 'Evaluating'
  | 'Ready'
  | 'NotReady'
  | 'Completed'
  | 'Cancelled'
  | 'Expired'
  | string;

export const ASSESSMENT_STATUSES: readonly AssessmentStatus[] = [
  'Evaluating',
  'Ready',
  'NotReady',
  'Completed',
  'Cancelled',
  'Expired',
];

/** Kết quả một trụ cột đánh giá (`AssessmentCheckResultDto`): `PASS` hoặc `FAIL`. */
export interface ReadinessCheck {
  readonly status: 'PASS' | 'FAIL' | string;
  readonly reason?: string | null;
  readonly evaluatedAt?: string | null;
}

export interface SiteCheckItem {
  readonly code: string;
  readonly name: string;
  readonly status: 'PASS' | 'WARNING' | 'FAIL';
  readonly details: string;
  readonly severity?: 'low' | 'medium' | 'high';
}

/** Vai trò vận hành chuẩn hóa từ `PreMissionAssessmentPersonnelDto.role`. */
export type OperationalRole = 'INSPECTOR' | 'ANALYST' | 'TECHNICIAN' | string;

/** Ứng viên nhân sự (`PreMissionAssessmentPersonnelDto`). `id` là `userId`. */
export interface PersonnelCandidate {
  readonly id: string;
  readonly candidateId: string;
  readonly name: string;
  readonly role: OperationalRole;
  /** Vai trò gốc backend trả về (`Inspector`, `Analyst`, `Technician`, `MaintenanceTechnician`...). */
  readonly rawRole: string;
  readonly isEligible: boolean;
  /** `Unknown` | `Eligible` | `Ineligible` | `RequiresInspection`. */
  readonly eligibilityStatus: string;
  /** `Unknown` | `Available` | `Conflict` | `Unavailable`. */
  readonly availabilityStatus: string;
  readonly reasonCode?: string | null;
  readonly regionName?: string | null;
  readonly findings: string;
}

export type UavSuitability = 'SUITABLE' | 'SUITABLE_WITH_SPLIT' | 'UNSUITABLE' | string;

/** Ứng viên drone (`PreMissionAssessmentDroneDto`). `id` là `droneId`. */
export interface UavCandidate {
  readonly id: string;
  readonly regionId?: string | null;
  readonly candidateId: string;
  readonly code: string;
  readonly model: string;
  readonly isEligible: boolean;
  /**
   * Sẵn sàng vận hành trong khung giờ của hồ sơ: `Available` | `Unavailable` (backend gộp trạng thái UAV và
   * trùng lịch). Dữ liệu cũ có thể trả `Reserved` | `InUse` | `Maintenance` | `Lost`.
   */
  readonly operationalStatus: string;
  /** `Unknown` | `Healthy` | `Warning` | `Critical`. */
  readonly technicalHealth: string;
  readonly technicalInspectionId?: string | null;
  /**
   * Lý do không đủ điều kiện, theo thứ tự ưu tiên của backend: `DRONE_NOT_AVAILABLE` → `SCHEDULE_CONFLICT` →
   * `TECHNICAL_HEALTH_CRITICAL` / `NO_VALID_TECHNICAL_INSPECTION` / `TECHNICAL_HEALTH_DEGRADED` →
   * `SCOPE_EXCEEDS_CAPABILITY`.
   */
  readonly reasonCode?: string | null;
  readonly batteryLevel: number | null;
  /** Chỉ mô tả phạm vi so với năng lực bay; không còn phản ánh sức khỏe hay tình trạng sẵn sàng. */
  readonly suitability?: UavSuitability | null;
  readonly estimatedFlightsNeeded?: number | null;
  /** Quãng đường tối đa của MỘT chuyến bay (km). */
  readonly coverageDistanceKm?: number | null;
  readonly suitabilityReason?: string | null;
  /** Sẵn sàng vận hành (`isAvailable` nếu backend trả về, ngược lại suy ra từ `operationalStatus`/`reasonCode`). */
  readonly isAvailable?: boolean;
  /** Kết quả kỹ thuật BR-22 (`technicalEligibilityStatus` nếu có, ngược lại suy ra từ `reasonCode`). */
  readonly technicalEligibility?: UavTechnicalEligibility;
  /** Trạng thái sẵn sàng kế thừa từ Chi tiết Drone (`Ready` | `MaintenanceRequired`). */
  readonly readiness?: 'Ready' | 'MaintenanceRequired';
}

/** Drone hiển thị để chọn trên màn tạo Pre-Mission (chỉ cho chọn `Ready`). */
export interface SelectablePreMissionDrone {
  readonly id: string;
  /** Vùng được gán của UAV; bắt buộc khớp hồ sơ MF01 theo BRL-01. */
  readonly regionId: string;
  readonly code: string;
  readonly name: string;
  readonly model: string;
  readonly readiness: 'Ready' | 'MaintenanceRequired';
  readonly operationalStatus: string;
  readonly technicalHealth: string;
}

/** `ELIGIBLE`: có biên bản còn hạn tại giờ bay; `REQUIRES_INSPECTION`: chưa có/đã hết hạn; `UNKNOWN`: không xác định. */
export type UavTechnicalEligibility =
  | 'ELIGIBLE'
  | 'REQUIRES_INSPECTION'
  | 'CRITICAL'
  | 'DEGRADED'
  | 'UNKNOWN';

/** Cột trong phạm vi hồ sơ (`PreMissionAssessmentTowerDto`). */
export interface AssessmentTower {
  readonly id: string;
  readonly towerId: string;
  readonly sequence: number;
  readonly towerCode?: string | null;
  readonly poleType?: string | null;
}

export interface TechnicalMetric {
  readonly subsystem: string;
  readonly metric: string;
  readonly value: string | number;
  readonly unit?: string | null;
  readonly required?: boolean | null;
  readonly severity?: string | null;
  readonly passed?: boolean | null;
}

export interface SubsystemHealth {
  readonly id: string;
  readonly name: string;
  readonly status: 'HEALTHY' | 'WARNING' | 'CRITICAL' | 'UNKNOWN';
  readonly description?: string;
}

/** Biên bản kiểm định kỹ thuật (`DroneTechnicalInspectionDto`) đã chuẩn hóa cho giao diện. */
export interface DroneTechnicalInspectionResult {
  readonly id: string;
  readonly droneId: string;
  /** `Pending` | `InProgress` | `Passed` | `Failed` | `Incomplete`. */
  readonly status: string;
  readonly overallHealth: 'HEALTHY' | 'WARNING' | 'CRITICAL' | 'UNKNOWN' | string;
  readonly eligibility: 'ELIGIBLE' | 'NOT_ELIGIBLE';
  readonly technicianName?: string | null;
  readonly policyVersion?: string | null;
  readonly notes?: string | null;
  readonly inspectionSource?: string | null;
  readonly sourceVersion?: string | null;
  readonly inspectedAt: string;
  readonly validUntil?: string | null;
  readonly subsystems: readonly SubsystemHealth[];
  readonly metrics: readonly TechnicalMetric[];
}

/**
 * Dự báo thời tiết cho khung giờ bay do backend trả về. Mọi chỉ số thiếu đều là `null`
 * (không ép về 0) để UI hiển thị "—" và áp dụng Fail-Closed.
 */
export interface PreMissionWeatherForecast {
  readonly status: 'PASS' | 'FAIL' | 'UNAVAILABLE' | string;
  readonly isSafe: boolean | null;
  readonly reason?: string | null;
  readonly source?: string | null;
  readonly forecastForStart?: string | null;
  readonly forecastForEnd?: string | null;
  readonly evaluatedAt?: string | null;
  /** Thời điểm gió đạt đỉnh trong khung bay (không phải lúc hệ thống đánh giá). */
  readonly forecastTimeUtc?: string | null;
  readonly towerId?: string | null;
  readonly windSpeedMs: number | null;
  readonly windGustMs: number | null;
  readonly maxWindSpeedMs: number | null;
  readonly windDirectionDeg: number | null;
  readonly temperatureC: number | null;
  readonly humidityPercent: number | null;
  readonly precipitationMm: number | null;
  readonly weatherCode: number | null;
  readonly weatherDescription: string | null;
  readonly warningLevel: 'low' | 'medium' | 'high' | null;
  readonly referenceTowerCode?: string | null;
  readonly latitude: number | null;
  readonly longitude: number | null;
}

/** Hồ sơ đánh giá tiền khả thi (`PreMissionAssessmentDto`). */
export interface PreMissionAssessment extends BaseAuditableEntity {
  readonly id: string;
  readonly assessmentCode: string;
  readonly managerId: string;
  readonly regionId: string;
  readonly regionName: string;
  readonly plannedStart: string;
  readonly plannedEnd: string;
  readonly status: AssessmentStatus;
  readonly overallTechnicalHealth: string;
  readonly siteFeasibilityStatus: string;
  readonly validUntil?: string | null;
  readonly version: number;
  readonly findings: string;
  readonly inspectorCount?: number;
  readonly analystCount?: number;
  readonly technicianCount?: number;
  readonly maxDronesLimit?: number;
  readonly selectedDroneIds?: readonly string[];
  readonly evaluationPolicyVersion?: string | null;
  /** Nhiệm vụ đã tạo từ hồ sơ (`consumedByMissionId` / `completedMissionId`). */
  readonly completedMissionId?: string | null;
  readonly completedMissionCode?: string | null;
  readonly completedMissionTitle?: string | null;
  readonly createdByName?: string | null;
  readonly createdByRole?: string | null;
  readonly towers: readonly AssessmentTower[];
  readonly personnelCandidates: readonly PersonnelCandidate[];
  readonly uavCandidates: readonly UavCandidate[];
  readonly site: ReadinessCheck;
  readonly personnel: ReadinessCheck;
  readonly uav: ReadinessCheck;
  readonly technical: ReadinessCheck;
  /** Dự báo thời tiết từ backend; `null` khi backend chưa trả (Fail-Closed). */
  readonly weather?: PreMissionWeatherForecast | null;
  readonly createdAt: string;
  readonly updatedAt?: string | null;
  readonly createdBy?: string | null;
  readonly updatedBy?: string | null;
}

/** `GET /pre-mission-assessments/{id}/resource-readiness` (`ResourceReadinessDto`). */
export interface ResourceReadiness {
  readonly assessmentId: string;
  readonly status: AssessmentStatus;
  readonly siteFeasibilityStatus: string;
  readonly overallTechnicalHealth: string;
  readonly isReady: boolean;
  readonly personnelCandidates: readonly PersonnelCandidate[];
  readonly uavCandidates: readonly UavCandidate[];
  readonly evaluatedAt: string;
}

export interface AssessmentPage {
  readonly items: readonly PreMissionAssessment[];
  readonly page: number;
  readonly pageSize: number;
  readonly totalCount: number;
  readonly totalPages: number;
  /** False khi backend trả mảng thuần chưa rõ tổng số bản ghi. */
  readonly totalKnown?: boolean;
}

/** Bộ lọc `GET /pre-mission-assessments` (backend chỉ hỗ trợ `status`, `search`, `page`, `pageSize`). */
export interface AssessmentFilterOptions {
  page?: number;
  pageSize?: number;
  status?: string;
  search?: string;
}

/** Body của `POST /pre-mission-assessments` (`BE-REQ-101`). */
export interface AssessmentCreateRequest {
  readonly regionId: string;
  readonly plannedStart: string;
  readonly plannedEnd: string;
  readonly towerIds: readonly string[];
  readonly boundaryWkt?: string | null;
  readonly idempotencyKey?: string | null;
  readonly inspectorCount?: number;
  readonly analystCount?: number;
  readonly technicianCount?: number;
  readonly droneIds?: readonly string[];
  readonly requiredInspectors?: number;
  readonly requiredAnalysts?: number;
  readonly requiredTechnicians?: number;
  readonly maxDronesLimit?: number;
}

/** Body tùy chọn cho `POST /pre-mission-assessments/{id}/re-evaluate` (`BE-REQ-101`). */
export interface AssessmentReEvaluateRequest {
  readonly regionId?: string;
  readonly plannedStart?: string;
  readonly plannedEnd?: string;
  readonly towerIds?: readonly string[];
  readonly inspectorCount?: number;
  readonly analystCount?: number;
  readonly technicianCount?: number;
  readonly droneIds?: readonly string[];
  readonly maxDronesLimit?: number;
}

/** Khu vực chọn khi lập hồ sơ (`RegionDto`). */
export interface RegionOption {
  readonly id: string;
  readonly name: string;
}

/**
 * Cột điện chọn khi lập hồ sơ (`TowerDto` của `GET /towers`).
 * Cùng cấu trúc với `TowerSummary` sẽ có trong `assets.models.ts`.
 */
export interface AssessmentTowerOption {
  readonly id: string;
  readonly regionId: string;
  readonly regionName?: string | null;
  readonly towerCode: string;
  readonly poleType?: string | null;
  readonly address?: string | null;
  readonly latitude: number;
  readonly longitude: number;
}
