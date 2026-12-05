import { UserRole } from '../../../models/auth.models';
import { isValidCoordinate } from '../../../shared/gis/local-gis';
import { priorityLabel, roleLabelVietnamese, statusLabel } from '../../../shared/status/status';
import {
  Mission,
  MissionAssignment,
  MissionPriority,
  normalizeMissionStatus,
} from '../../../models/missions.models';
import {
  isAdminRole,
  isAnalystRole,
  isInspectorRole,
  isManagerRole,
  isTechnicianRole,
  roleFamily,
} from '../../../core/auth/roles';

/**
 * Role rules for the mission pages, kept in one place so the templates stay simple and the rules can be unit-tested.
 * They mirror the `[Authorize]` attributes on `MissionController` and the route guards in `app.routes.ts`.
 */
type RoleInput = UserRole | string | null | undefined;

export type MissionListScope = 'my' | 'all';
export type MissionTab = 'overview' | 'upload' | 'processing' | 'results' | 'towers' | 'maintenance' | 'activity';

export interface MissionLink {
  readonly commands: readonly string[];
  readonly queryParams?: Readonly<Record<string, string>>;
}

/** Only SystemAdmin and Manager can browse missions outside their assignments. */
export const canViewAllMissions = isManagerRole;

/** Remind, suspend, resume, cancel, reassign, priority, drone and scope endpoints: SystemAdmin and Manager. */
export const canManageMission = (role: RoleInput): boolean => isManagerRole(role);

/** Start/complete flight, media, flight log, incidents, communications: SystemAdmin, Manager and Inspector. */
export const canOperateFlight = (role: RoleInput): boolean => isManagerRole(role) || isInspectorRole(role);

/** `POST /missions/{id}/media` mở cho SystemAdmin, Manager, Inspector và Analyst thuộc nhiệm vụ. */
export const canUploadMissionMedia = (role: RoleInput): boolean =>
  isManagerRole(role) || isInspectorRole(role) || isAnalystRole(role);

/** SystemAdmin and an assigned Analyst can change the review decision. */
export const canReviewDetections = (role: RoleInput): boolean => isAdminRole(role) || isAnalystRole(role);

/** `GET /pre-mission-assessments/{id}` is not open to Analyst. */
export const canOpenPreMissionAssessment = (role: RoleInput): boolean =>
  isManagerRole(role) || isInspectorRole(role) || isTechnicianRole(role);

/** Route `/maintenance/:id` mở xem cho mọi vai trò hợp lệ (chỉ Admin/Manager/Technician có thao tác ghi). */
export const canOpenMaintenanceTicket = (role: RoleInput): boolean => Boolean((role ?? '').toString().trim());

/** `GET /users` is SystemAdmin only; `GET /users/assignable` is SystemAdmin and Manager. */
export const userDirectorySource = (role: RoleInput): 'all' | 'assignable' | 'none' => {
  if (isAdminRole(role)) return 'all';
  if (isManagerRole(role)) return 'assignable';
  return 'none';
};

/** The signed-in user's assignment on a mission (active or postponed; not replaced/cancelled). */
export const findMyAssignment = (mission: Mission | null | undefined, userId: string | null | undefined): MissionAssignment | null => {
  if (!mission?.team?.length || !userId) return null;
  return (
    mission.team.find(
      (a) => a.userId === userId && a.status !== 'Revoked' && a.responseStatus !== 'REPLACED' && a.responseStatus !== 'CANCELLED',
    ) ?? null
  );
};

export const canViewMission = (mission: Mission, role: RoleInput, userId: string | null | undefined): boolean =>
  canViewAllMissions(role) || Boolean(findMyAssignment(mission, userId));

/** Trả về true nếu nhiệm vụ đã sang trạng thái Ready hoặc chính Phi công đang đăng nhập đã check-in. */
export const hasUserCheckedIn = (
  mission: Mission | null | undefined,
  userId: string | null | undefined,
): boolean => {
  if (!mission) return false;
  if (mission.status.trim().toLowerCase() === 'ready') return true;
  return Boolean(findMyAssignment(mission, userId)?.checkedInAt);
};

export const canCheckInMission = (mission: Mission | null, role: RoleInput, userId: string | null | undefined): boolean =>
  role === 'Inspector' &&
  !!userId &&
  !hasUserCheckedIn(mission, userId) &&
  (mission?.team ?? []).some(
    (member) =>
      member.userId === userId &&
      member.assignmentRole === 'INSPECTOR' &&
      member.status !== 'Revoked' &&
      member.responseStatus !== 'REPLACED' &&
      member.responseStatus !== 'CANCELLED',
  );

export const isConfirmationDeadlineExpired = (mission: Mission | null, now: number): boolean =>
  Boolean(mission?.confirmationDeadline && now >= Date.parse(mission.confirmationDeadline));

/**
 * Mission statuses in which a member can still accept or ask to postpone their assignment. The backend answers
 * `409 INVALID_MISSION_STATE` outside PendingAcceptance/Assigned/Preparing/Ready (e.g. Draft, Postponed).
 */
const RESPONSE_OPEN_STATUSES = ['PendingAcceptance', 'Assigned', 'Confirmed', 'Preparing', 'Ready'];

/** `POST /missions/{id}/postpone` (the whole mission) is Manager/SystemAdmin only; members use `/assignments/postpone`. */
export const canPostponeWholeMission = (role: RoleInput): boolean => isManagerRole(role);

/** Statuses from which `POST /missions/{id}/start` is accepted. */
const STARTABLE_STATUSES = ['Ready', 'Assigned', 'Preparing', 'Confirmed'];

/** Active required members (isRequired defaults to true) that have not accepted yet. */
export const pendingRequiredMembers = (mission: Mission | null | undefined): readonly MissionAssignment[] =>
  (mission?.team ?? []).filter(
    (a) =>
      a.isRequired !== false &&
      a.status !== 'Revoked' &&
      a.responseStatus !== 'REPLACED' &&
      a.responseStatus !== 'CANCELLED' &&
      a.responseStatus !== 'ACCEPTED',
  );

/**
 * Earliest moment the mission may start (`plannedStart - startToleranceMinutes`). Trả `null` khi chưa có giờ bay
 * hoặc BE chưa gửi `startToleranceMinutes`: lúc đó FE không chặn, BE kiểm tra theo SystemSettings khi bấm Bắt đầu.
 */
export const earliestStartAt = (mission: Mission | null | undefined): Date | null => {
  const tolerance = mission?.startToleranceMinutes;
  if (tolerance == null || tolerance <= 0) return null;
  const raw = mission?.plannedStart ?? mission?.scheduledStartAt;
  if (!raw) return null;
  const start = new Date(raw);
  return Number.isNaN(start.getTime()) ? null : new Date(start.getTime() - tolerance * 60_000);
};

/**
 * Why "Bắt đầu nhiệm vụ" is not available yet (Vietnamese), or `null` when the client-side checks pass. Mirrors the
 * backend checks that the client can see: state, required acceptances (`REQUIRED_ACCEPTANCE_PENDING`), start window
 * (`MISSION_START_TOO_EARLY`) and a UAV on the mission (`DRONE_ASSIGNMENT_REQUIRED`). UAV availability and health
 * are only known to the backend and are reported when the start request fails.
 */
export const missionStartBlocker = (mission: Mission | null | undefined, now: number): string | null => {
  if (!mission) return 'Chưa tải được nhiệm vụ.';
  if (!STARTABLE_STATUSES.includes(normalizeMissionStatus(mission.status))) {
    return 'Chỉ bắt đầu nhiệm vụ khi nhiệm vụ ở trạng thái Đã phân công / Chuẩn bị / Sẵn sàng.';
  }
  const pending = pendingRequiredMembers(mission);
  if (pending.length || (!mission.team?.length && mission.allConfirmed === false)) {
    return pending.length
      ? `Còn ${pending.length} thành viên bắt buộc chưa chấp nhận nhiệm vụ.`
      : 'Còn thành viên bắt buộc chưa chấp nhận nhiệm vụ.';
  }
  if (!mission.droneId && !mission.droneCode) return 'Nhiệm vụ chưa có UAV.';
  const earliest = earliestStartAt(mission);
  if (earliest && now < earliest.getTime()) {
    const pad = (n: number) => String(n).padStart(2, '0');
    const at = `${pad(earliest.getHours())}:${pad(earliest.getMinutes())} ${pad(earliest.getDate())}/${pad(earliest.getMonth() + 1)}`;
    return `Chưa đến khung giờ bay: chỉ được bắt đầu từ ${at} (sớm nhất ${mission.startToleranceMinutes} phút trước giờ bay dự kiến).`;
  }
  return null;
};

/** True while a member has not accepted yet and the mission has not started executing. */
export const isAwaitingMyResponse = (mission: Mission | null | undefined, assignment: MissionAssignment | null): boolean => {
  if (!mission || !assignment) return false;
  if (assignment.responseStatus === 'ACCEPTED') return false;
  return RESPONSE_OPEN_STATUSES.includes(normalizeMissionStatus(mission.status));
};

/**
 * What the acceptance page should show for the signed-in user:
 * - `none`: no assignment on this mission (read-only summary),
 * - `awaiting`: can accept or ask to postpone,
 * - `postponed`: asked to postpone, waiting for the manager,
 * - `accepted`: accepted, waiting for the rest of the team or ready to fly,
 * - `suspended` / `closed`: the mission is suspended, or already executing/finished/cancelled.
 */
export type AcceptanceState = 'none' | 'awaiting' | 'postponed' | 'accepted' | 'suspended' | 'closed';

export const acceptanceState = (mission: Mission | null | undefined, assignment: MissionAssignment | null): AcceptanceState => {
  if (!mission || !assignment) return 'none';
  const status = normalizeMissionStatus(mission.status);
  if (status === 'Suspended') return 'suspended';
  if (['InProgress', 'Completed', 'Cancelled'].includes(status)) return 'closed';
  if (assignment.responseStatus === 'ACCEPTED') return 'accepted';
  if (assignment.responseStatus === 'POSTPONED') return 'postponed';
  return isAwaitingMyResponse(mission, assignment) ? 'awaiting' : 'closed';
};

/**
 * Where a row in the mission list opens:
 * - managers: the mission dashboard,
 * - field roles with an assignment still waiting for their answer: the acceptance page,
 * - otherwise: the mission dashboard.
 */
export const missionRowLink = (
  mission: Mission,
  role: RoleInput,
  userId: string | null | undefined,
): MissionLink => {
  const detail = ['/missions', mission.id];
  if (isManagerRole(role)) return { commands: detail };
  const mine = findMyAssignment(mission, userId);
  // A member whose postponement is still pending also lands on the acceptance page to follow its outcome.
  const postponePending = mine?.responseStatus === 'POSTPONED' && normalizeMissionStatus(mission.status) === 'Postponed';
  if (isAwaitingMyResponse(mission, mine) || postponePending) {
    return { commands: ['/missions', mission.id, 'inspector'] };
  }
  return { commands: detail };
};

/** Tab opened on the mission dashboard when the URL has no `?tab=`. */
export const defaultMissionTab = (role: RoleInput, status: string | null | undefined): MissionTab => {
  if (isAnalystRole(role)) return 'results';
  if (isTechnicianRole(role)) return 'maintenance';
  if (isInspectorRole(role) && normalizeMissionStatus(status) === 'InProgress') return 'upload';
  return 'overview';
};

/** Role sent with `POST /missions/{id}/activities` (the backend re-checks it). */
export const activitySenderRole = (role: RoleInput, assignment: MissionAssignment | null): string => {
  if (isManagerRole(role)) return 'MANAGER';
  if (assignment?.assignmentRole) return assignment.assignmentRole.toUpperCase();
  switch (roleFamily(role)) {
    case 'inspector':
      return 'INSPECTOR';
    case 'analyst':
      return 'ANALYST';
    case 'technician':
      return 'TECHNICIAN';
    default:
      return 'MEMBER';
  }
};

export type ActivitySenderKind = 'MANAGER' | 'INSPECTOR' | 'ANALYST' | 'TECHNICIAN' | 'SYSTEM';

/** Maps a backend `senderRole` onto the badge shown in the activity feed. */
export const activitySenderKind = (senderRole: string | null | undefined): ActivitySenderKind => {
  const key = (senderRole ?? '').toString().trim().toUpperCase().replace(/[\s_-]/g, '');
  switch (key) {
    case 'MANAGER':
    case 'SYSTEMADMIN':
    case 'ADMIN':
      return 'MANAGER';
    case 'INSPECTOR':
    case 'PILOT':
    case 'COPILOT':
    case 'OBSERVER':
      return 'INSPECTOR';
    case 'ANALYST':
      return 'ANALYST';
    case 'TECHNICIAN':
    case 'MAINTENANCETECHNICIAN':
      return 'TECHNICIAN';
    default:
      return 'SYSTEM';
  }
};

const SENDER_LABELS: Record<ActivitySenderKind, string> = {
  MANAGER: 'Quản lý vận hành',
  INSPECTOR: 'Phi công',
  ANALYST: 'Chuyên viên phân tích',
  TECHNICIAN: 'Kỹ thuật viên',
  SYSTEM: 'Hệ thống',
};

export const activitySenderLabel = (kind: ActivitySenderKind): string => SENDER_LABELS[kind];

/** Vietnamese label for a mission assignment role (`assignmentRole`). */
export const assignmentRoleLabel = (role: string | null | undefined): string => {
  if (!role || !role.trim()) return 'Thành viên';
  return roleLabelVietnamese(role);
};

/** Vietnamese label for a mission priority (`NORMAL` / `HIGH` / `EMERGENCY`). */
export const missionPriorityLabel = (priority: MissionPriority | null | undefined): string => priorityLabel(priority);

const TOWER_STATUS_LABELS: Record<string, string> = {
  PENDING: 'Chờ kiểm tra',
  INPROGRESS: 'Đang kiểm tra',
  INSPECTED: 'Đã kiểm tra',
  COMPLETED: 'Đã kiểm tra',
  SKIPPED: 'Bỏ qua',
};

/** Vietnamese label for `MissionTargetInspectionStatus` (Pending, InProgress, Inspected, Skipped). */
export const towerInspectionStatusLabel = (status: string | null | undefined): string => {
  const key = (status ?? '').toString().replace(/[\s_-]/g, '').toUpperCase();
  return TOWER_STATUS_LABELS[key] ?? (status || 'Chờ kiểm tra');
};

export const isTowerInspected = (status: string | null | undefined): boolean =>
  ['INSPECTED', 'COMPLETED'].includes((status ?? '').toString().replace(/[\s_-]/g, '').toUpperCase());

/** Label for a maintenance ticket status matching unified Vietnamese dictionary. */
export const maintenanceStatusLabel = (status: string | null | undefined): string => {
  if (!status || !status.trim()) return statusLabel('Open');
  return statusLabel(status);
};

/** CSS tone for a maintenance status pill. */
export const maintenanceStatusTone = (status: string | null | undefined): 'pending' | 'inprogress' | 'completed' => {
  const key = (status ?? '').toString().replace(/[\s_-]/g, '').toUpperCase();
  if (['CLOSED', 'RESOLVED', 'COMPLETED', 'CANCELLED', 'CANCELED'].includes(key)) return 'completed';
  if (['OPEN', 'PENDING', 'APPROVED', 'PENDINGVERIFICATION'].includes(key)) return 'pending';
  return 'inprogress';
};

/**
 * Bán kính check-in do BE trả trong Mission DTO. `null` khi BE chưa gửi: FE không tự chặn theo số cứng,
 * gửi thẳng GPS lên để BE kiểm tra theo SystemSettings và hiện đúng lỗi BE trả về.
 */
export const checkInRadiusOf = (mission: Mission | null | undefined): number | null => {
  const radius = mission?.checkInRadiusMeters;
  return radius != null && radius > 0 ? radius : null;
};

/** Trả tọa độ hợp lệ của Cột điện số 1 (sequence = 1) để kiểm tra khoảng cách check-in BRL-05. */
export function findTowerOneForCheckIn(
  mission: Mission | null | undefined,
): { readonly latitude: number; readonly longitude: number } | null {
  const targets = mission?.targets ?? [];
  if (!targets.length) return null;
  const towerOne =
    targets.find((target) => target.sequence === 1) ??
    (targets.every((target) => target.sequence == null) ? targets[0] : null);
  if (!towerOne || !isValidCoordinate(towerOne.latitude, towerOne.longitude)) {
    return null;
  }
  const latitude = towerOne.latitude!;
  const longitude = towerOne.longitude!;
  if (latitude === 0 && longitude === 0) return null;
  return { latitude, longitude };
}

/** Khoảng cách Haversine (mét) giữa hai tọa độ WGS84. */
export function haversineDistanceMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const EARTH_RADIUS_METERS = 6_371_000;
  const toRadians = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRadians(lat2 - lat1);
  const dLon = toRadians(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_METERS * c;
}

/** Lấy tọa độ GPS thật từ trình duyệt; từ chối nếu GPS tắt hoặc không hợp lệ. */
export async function acquireCurrentGpsPosition(): Promise<{ readonly latitude: number; readonly longitude: number }> {
  if (
    typeof navigator === 'undefined' ||
    !navigator.geolocation ||
    typeof navigator.geolocation.getCurrentPosition !== 'function'
  ) {
    throw new Error('GPS_UNAVAILABLE');
  }
  return new Promise((resolve, reject) => {
    navigator.geolocation.getCurrentPosition(
      (position) => {
        const latitude = position?.coords?.latitude;
        const longitude = position?.coords?.longitude;
        if (!isValidCoordinate(latitude, longitude)) {
          reject(new Error('GPS_INVALID'));
          return;
        }
        resolve({ latitude: latitude as number, longitude: longitude as number });
      },
      (err) => reject(err ?? new Error('GPS_DENIED')),
      { enableHighAccuracy: true, timeout: 10_000, maximumAge: 0 },
    );
  });
}

/** Loại bỏ nhãn vai trò trong ngoặc ở cuối tên hiển thị. */
export const cleanMissionDisplayName = (name: string): string => {
  if (!name) return '';
  return name
    .replace(
      /\s*\((Analyst|Inspector|Technician|Manager|Admin|SystemAdmin|Quản lý vận hành|Quản trị hệ thống|Chuyên viên[^)]*|Phi công|Kỹ thuật viên[^)]*)\)/gi,
      '',
    )
    .trim();
};

/** Ưu tiên họ tên đầy đủ của Phi công phụ trách thay vì chuỗi email. */
export const formatMissionFlightCrew = (
  mission: Pick<Mission, 'team' | 'assignedToFullName' | 'assignedToUsername'>,
): string => {
  const activeInspectors = (mission.team ?? []).filter(
    (member) =>
      member.status !== 'Revoked' &&
      member.responseStatus !== 'REPLACED' &&
      member.responseStatus !== 'CANCELLED' &&
      member.assignmentRole.toUpperCase() === 'INSPECTOR',
  );
  const fullInspectorNames: string[] = [];
  const fallbackTeamNames: string[] = [];
  for (const member of activeInspectors) {
    const explicitName = cleanMissionDisplayName(member.userFullName ?? '');
    const fallbackName = cleanMissionDisplayName(member.userName ?? '');
    const preferred = explicitName && !explicitName.includes('@')
      ? explicitName
      : fallbackName && !fallbackName.includes('@')
        ? fallbackName
        : '';
    if (preferred && !fullInspectorNames.includes(preferred)) {
      fullInspectorNames.push(preferred);
    } else if (!preferred && fallbackName && !fallbackTeamNames.includes(fallbackName)) {
      fallbackTeamNames.push(fallbackName);
    }
  }
  if (fullInspectorNames.length > 0) return fullInspectorNames.join(', ');

  const assignedFullName = cleanMissionDisplayName(mission.assignedToFullName ?? '');
  if (assignedFullName && !assignedFullName.includes('@')) return assignedFullName;

  if (fallbackTeamNames.length > 0) return fallbackTeamNames.join(', ');
  if (assignedFullName) return assignedFullName;

  return cleanMissionDisplayName(mission.assignedToUsername ?? '');
};

/** Ưu tiên họ tên đầy đủ của Quản lý duyệt thay vì chuỗi email. */
export const formatMissionApprover = (
  mission: Pick<Mission, 'createdByFullName' | 'managerUsername'>,
): string => {
  const createdBy = cleanMissionDisplayName(mission.createdByFullName ?? '');
  if (createdBy && !createdBy.includes('@')) return createdBy;
  const manager = cleanMissionDisplayName(mission.managerUsername ?? '');
  if (manager && !manager.includes('@')) return manager;
  return createdBy || manager;
};

/** Tạo thông báo nhắc nhở đúng danh sách người chưa hoàn thành theo trạng thái nhiệm vụ. */
export function formatMissionReminderToast(
  mission: Mission,
  resolveMemberName: (member: MissionAssignment) => string,
): string {
  const status = normalizeMissionStatus(mission.status);
  const activeMembers = (mission.team ?? []).filter(
    (member) =>
      member.status !== 'Revoked' &&
      member.responseStatus !== 'REPLACED' &&
      member.responseStatus !== 'CANCELLED',
  );

  if (status === 'Confirmed') {
    const pendingCheckInNames: string[] = [];
    for (const member of activeMembers) {
      if (activitySenderKind(member.assignmentRole) !== 'INSPECTOR' || member.checkedInAt) continue;
      const name = resolveMemberName(member);
      if (name && !pendingCheckInNames.includes(name)) pendingCheckInNames.push(name);
    }
    if (!pendingCheckInNames.length) {
      const crew = formatMissionFlightCrew(mission);
      if (crew) pendingCheckInNames.push(crew);
    }
    return pendingCheckInNames.length
      ? `Đã gửi nhắc nhở check-in tới ${pendingCheckInNames.join(', ')}.`
      : 'Đã gửi nhắc nhở check-in.';
  }

  const pendingAcceptNames: string[] = [];
  for (const member of activeMembers) {
    if (member.responseStatus === 'ACCEPTED') continue;
    const name = resolveMemberName(member);
    if (name && !pendingAcceptNames.includes(name)) pendingAcceptNames.push(name);
  }
  return pendingAcceptNames.length
    ? `Đã gửi nhắc nhở tới ${pendingAcceptNames.join(', ')}.`
    : 'Đã gửi nhắc nhở tiếp nhận nhiệm vụ.';
}
