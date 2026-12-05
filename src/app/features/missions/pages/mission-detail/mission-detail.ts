import { DatePipe, DecimalPipe } from '@angular/common';
import { HttpErrorResponse, HttpEventType } from '@angular/common/http';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  computed,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
  ViewEncapsulation,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { ConfirmDialog } from '../../../../shared/components/confirm-dialog/confirm-dialog';
import { MISSION_CONFIRMATIONS, MissionConfirmKey } from '../../data-access/mission-confirmations';
import { Pagination } from '../../../../shared/components/pagination/pagination';
import { Map as MapLibreMap, Marker, Popup } from 'maplibre-gl';
import {
  LocalMapMode,
  createLocalGisMap,
  filterValidCoordinates,
  fitLocalGisBounds,
  isValidCoordinate,
  isWithinEvnspcCoverage,
  resolveLocalMapMode,
  setLocalGisRouteLine,
} from '../../../../shared/gis/local-gis';
import { Observable, Subscription, concatMap, finalize, from, tap } from 'rxjs';
import { ToastService, toastActionKey } from '../../../../core/toast/toast.service';
import {
  priorityColorClass,
  statusColorClass,
  statusLabel as globalStatusLabel,
} from '../../../../shared/status/status';
import { parseGpsCoordinates } from '../../../../shared/utils';
import {
  InspectionObjective,
  Mission,
  MissionAssignment,
  MissionBackendDetection,
  MissionMediaReviewSnapshot,
  MissionSavedMedia,
  MissionCommunicationLog,
  MissionPriority,
  MissionTarget,
  PRIORITY_DEFECT_CATEGORIES,
  UpdateMissionPriorityRequest,
  normalizeMissionStatus,
} from '../../../../models/missions.models';
import { UserRecord } from '../../../../models/users.models';
import {
  AiAnalysisStatusChangedEvent,
  MissionLifecycleRealtimeEvent,
  NotificationsRealtime,
} from '../../../notifications/data-access/notifications-realtime';
import { NotificationsStore } from '../../../notifications/data-access/notifications-store';
import { MissionsApi } from '../../data-access/missions-api';
import {
  DroneTelemetry,
  MissionTelemetryService,
} from '../../data-access/mission-telemetry.service';
import { extractImageExifMetadata } from '../../data-access/exif-gps';
import { UsersApi } from '../../../users/data-access/users-api';
import { Auth } from '../../../../core/auth/auth';
import {
  isAnalystRole,
  isInspectorRole,
  isManagerRole,
  isTechnicianRole,
  roleLabel,
} from '../../../../core/auth/roles';
import {
  checkInRadiusOf,
  MissionTab,
  acquireCurrentGpsPosition,
  activitySenderKind,
  activitySenderLabel,
  activitySenderRole,
  assignmentRoleLabel,
  canOpenMaintenanceTicket,
  canOpenPreMissionAssessment,
  canReviewDetections,
  canUploadMissionMedia,
  canCheckInMission,
  canViewMission,
  cleanMissionDisplayName,
  defaultMissionTab,
  findMyAssignment,
  findTowerOneForCheckIn,
  formatMissionApprover,
  formatMissionFlightCrew,
  formatMissionReminderToast,
  hasUserCheckedIn,
  haversineDistanceMeters,
  isAwaitingMyResponse,
  isConfirmationDeadlineExpired,
  isTowerInspected,
  missionStartBlocker,
  maintenanceStatusLabel,
  maintenanceStatusTone,
  towerInspectionStatusLabel,
  userDirectorySource,
} from '../../data-access/mission-access';
import {
  describeHttpError,
  readBackendError,
} from '../../../../shared/errors/business-error-messages';
import { formatVietnamDateTime } from '../../../../shared/utils/date-format.util';

export { cleanMissionDisplayName, formatMissionApprover, formatMissionFlightCrew };

export type MissionDetailTab = MissionTab;

const RESOURCE_LOCKED_STATUSES = new Set([
  'PendingAcceptance',
  'Postponed',
  'Confirmed',
  'Ready',
  'InProgress',
  'Suspended',
  'Completed',
  'Cancelled',
]);

export const activeMissionAssignments = (mission: Mission | null): readonly MissionAssignment[] =>
  (mission?.team ?? []).filter(
    (member) =>
      member.status !== 'Revoked' &&
      member.responseStatus !== 'REPLACED' &&
      member.responseStatus !== 'CANCELLED',
  );

export const missionAcceptanceProgress = (
  mission: Mission | null,
): { accepted: number; total: number } => {
  const members = activeMissionAssignments(mission);
  return {
    accepted: members.filter((member) => member.responseStatus === 'ACCEPTED').length,
    total: members.length,
  };
};

export const isMissionResourceLocked = (status: string | null | undefined): boolean =>
  RESOURCE_LOCKED_STATUSES.has(normalizeMissionStatus(status));

export const canAcceptMissionAssignment = (
  userId: string | null | undefined,
  member: MissionAssignment,
): boolean => Boolean(userId && member.userId === userId);

export type AiPipelineStepState = 'done' | 'active' | 'pending' | 'error';

export interface MissionHeaderInfo {
  readonly displayTitle: string;
  readonly assessmentCode: string | null;
}

/** Splits an optional bracketed assessment code prefix from the mission title for header display. */
export const parseMissionHeader = (
  mission: Pick<Mission, 'missionCode' | 'title' | 'description' | 'sourceAssessmentCode'>,
): MissionHeaderInfo => {
  const stripBracketCode = (value: string): { code: string | null; text: string } => {
    const trimmed = value.trim();
    const match = trimmed.match(/\[([A-Za-z]{2,10}-[A-Za-z0-9-]+)\]/);
    if (!match) return { code: null, text: trimmed };
    const textWithoutCode = trimmed
      .replace(match[0], '')
      .replace(/^\s*[-–—:]\s*/, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
    return { code: match[1], text: textWithoutCode };
  };

  const titleParsed = stripBracketCode(mission.title ?? '');
  const descParsed = stripBracketCode(mission.description ?? '');
  const displayTitle = titleParsed.text || descParsed.text || mission.missionCode;
  const rawAssessmentCode = (mission.sourceAssessmentCode ?? '').trim().replace(/^\[+|\]+$/g, '');
  const assessmentCode = rawAssessmentCode || titleParsed.code || descParsed.code || null;
  return { displayTitle, assessmentCode };
};

export interface DefectCropStyle {
  readonly transform: string;
  readonly transformOrigin: string;
}

/** Tính CSS transform zoom vùng lỗi theo boundingBox (0..100%) kèm padding 15%, không phụ thuộc canvas CORS. */
export const computeDefectCropStyle = (
  box:
    | { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
    | null
    | undefined,
): DefectCropStyle | null => {
  if (!box || box.width <= 0 || box.height <= 0) return null;

  const padX = Math.max(6, box.width * 0.15);
  const padY = Math.max(6, box.height * 0.15);

  const left = Math.max(0, box.x - padX);
  const top = Math.max(0, box.y - padY);
  const right = Math.min(100, box.x + box.width + padX);
  const bottom = Math.min(100, box.y + box.height + padY);

  const cropW = Math.max(10, right - left);
  const cropH = Math.max(10, bottom - top);
  const scale = Math.min(6, Math.max(1, Math.min(100 / cropW, 100 / cropH)));

  const centerX = left + cropW / 2;
  const centerY = top + cropH / 2;
  const minTranslate = 100 - 100 * scale;
  const tx = Math.max(minTranslate, Math.min(0, 50 - scale * centerX));
  const ty = Math.max(minTranslate, Math.min(0, 50 - scale * centerY));

  return {
    transformOrigin: '0 0',
    transform: `translate(${tx.toFixed(2)}%, ${ty.toFixed(2)}%) scale(${scale.toFixed(2)})`,
  };
};

/** Chỉ cho phép lập phiếu bảo trì với phát hiện đã được xác nhận có khuyết tật (loại bỏ ảnh sạch/chờ duyệt/từ chối). */
export const canCreateMaintenanceForDetection = (
  detection: Pick<MissionDetectionView, 'status' | 'title'> | null | undefined,
): boolean => {
  if (!detection) return false;
  const status = detection.status.trim().toLowerCase();
  if (status !== 'approved' && status !== 'confirmed' && status !== 'accepted') {
    return false;
  }
  if (/không phát hiện|ảnh sạch|0 lỗi|no defect/i.test(detection.title)) {
    return false;
  }
  return true;
};

/** Formats optional metadata strings without surfacing raw `N/A` placeholders. */
export const formatMissionMetaValue = (value: string | null | undefined): string =>
  value?.trim() || '—';

/** Maps AI pipeline progress into the four step states shown in the processing view. */
export const resolveAiPipelineStepState = (
  stepIndex: 1 | 2 | 3 | 4,
  currentStep: 0 | 1 | 2 | 3 | 4,
  isProcessing: boolean,
  isComplete: boolean,
  failedStep: 0 | 1 | 2 | 3 | 4 = 0,
): AiPipelineStepState => {
  // Khi tiến trình dừng do lỗi ở một bước, khóa dấu lỗi tại bước đó và giữ mờ các bước sau.
  if (failedStep > 0) {
    if (stepIndex < failedStep) return 'done';
    if (stepIndex === failedStep) return 'error';
    return 'pending';
  }
  if (isComplete) return 'done';
  if (currentStep === 0) return 'pending';
  if (stepIndex < currentStep) return 'done';
  if (stepIndex === currentStep) return isProcessing ? 'active' : 'done';
  return 'pending';
};

/** A step of the mission lifecycle shown in the activity sidebar and used for the progress bar. */
export interface MissionMilestone {
  readonly key: string;
  readonly title: string;
  readonly detail: string;
  readonly state: 'completed' | 'active' | 'pending';
}
export type DetectionReviewDecision = 'Approved' | 'Rejected';
export type ResultStatusFilter = 'ALL' | 'Pending' | 'Approved' | 'Rejected';
export type ResultPriorityFilter = '' | 'emergency' | 'normal';
export type ResultViewMode = 'grid' | 'table';

const APPROVED_RESULT_STATUSES = new Set(['approved', 'confirmed', 'accepted']);
const REJECTED_RESULT_STATUSES = new Set(['rejected', 'dismissed']);
const FINALIZED_RESULT_STATUSES = new Set([
  'approved',
  'confirmed',
  'accepted',
  'rejected',
  'dismissed',
  'resolved',
  'closed',
]);
export type MediaKind = 'image' | 'video';

export interface MissionMediaPreview {
  readonly id: string;
  readonly file: File;
  readonly url: string;
  readonly thumbnailUrl: string;
  readonly kind: MediaKind;
  readonly name: string;
  readonly size: string;
  readonly resolution: string;
  readonly fps: string;
  readonly duration: string;
  readonly durationSeconds: number;
  readonly status: string;
  readonly progress: number;
  readonly gpsLat?: number | null;
  readonly gpsLng?: number | null;
  readonly capturedAt?: string | null;
  readonly requestId?: string;
  readonly mediaId?: string;
  readonly aiPhase?: 'waiting' | 'processing' | 'completed' | 'failed';
  readonly accepted?: boolean;
  readonly savedDetections?: number;
  readonly createdAlerts?: number;
  readonly completedAt?: string;
  readonly errorMessage?: string;
}

export interface MissionDetectionView {
  readonly id: string;
  readonly mediaId: string;
  readonly title: string;
  readonly timestampLabel: string;
  readonly timestampSeconds: number | null;
  readonly frameIndex: number | null;
  readonly videoDurationLabel: string;
  readonly status: string;
  readonly mediaStatus: string;
  readonly categoryCode: string;
  readonly severityWeight: number | null;
  readonly isEmergency: boolean;
  readonly aiSource: string;
  readonly mediaType: string;
  readonly sourceUrl?: string;
  readonly imageUrl?: string;
  readonly cropImageUrl?: string;
  readonly boundingBox?: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  readonly missionId: string;
  readonly towerId: string;
  readonly tower: string;
  readonly gps: string;
  readonly latitude: number | null;
  readonly longitude: number | null;
  readonly description: string;
  readonly notes: string;
  readonly detectedAt: string;
  readonly validatedAt: string;
}

/** Cột điện của nhiệm vụ kèm số khuyết tật đã được duyệt. */
export interface MissionTowerItem {
  readonly towerId: string;
  readonly towerCode: string;
  readonly sequence: number;
  readonly inspectionStatus: string;
  readonly latitude?: number;
  readonly longitude?: number;
  readonly defectCount: number;
}

export interface MissionMaintenanceTask {
  readonly id: string;
  readonly title: string;
  readonly priority: string;
  readonly towerCode: string;
  readonly defectDescription: string;
  readonly suggestedAction: string;
  /** Status as returned by the backend (Pending/InProgress/Completed or the ticket enum). */
  readonly status: string;
  readonly assignedTeam: string;
  readonly detectionId?: string;
}

@Component({
  selector: 'app-mission-detail',
  imports: [
    DatePipe,
    DecimalPipe,
    RouterLink,
    FormsModule,
    FeedbackToast,
    Pagination,
    ConfirmDialog,
  ],
  templateUrl: './mission-detail.html',
  styleUrl: './mission-detail.scss',
  encapsulation: ViewEncapsulation.None,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class MissionDetail {
  private readonly api = inject(MissionsApi);
  private readonly usersApi = inject(UsersApi);
  private readonly realtime = inject(NotificationsRealtime);
  private readonly notificationsStore = inject(NotificationsStore, { optional: true });
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly destroyRef = inject(DestroyRef);
  protected readonly auth = inject(Auth);
  private readonly toast = inject(ToastService);
  protected readonly telemetryService = inject(MissionTelemetryService);

  // --- Role rules (mirror MissionController's [Authorize] attributes) ---
  private readonly userRole = computed(() => this.auth.user()?.role);
  /** SystemAdmin or Manager: remind, suspend, resume, cancel, reassign, priority. */
  protected readonly isManager = computed(() => isManagerRole(this.userRole()));
  protected readonly isFlightCrew = computed(() => isInspectorRole(this.userRole()));
  /**
   * Media upload and the processing view (SRS SCR-13, BR-40): SystemAdmin, Manager, or an Inspector on this
   * mission's team. Analyst and Technician only view the mission even when they are members.
   */
  protected readonly canUpload = computed(() => {
    if (!canUploadMissionMedia(this.userRole())) return false;
    if (this.isManager()) return true;
    const userId = this.auth.user()?.id;
    return !!userId && (!!this.myAssignment() || this.mission()?.assignedToUserId === userId);
  });
  /** Chỉ mở tải/xử lý dữ liệu khi nhiệm vụ đang thực hiện (InProgress); ẩn trước khi bắt đầu và sau khi hoàn thành/hủy. */
  protected readonly canUploadMediaNow = computed(
    () => this.canUpload() && normalizeMissionStatus(this.mission()?.status) === 'InProgress',
  );
  protected readonly isUploadClosed = computed(
    () => normalizeMissionStatus(this.mission()?.status) !== 'InProgress',
  );
  protected readonly showUploadTabs = computed(() => this.canUploadMediaNow());
  private readonly closedUploadTabEffect = effect(() => {
    if (!this.mission() || this.showUploadTabs()) return;
    const tab = untracked(() => this.activeTab());
    if (tab === 'upload' || tab === 'processing') this.activeTab.set('overview');
  });
  /** Detection decisions are editable by SystemAdmin and the assigned Analyst. */
  protected readonly canReview = computed(() => canReviewDetections(this.userRole()));
  protected readonly canReviewEmergencyAnomalies = computed(() =>
    canReviewDetections(this.userRole()),
  );
  protected readonly canOpenPreMission = computed(() =>
    canOpenPreMissionAssessment(this.userRole()),
  );
  protected readonly canOpenMaintenance = computed(() => canOpenMaintenanceTicket(this.userRole()));

  protected canEditDraft(status: string | null | undefined): boolean {
    return normalizeMissionStatus(status) === 'Draft';
  }

  protected canCancelOrAdjustMission(status: string | null | undefined): boolean {
    const normalized = normalizeMissionStatus(status);
    return normalized !== 'Cancelled' && normalized !== 'Completed';
  }
  /** Lưu mốc check-in theo userId trên phiên hiện tại để tránh mất nút ẩn nếu /assignments chưa kịp trả checkedInAt. */
  private readonly localCheckedInUsers = signal<Readonly<Record<string, string>>>({});

  /** The signed-in user's assignment on this mission, if any. */
  protected readonly myAssignment = computed(() =>
    findMyAssignment(this.mission(), this.auth.user()?.id),
  );
  protected readonly hasCheckedIn = computed(() => {
    const uid = this.auth.user()?.id;
    return hasUserCheckedIn(this.mission(), uid) || Boolean(uid && this.localCheckedInUsers()[uid]);
  });
  protected readonly canCheckIn = computed(() => {
    const uid = this.auth.user()?.id;
    return !this.hasCheckedIn() && canCheckInMission(this.mission(), this.userRole(), uid);
  });

  /** Start/complete flight: managers, or an Inspector who is on this mission's team. */
  protected readonly canOperateFlight = computed(() => {
    if (this.isManager()) return true;
    if (!this.isFlightCrew()) return false;
    const m = this.mission();
    const userId = this.auth.user()?.id;
    return !!userId && (!!this.myAssignment() || m?.assignedToUserId === userId);
  });
  /**
   * Why "Bắt đầu nhiệm vụ" is disabled (required members still pending, too early, no UAV), or `null` when it may be sent.
   * Re-evaluated every 30 s with `currentTime` so the button unlocks when the 2-hour window opens.
   */
  protected readonly startBlocker = computed(() =>
    missionStartBlocker(this.mission(), this.currentTime()),
  );
  /** The command console is for managers and the flight crew; Analyst/Technician only see the read-only summary. */
  protected readonly showCommandConsole = computed(() => this.isManager() || this.isFlightCrew());
  protected readonly consoleTitle = computed(() => roleLabel(this.userRole()));
  /** Role sent with a new activity message (the backend re-checks it). */
  protected readonly senderRole = computed(() =>
    activitySenderRole(this.userRole(), this.myAssignment()),
  );
  protected readonly senderName = computed(() => {
    const user = this.auth.user();
    return user?.fullName || user?.email || 'Bạn';
  });
  private readonly aiStatusEvents = new Map<string, AiAnalysisStatusChangedEvent>();
  private detectionsRequest: Subscription | undefined;
  private detectionsRefreshBlocked = false;
  private readingMediaStatuses = false;
  private mediaStatusPollBlocked = false;
  private readonly missionMapContainer = viewChild<ElementRef<HTMLDivElement>>('missionMap');
  private map: MapLibreMap | null = null;
  private targetMarkers: Marker[] = [];
  private droneMarker: Marker | null = null;
  private hasFocusedDroneOnce = false;
  private routeCoords: [number, number][] = [];
  private mapResizeObserver: ResizeObserver | null = null;
  private mapInitTimer: ReturnType<typeof setTimeout> | null = null;
  private mapResizeTimers: ReturnType<typeof setTimeout>[] = [];
  protected readonly mapMode = signal<LocalMapMode>('pmtiles');

  protected readonly loading = signal(true);
  protected readonly error = signal('');
  protected readonly mission = signal<Mission | null>(null);
  protected readonly headerInfo = computed<MissionHeaderInfo>(() => {
    const current = this.mission();
    if (!current) return { displayTitle: '', assessmentCode: null };
    return parseMissionHeader(current);
  });

  protected readonly showPriorityModal = signal(false);
  protected readonly editPriority = signal<MissionPriority>('NORMAL');
  protected readonly editObjective = signal<InspectionObjective>('PERIODIC_INSPECTION');
  protected readonly editEmergencyReason = signal('');
  protected readonly editPriorityDefects = signal<string[]>([]);
  protected readonly priorityDefectCategories = PRIORITY_DEFECT_CATEGORIES;

  protected readonly actionBusy = signal(false);
  protected readonly showPostponeModal = signal(false);
  protected readonly selectedAssignmentToPostpone = signal<MissionAssignment | null>(null);
  protected readonly postponeReason = signal('');
  protected readonly showSuspendModal = signal(false);
  protected readonly suspendReason = signal('');
  protected readonly showCancelModal = signal(false);
  protected readonly cancelReason = signal('');
  private cancelInitiatedLocally = false;
  protected readonly chatMessage = signal('');
  // Theo dõi ID tin nhắn đã hiển thị và tin nhắn vừa gửi từ phiên hiện tại để chống nhân đôi khi SignalR broadcast lại.
  private readonly seenActivityMessageIds = new Set<string>();
  private readonly pendingLocalChatMessages = new Map<
    string,
    {
      readonly content: string;
      readonly senderId: string;
      readonly sentAtMs: number;
      receivedViaRealtime: boolean;
    }
  >();
  protected readonly currentTime = signal(Date.now());

  // Multi-Role Team & Reassign State (MF02)
  protected readonly availableUsers = signal<readonly UserRecord[]>([]);
  protected readonly showReassignModal = signal<boolean>(false);
  protected readonly selectedAssignmentToReassign = signal<MissionAssignment | null>(null);
  protected readonly reassignNewUserId = signal<string>('');
  protected readonly reassignReason = signal<string>('');

  protected readonly multiRoleTeam = computed<readonly MissionAssignment[]>(() => {
    return activeMissionAssignments(this.mission());
  });

  protected readonly visibleConfirmationMembers = computed(() => {
    const team = this.multiRoleTeam();
    if (this.isManager()) return team;
    const userId = this.auth.user()?.id;
    return team.filter((member) => canAcceptMissionAssignment(userId, member));
  });

  protected readonly acceptanceProgress = computed(() => missionAcceptanceProgress(this.mission()));

  protected readonly resourceLocked = computed(() =>
    isMissionResourceLocked(this.mission()?.status),
  );

  protected readonly allRolesConfirmed = computed<boolean>(() => {
    return this.mission()?.allConfirmed ?? false;
  });

  protected readonly confirmationProgressPct = computed<number>(() => {
    const m = this.mission();
    if (!m) return 0;
    const total = this.acceptanceProgress().total;
    if (!total) return 0;
    const count = this.acceptanceProgress().accepted;
    return Math.round((count / Math.max(1, total)) * 100);
  });

  protected readonly postponedMember = computed<MissionAssignment | null>(() => {
    return this.multiRoleTeam().find((m) => m.responseStatus === 'POSTPONED') ?? null;
  });

  protected readonly reassignCandidatePool = computed<readonly UserRecord[]>(() => {
    const assignment = this.selectedAssignmentToReassign();
    if (!assignment) return this.availableUsers();
    const target = activitySenderKind(assignment.assignmentRole);
    return this.availableUsers().filter((u) => {
      if (target === 'INSPECTOR') return isInspectorRole(u.role);
      if (target === 'ANALYST') return isAnalystRole(u.role);
      if (target === 'TECHNICIAN') return isTechnicianRole(u.role);
      return true;
    });
  });

  private cleanDisplayName(name: string): string {
    return cleanMissionDisplayName(name);
  }

  protected roleText(assignmentRole: string): string {
    const raw = (assignmentRoleLabel(assignmentRole) || assignmentRole || '').trim().toUpperCase();
    if (raw.includes('INSPECT') || raw.includes('PILOT')) return 'Phi công';
    if (raw.includes('ANALYST')) return 'Phân tích';
    if (raw.includes('TECH') || raw.includes('MAINT')) return 'Kỹ thuật';
    return assignmentRoleLabel(assignmentRole);
  }

  protected getMemberDisplayName(member: MissionAssignment): string {
    const memberFull = this.cleanDisplayName(member.userFullName ?? '');
    const users = this.availableUsers();
    const byId = member.userId
      ? users.find((u) => u.id === member.userId || u.username === member.userId)
      : undefined;
    const byUserName =
      !byId && member.userName
        ? users.find(
            (u) =>
              u.username.toLowerCase() === member.userName.toLowerCase() ||
              u.id === member.userName,
          )
        : undefined;
    const matched = byId ?? byUserName;
    const matchedFull = this.cleanDisplayName(matched?.fullName ?? '');
    if (matchedFull && !matchedFull.includes('@')) return matchedFull;
    if (memberFull && !memberFull.includes('@')) return memberFull;
    const fallback = this.cleanDisplayName(
      matched?.username || matched?.email || member.userName || '',
    );
    return fallback || memberFull || 'Thành viên';
  }

  protected getAssignedPilotDisplayName(): string {
    const m = this.mission();
    if (!m) return 'Chưa phân công';
    const crew = formatMissionFlightCrew(m);
    if (crew && !crew.includes('@')) return crew;
    const users = this.availableUsers();
    if (m.assignedToUserId && users.length > 0) {
      const found = users.find(
        (u) => u.id === m.assignedToUserId || u.username === m.assignedToUserId,
      );
      if (found) {
        return this.cleanDisplayName(found.fullName || found.username || found.email);
      }
    }
    if (m.assignedToUsername && users.length > 0) {
      const target = m.assignedToUsername.toLowerCase();
      const found = users.find(
        (u) =>
          u.username.toLowerCase() === target ||
          u.email.toLowerCase() === target ||
          u.id === m.assignedToUsername,
      );
      if (found) {
        return this.cleanDisplayName(found.fullName || found.username || found.email);
      }
    }
    return crew || 'Chưa phân công';
  }

  protected canAcceptMemberAssignment(member: MissionAssignment): boolean {
    const user = this.auth.user();
    if (!user) return false;
    return canAcceptMissionAssignment(user.id, member);
  }

  protected canPostponeMemberAssignment(member: MissionAssignment): boolean {
    return this.canAcceptMemberAssignment(member);
  }

  /** Accept/postpone are open only in PendingAcceptance/Assigned/Preparing/Ready (`409 INVALID_MISSION_STATE`). */
  protected canRespondTo(member: MissionAssignment): boolean {
    return (
      !this.isDeadlineOverdue() &&
      normalizeMissionStatus(this.mission()?.status) === 'PendingAcceptance' &&
      isAwaitingMyResponse(this.mission(), member) &&
      member.responseStatus !== 'POSTPONED'
    );
  }

  protected canReassignMember(member: MissionAssignment): boolean {
    return !this.resourceLocked() && member.responseStatus === 'POSTPONED' && this.isManager();
  }

  protected readonly confirmationDeadlineDate = computed(() => {
    const m = this.mission();
    if (!m) return null;
    return m.confirmationDeadline ? new Date(m.confirmationDeadline) : null;
  });

  protected readonly isDeadlineOverdue = computed(
    () =>
      this.mission()?.status === 'PendingAcceptance' &&
      isConfirmationDeadlineExpired(this.mission(), this.currentTime()),
  );

  protected readonly isLinearUploadBlocked = computed(() => !this.canUploadMediaNow());
  protected readonly isUploadLockedByProcessing = computed(
    () => this.uploadBusy() || this.isAiProcessing(),
  );
  protected readonly isUploadBlocked = computed(
    () => this.isLinearUploadBlocked() || this.isUploadLockedByProcessing(),
  );

  /**
   * Cảnh báo Mức 1: nhiệm vụ InProgress quá giờ. Chỉ dựa vào dữ liệu BE: cờ `isOverdue`, hoặc ngưỡng
   * `inProgressOverdueHours` do BE trả. BE chưa trả thì không tự bịa mốc giờ.
   */
  protected readonly isInProgressOverdue = computed(() => {
    const m = this.mission();
    if (!m || normalizeMissionStatus(m.status) !== 'InProgress') return false;
    if (m.isOverdue === true) return true;
    const overdueHours = m.inProgressOverdueHours;
    if (!m.plannedEnd || overdueHours == null || overdueHours <= 0) return false;
    const plannedEndMs = Date.parse(m.plannedEnd);
    return (
      Number.isFinite(plannedEndMs) && this.currentTime() > plannedEndMs + overdueHours * 3_600_000
    );
  });

  protected readonly deadlineTimeRemaining = computed(() => {
    const deadline = this.confirmationDeadlineDate();
    if (!deadline) return null;
    const now = this.currentTime();
    const diffMs = deadline.getTime() - now;
    const isPast = diffMs <= 0;
    const absDiffMs = Math.abs(diffMs);
    const hours = Math.floor(absDiffMs / (1000 * 60 * 60));
    const minutes = Math.floor((absDiffMs % (1000 * 60 * 60)) / (1000 * 60));

    if (isPast) {
      return `Quá hạn ${hours > 0 ? `${hours}h ` : ''}${minutes} phút`;
    }
    return `Còn ${hours > 0 ? `${hours}h ` : ''}${minutes} phút`;
  });

  protected readonly communicationLogs = computed(() => {
    const m = this.mission();
    if (!m) return [];
    return m.communicationLogs ?? [];
  });
  protected readonly flightCrewDisplay = computed(() => {
    const m = this.mission();
    return m ? formatMissionFlightCrew(m) : '';
  });
  protected readonly approverManagerDisplay = computed(() => {
    const m = this.mission();
    return m ? formatMissionApprover(m) : '';
  });
  protected readonly targetsWithCoordinates = computed(() =>
    filterValidCoordinates(this.mission()?.targets ?? [], (target) => ({
      latitude: target.latitude,
      longitude: target.longitude,
    })),
  );
  protected readonly targetsInEvnspcCoverage = computed(() =>
    this.targetsWithCoordinates().filter((target) =>
      isWithinEvnspcCoverage(target.latitude!, target.longitude!),
    ),
  );
  protected readonly hasTargetsOutsideEvnspcCoverage = computed(
    () => this.targetsInEvnspcCoverage().length !== this.targetsWithCoordinates().length,
  );
  protected readonly selectedTargetId = signal('');
  protected readonly selectedTarget = computed(() => {
    const targets = this.mission()?.targets ?? [];
    return (
      targets.find((target) => target.towerId === this.selectedTargetId()) ?? targets[0] ?? null
    );
  });
  protected readonly activeTab = signal<MissionDetailTab>('overview');
  protected readonly mediaQueue = signal<readonly MissionMediaPreview[]>([]);
  protected readonly processingQueue = signal<readonly MissionMediaPreview[]>([]);
  protected readonly activeMediaId = signal('');
  protected readonly selectedMedia = computed<MissionMediaPreview | null>(
    () =>
      this.mediaQueue().find((media) => media.id === this.activeMediaId()) ??
      this.mediaQueue()[0] ??
      null,
  );
  protected readonly lightboxMedia = signal<MissionMediaPreview | null>(null);
  protected readonly dragActive = signal(false);
  protected readonly uploadProgress = signal(0);
  protected readonly uploadBusy = signal(false);
  protected readonly uploadMessage = signal('');
  protected readonly mediaStatusLoadError = signal('');

  // Tiến trình phân tích của các tệp đã tải trong phiên này.
  protected readonly aiPipelineStep = signal<0 | 1 | 2 | 3 | 4>(0);
  protected readonly aiPipelineFailedStep = signal<0 | 1 | 2 | 3 | 4>(0);
  protected readonly isAiProcessing = signal<boolean>(false);
  protected readonly isAiProcessingComplete = signal<boolean>(false);
  protected readonly aiPipelineStatusText = signal<string>('');
  protected readonly aiPipelineSteps = computed(() => {
    const currentStep = this.aiPipelineStep();
    const isProcessing = this.isAiProcessing();
    const isComplete = this.isAiProcessingComplete();
    const failedStep = this.aiPipelineFailedStep();
    return [
      {
        index: 1 as const,
        label: 'Tải dữ liệu',
        state: resolveAiPipelineStepState(1, currentStep, isProcessing, isComplete, failedStep),
      },
      {
        index: 2 as const,
        label: 'Chuẩn bị dữ liệu',
        state: resolveAiPipelineStepState(2, currentStep, isProcessing, isComplete, failedStep),
      },
      {
        index: 3 as const,
        label: 'Phát hiện khuyết tật',
        state: resolveAiPipelineStepState(3, currentStep, isProcessing, isComplete, failedStep),
      },
      {
        index: 4 as const,
        label: 'Hoàn tất phân tích',
        state: resolveAiPipelineStepState(4, currentStep, isProcessing, isComplete, failedStep),
      },
    ];
  });

  // Detections & AI Results State
  protected readonly detectionsLoading = signal(false);
  protected readonly detectionsLoadError = signal('');
  protected readonly detections = signal<readonly MissionDetectionView[]>([]);
  private readonly mediaReviewStatuses = signal<ReadonlyMap<string, string>>(new Map());
  private readonly persistedMediaReview = signal<MissionMediaReviewSnapshot | null>(null);

  /**
   * Tệp đã lưu trên máy chủ của nhiệm vụ, để tải lại trang vẫn thấy ảnh/video đã tải lên và trạng thái phân tích.
   * Bỏ các tệp đang hiện trong hàng đợi của phiên này để không hiện trùng một tệp hai lần.
   */
  protected readonly savedMediaFiles = computed<readonly MissionSavedMedia[]>(() => {
    const files = this.persistedMediaReview()?.files ?? [];
    const sessionMediaIds = new Set<string>();
    for (const item of this.processingQueue()) {
      if (item.mediaId) sessionMediaIds.add(item.mediaId);
    }
    return files.filter((file) => !sessionMediaIds.has(file.id));
  });

  /** Có tệp đã lưu nhưng máy chủ chưa trả kết quả AI (`Pending`): cần đọc lại trạng thái khi mở tab. */
  private readonly hasSavedMediaWithoutResult = computed(() =>
    this.savedMediaFiles().some((file) => file.validationStatus === 'pending'),
  );
  private readonly hasAnalyzedMedia = computed(() => {
    const snapshot = this.persistedMediaReview();
    return (
      snapshot !== null &&
      Array.from(snapshot.statuses.values()).some((status) => this.canShowNormalResult(status))
    );
  });
  protected readonly completionBlocker = computed(() => {
    if (this.mediaStatusLoadError()) return this.mediaStatusLoadError();
    const snapshot = this.persistedMediaReview();
    if (snapshot === null) return 'Đang kiểm tra trạng thái tệp khảo sát.';
    if (this.hasAnalyzedMedia()) return null;
    if (snapshot.hasIncompleteRows)
      return 'Máy chủ chưa trả đủ trạng thái phân tích của tệp khảo sát.';
    if (!snapshot.statuses.size) return 'Cần tải ảnh hoặc video khảo sát trước khi hoàn thành.';
    return 'Cần có ảnh hoặc video đã phân tích thành công trước khi hoàn thành.';
  });
  protected readonly resultStatusFilter = signal<ResultStatusFilter>('ALL');
  protected readonly resultSearch = signal('');
  protected readonly resultPriorityFilter = signal<ResultPriorityFilter>('');
  protected readonly resultViewMode = signal<ResultViewMode>('grid');
  protected readonly hasResultFilters = computed(() =>
    Boolean(
      this.resultSearch().trim() ||
      this.resultPriorityFilter() ||
      this.resultStatusFilter() !== 'ALL',
    ),
  );
  protected readonly displayedDetections = computed(() => {
    const statusFilter = this.resultStatusFilter();
    const query = this.resultSearch().trim().toLowerCase();
    const priority = this.resultPriorityFilter();

    const matching = this.detections().filter((item) => {
      if (statusFilter !== 'ALL' && this.resultReviewGroup(item.status) !== statusFilter) {
        return false;
      }
      if (priority === 'emergency' && !item.isEmergency) {
        return false;
      }
      if (priority === 'normal' && item.isEmergency) {
        return false;
      }
      if (!query) {
        return true;
      }
      const haystack =
        `${item.title} ${item.tower} ${item.categoryCode} ${item.description}`.toLowerCase();
      return haystack.includes(query);
    });

    // Mặc định như danh sách duyệt khuyết tật: khẩn cấp trước, rồi phát hiện gần nhất trước.
    return [...matching].sort((a, b) => {
      if (a.isEmergency !== b.isEmergency) return a.isEmergency ? -1 : 1;
      return (Date.parse(b.detectedAt) || 0) - (Date.parse(a.detectedAt) || 0);
    });
  });

  /** Kích thước ảnh gốc từng thẻ phát hiện để quy đổi BBox pixel sang phần trăm chính xác. */
  private readonly detectionImageDimensions = signal<
    ReadonlyMap<string, { readonly w: number; readonly h: number }>
  >(new Map());
  protected readonly resultPage = signal(1);
  protected readonly resultPageSize = signal(12);
  protected readonly resultTotalPages = computed(() =>
    Math.max(1, Math.ceil(this.displayedDetections().length / this.resultPageSize())),
  );
  protected readonly pagedDisplayedDetections = computed(() => {
    const page = Math.min(this.resultPage(), this.resultTotalPages());
    const start = (page - 1) * this.resultPageSize();
    return this.displayedDetections().slice(start, start + this.resultPageSize());
  });

  protected readonly approvedDetectionCount = computed(
    () =>
      this.detections().filter((item) => this.resultReviewGroup(item.status) === 'Approved').length,
  );
  protected readonly rejectedDetectionCount = computed(
    () =>
      this.detections().filter((item) => this.resultReviewGroup(item.status) === 'Rejected').length,
  );
  protected readonly pendingDetectionCount = computed(
    () => this.detections().length - this.approvedDetectionCount() - this.rejectedDetectionCount(),
  );

  protected readonly selectedDetection = signal<MissionDetectionView | null>(null);
  protected readonly reviewBusy = signal(false);
  protected readonly reviewNotes = signal('');
  protected readonly resultMessage = signal('');
  protected readonly detailPanelWidth = signal(400);
  protected readonly drawerTowerDropdownOpen = signal(false);
  protected readonly drawerTowerQuery = signal('');
  protected readonly drawerAssigningTower = signal(false);
  protected readonly filteredDrawerMissionTowers = computed<readonly MissionTarget[]>(() => {
    const query = this.drawerTowerQuery().trim().toLowerCase();
    const sorted = [...(this.mission()?.targets ?? [])].sort(
      (a, b) => (a.sequence ?? 9999) - (b.sequence ?? 9999),
    );
    if (!query) return sorted;
    return sorted.filter((target) => {
      const code = (target.towerCode ?? '').toLowerCase();
      const seq =
        target.sequence !== null && target.sequence !== undefined ? String(target.sequence) : '';
      return code.includes(query) || seq.includes(query);
    });
  });
  private readonly missionMapEffect = effect(() => {
    const mission = this.mission();
    const tab = this.activeTab();
    if (!mission || tab !== 'overview') {
      this.cleanupMap();
      return;
    }
    if (this.mapInitTimer !== null) clearTimeout(this.mapInitTimer);
    this.mapInitTimer = setTimeout(() => {
      this.mapInitTimer = null;
      this.renderMissionMap();
    }, 0);
  });

  protected readonly isTelemetryActive = computed(
    () => normalizeMissionStatus(this.mission()?.status) === 'InProgress',
  );

  /** Mã và id UAV của nhiệm vụ. Computed để reload nhiệm vụ (cùng UAV) không làm tải lại / kết nối lại. */
  private readonly telemetryDroneCode = computed(() => (this.mission()?.droneCode ?? '').trim());
  private readonly telemetryDroneId = computed(() => this.mission()?.droneId ?? null);

  /**
   * Các mã drone có thể dùng làm `drone_id` khi publish MQTT (mã UAV, serial, UID Flight Controller).
   * `null` khi đang tải hồ sơ UAV.
   */
  private readonly telemetryDeviceIds = signal<readonly string[] | null>(null);
  private telemetryIdsSubscription: Subscription | null = null;

  private readonly telemetryDeviceIdsEffect = effect(() => {
    const droneId = this.telemetryDroneId();
    const droneCode = this.telemetryDroneCode();
    if (!this.isTelemetryActive()) return;
    untracked(() => this.loadTelemetryDeviceIds(droneId, droneCode));
  });

  private readonly telemetryConnectionEffect = effect(() => {
    const tab = this.activeTab();
    const deviceIds = this.telemetryDeviceIds();
    if (!this.isTelemetryActive() || tab !== 'overview' || deviceIds === null) {
      untracked(() => this.telemetryService.disconnect());
      return;
    }
    untracked(() => this.telemetryService.connect(deviceIds));
  });

  private readonly telemetryMarkerEffect = effect(() => {
    const data = this.telemetryService.telemetry();
    const isFlying = normalizeMissionStatus(this.mission()?.status) === 'InProgress';
    this.updateDroneMarker(isFlying ? data : null);
  });

  protected readonly hasLiveDronePosition = computed(() => {
    if (normalizeMissionStatus(this.mission()?.status) !== 'InProgress') return false;
    const t = this.telemetryService.telemetry();
    return t !== null && t.lat !== null && t.lng !== null && isValidCoordinate(t.lat, t.lng);
  });

  /** Cột điện của nhiệm vụ kèm số khuyết tật đã duyệt. */
  protected readonly missionTowers = computed<readonly MissionTowerItem[]>(() => {
    const approved = this.detections().filter(
      (item) =>
        item.categoryCode !== 'NORMAL' &&
        (item.status === 'Approved' || item.status === 'Accepted'),
    );
    return (this.mission()?.targets ?? []).map((t, idx) => ({
      towerId: t.towerId,
      towerCode: t.towerCode || t.towerId,
      sequence: t.sequence ?? idx + 1,
      inspectionStatus: t.inspectionStatus,
      latitude: t.latitude,
      longitude: t.longitude,
      defectCount: approved.filter((d) => d.towerId === t.towerId).length,
    }));
  });
  protected readonly towersWithDefectsCount = computed(
    () => this.missionTowers().filter((t) => t.defectCount > 0).length,
  );

  /** Lifecycle steps derived from the mission's real state (no step is assumed done). */
  protected readonly milestones = computed<readonly MissionMilestone[]>(() => {
    const m = this.mission();
    if (!m) return [];
    const status = normalizeMissionStatus(m.status);
    const teamDone =
      this.allRolesConfirmed() ||
      ['Confirmed', 'Ready', 'InProgress', 'Completed'].includes(status);
    const anomalies = this.detections().filter((item) => item.categoryCode !== 'NORMAL');
    const files = this.persistedMediaReview();
    const analysisDone =
      files !== null &&
      !files.hasIncompleteRows &&
      this.hasAnalyzedMedia() &&
      !this.mediaStatusLoadError() &&
      Array.from(files.statuses.values()).every((fileStatus) =>
        this.canShowNormalResult(fileStatus),
      );
    const resultsAvailable =
      analysisDone && !this.detectionsLoading() && !this.detectionsLoadError();
    const reviewPending = anomalies.some((item) => !this.isDetectionFinalized(item.status));
    const reviewDone = resultsAvailable && !reviewPending;
    let analysisDetail = 'Chưa có ảnh hoặc video đã phân tích';
    if (analysisDone) analysisDetail = 'Đã phân tích dữ liệu khảo sát';
    else if (this.hasAnalyzedMedia()) analysisDetail = 'Còn tệp chưa phân tích thành công';
    if (files?.hasIncompleteRows)
      analysisDetail = 'Máy chủ chưa trả đủ trạng thái phân tích của tệp khảo sát';
    if (this.mediaStatusLoadError()) analysisDetail = this.mediaStatusLoadError();

    let reviewDetail = 'Chờ kết quả phân tích';
    if (resultsAvailable) {
      if (!anomalies.length) reviewDetail = 'Không phát hiện bất thường';
      else if (reviewPending) reviewDetail = 'Còn phát hiện chờ thẩm định';
      else reviewDetail = 'Đã thẩm định các phát hiện';
    }
    if (this.detectionsLoadError()) reviewDetail = this.detectionsLoadError();
    const step = (
      key: string,
      title: string,
      detail: string,
      done: boolean,
      active: boolean,
    ): MissionMilestone => ({
      key,
      title,
      detail,
      state: done ? 'completed' : active ? 'active' : 'pending',
    });

    let teamDetail =
      this.myAssignment()?.responseStatus === 'ACCEPTED' ? 'Bạn đã xác nhận' : 'Tiếp nhận nhiệm vụ';
    if (this.isManager()) {
      teamDetail = `Đang chờ thành viên phản hồi (${m.confirmedCount ?? 0}/${m.totalRequiredCount ?? 0})`;
      if (teamDone) teamDetail = 'Các thành viên bắt buộc đã tiếp nhận';
      else if (this.postponedMember()) teamDetail = 'Có thành viên xin hoãn, chờ Quản lý xử lý';
      else if (this.isDeadlineOverdue()) teamDetail = 'Đã quá hạn xác nhận';
    }

    return [
      step(
        'assessment',
        'Đánh giá tiền nhiệm vụ',
        m.sourceAssessmentId
          ? 'Nhiệm vụ được lập từ hồ sơ đánh giá'
          : 'Không có hồ sơ đánh giá liên kết',
        !!m.sourceAssessmentId,
        false,
      ),
      step(
        'created',
        'Khởi tạo và giao nhiệm vụ',
        status === 'Draft' ? 'Chưa giao cho đội' : `Mã ${m.missionCode}`,
        status !== 'Draft',
        status === 'Draft',
      ),
      step(
        'team',
        'Đội ngũ tiếp nhận',
        teamDetail,
        teamDone,
        ['PendingAcceptance', 'Postponed'].includes(status),
      ),
      step(
        'flight',
        'Bay khảo sát hiện trường',
        status === 'InProgress'
          ? 'Đang bay ngoài hiện trường'
          : status === 'Completed'
            ? 'Chuyến bay đã hoàn tất'
            : 'Chưa cất cánh',
        status === 'Completed',
        status === 'InProgress',
      ),
      step(
        'processing',
        'Nạp dữ liệu và phát hiện khuyết tật',
        analysisDetail,
        analysisDone,
        status === 'InProgress' || status === 'Completed',
      ),
      step(
        'review',
        'Thẩm định kết quả',
        reviewDetail,
        reviewDone,
        resultsAvailable && reviewPending,
      ),
    ];
  });

  /** Share of lifecycle steps completed. */
  protected readonly progressPct = computed(() => {
    const steps = this.milestones();
    if (!steps.length) return 0;
    return Math.round((steps.filter((s) => s.state === 'completed').length / steps.length) * 100);
  });

  protected readonly emergencyReviewAvailable = signal(false);
  private audioCtx: AudioContext | null = null;
  private sirenInterval: ReturnType<typeof setInterval> | null = null;

  // Mission Maintenance Recommendations (Derived from Approved Detections or Mission Maintenance API)
  protected readonly maintenanceTasks = signal<readonly MissionMaintenanceTask[]>([]);

  private resizeStartX = 0;
  private resizeStartWidth = 400;
  private readonly handleResultDetailResizeMove = (event: PointerEvent): void => {
    const maxWidth = Math.min(800, Math.max(320, window.innerWidth - 420));
    const nextWidth = this.resizeStartWidth + this.resizeStartX - event.clientX;
    this.detailPanelWidth.set(Math.min(maxWidth, Math.max(300, Math.round(nextWidth))));
  };
  private readonly stopResultDetailResize = (): void => {
    window.removeEventListener('pointermove', this.handleResultDetailResizeMove);
    window.removeEventListener('pointerup', this.stopResultDetailResize);
  };

  constructor() {
    const id = this.route.snapshot.paramMap.get('id') ?? '';
    const tab = this.route.snapshot.queryParamMap.get('tab');
    const requestedTab = this.isTab(tab) ? tab : null;
    if (requestedTab) this.activeTab.set(this.allowedTab(requestedTab));

    // GET /users is SystemAdmin only and GET /users/assignable is SystemAdmin/Manager: other roles use the
    // names that come with the mission's assignments instead of calling an endpoint that would return 403.
    const directory = userDirectorySource(this.userRole());
    const users$: Observable<readonly UserRecord[]> | null =
      directory === 'all'
        ? this.usersApi.getAll()
        : directory === 'assignable'
          ? this.usersApi.getAssignable()
          : null;
    users$?.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (users) => this.availableUsers.set(users),
      error: (err: unknown) =>
        this.toast.error(this.errorMessage(err, 'Không thể tải danh sách nhân sự.')),
    });

    this.realtime.aiAnalysisStatus$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((event) => this.handleAiAnalysisStatus(event));
    this.realtime.missionEvents$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((event) => this.handleMissionRealtimeEvent(event));
    this.realtime.maintenanceEvents$
      ?.pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((event) => {
        const currentMission = this.mission();
        if (!currentMission) return;
        const belongsToMission =
          !event.missionId ||
          event.missionId === currentMission.id ||
          event.missionId === currentMission.missionCode;
        if (belongsToMission) {
          this.loadMaintenanceTasks(currentMission.id);
        }
      });
    this.realtime.notifications$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((notif) => {
      if (
        notif.type === 'EmergencyAlert' ||
        notif.type === 'CriticalAlert' ||
        notif.title?.toLowerCase().includes('khẩn cấp') ||
        notif.body?.toLowerCase().includes('khẩn cấp')
      ) {
        this.triggerEmergencySiren(notif.title, notif.body);
      }
      // BE có thể chỉ đẩy ReceiveNotification (xác nhận / check-in / đổi trạng thái / bảo trì / phát hiện).
      const currentMission = this.mission();
      if (!currentMission) return;
      const refType = (notif.referenceType ?? '').trim().toLowerCase();
      if (
        notif.referenceId &&
        notif.referenceId.toLowerCase() === currentMission.id.toLowerCase()
      ) {
        this.reloadMission(currentMission.id);
        this.loadAssignmentsOverview(currentMission.id);
      } else if (refType.includes('maintenanceticket') || refType.includes('maintenance')) {
        this.loadMaintenanceTasks(currentMission.id);
      } else if (refType.includes('detection') || refType.includes('anomaly')) {
        this.loadDetections(currentMission.id, true);
      }
    });

    this.destroyRef.onDestroy(() => {
      if (this.sirenInterval) {
        clearInterval(this.sirenInterval);
        this.sirenInterval = null;
      }
      if (this.audioCtx) {
        this.audioCtx.close().catch(() => undefined);
      }
      this.revokeUrls(
        [...this.mediaQueue(), ...this.processingQueue()].flatMap((media) => [
          media.url,
          media.thumbnailUrl,
        ]),
      );
      this.realtime.leaveMission(id);
      this.stopResultDetailResize();
      this.cleanupMap();
      this.telemetryIdsSubscription?.unsubscribe();
      this.telemetryService.disconnect();
    });
    this.realtime.connect();
    this.api
      .get(id)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.loading.set(false)),
      )
      .subscribe({
        next: (mission) => {
          if (!this.showAuthorizedMission(mission)) return;
          this.realtime.joinMission(id);
          this.notificationsStore?.markReadByReference('mission', mission.id);
          const mine = findMyAssignment(mission, this.auth.user()?.id);
          const needsOverviewAction = isAwaitingMyResponse(mission, mine) || this.canCheckIn();
          const targetTab = requestedTab
            ? this.allowedTab(requestedTab)
            : needsOverviewAction
              ? 'overview'
              : this.allowedTab(defaultMissionTab(this.userRole(), mission.status));
          this.activeTab.set(targetTab);
          this.selectedTargetId.set(mission.targets[0]?.towerId ?? '');
          this.loadAssignmentsOverview(mission.id);
          this.loadDetections(mission.id);
          if (['InProgress', 'Completed'].includes(normalizeMissionStatus(mission.status))) {
            this.loadMediaReviewStatuses(mission.id);
          }
          this.loadMaintenanceTasks(mission.id);
          this.loadActivities(mission.id);
        },
        error: (error: unknown) => this.showMissionLoadError(error),
      });
  }

  private showAuthorizedMission(mission: Mission): boolean {
    if (canViewMission(mission, this.userRole(), this.auth.user()?.id)) {
      if (this.mission()?.id && this.mission()?.id !== mission.id) {
        this.localCheckedInUsers.set({});
      }
      const knownCheckIns = this.localCheckedInUsers();
      const mergedTeam = mission.team?.map((member) => ({
        ...member,
        checkedInAt: member.checkedInAt ?? knownCheckIns[member.userId] ?? null,
      }));
      this.currentTime.set(Date.now());
      this.mission.set(mergedTeam ? { ...mission, team: mergedTeam } : mission);
      return true;
    }
    this.mission.set(null);
    this.error.set('Bạn không có quyền xem nhiệm vụ này.');
    return false;
  }

  private showMissionLoadError(error: unknown): void {
    this.mission.set(null);
    this.error.set(this.errorMessage(error, 'Không thể tải chi tiết nhiệm vụ.'));
  }

  /** Upload and processing are only for roles that may upload media during InProgress; defer status gate until mission loads. */
  private allowedTab(tab: MissionDetailTab): MissionDetailTab {
    if (tab !== 'upload' && tab !== 'processing') return tab;
    if (!this.canUpload()) return 'overview';
    if (this.mission() && !this.showUploadTabs()) return 'overview';
    return tab;
  }

  protected setTab(tab: MissionDetailTab): void {
    if (this.allowedTab(tab) !== tab) {
      this.activeTab.set('overview');
      return;
    }
    this.activeTab.set(tab);
    const missionId = this.mission()?.id;
    if (!missionId) return;

    if (tab === 'results' || tab === 'processing') {
      this.loadDetections(missionId);
      const hasAcceptedPending = this.processingQueue().some(
        (item) => item.accepted && item.aiPhase !== 'completed' && item.aiPhase !== 'failed',
      );
      const needsStatusRefresh =
        this.isAiProcessing() || hasAcceptedPending || this.hasSavedMediaWithoutResult();
      if (tab === 'processing' && needsStatusRefresh && !this.mediaStatusPollBlocked) {
        this.loadMediaReviewStatuses(missionId);
      }
    } else if (tab === 'maintenance') {
      this.loadMaintenanceTasks(missionId);
    } else if (tab === 'activity') {
      this.loadActivities(missionId);
    } else if (tab === 'overview') {
      this.loadAssignmentsOverview(missionId);
    }
  }

  protected selectTarget(towerId: string): void {
    this.selectedTargetId.set(towerId);
    const target = this.mission()?.targets.find((item) => item.towerId === towerId);
    if (!target || !isValidCoordinate(target.latitude, target.longitude) || !this.map) return;
    this.map.easeTo({ center: [target.longitude!, target.latitude!], duration: 500 });
  }

  private renderMissionMap(): void {
    const container = this.missionMapContainer()?.nativeElement;
    if (!container) return;

    if (this.map && this.map.getContainer() !== container) {
      this.cleanupMap();
    }

    const targets = [...this.targetsWithCoordinates()].sort(
      (a, b) => (a.sequence ?? 0) - (b.sequence ?? 0),
    );

    if (!this.map) {
      const effectiveMode = resolveLocalMapMode(
        targets.map((target) => ({ latitude: target.latitude!, longitude: target.longitude! })),
        this.mapMode(),
      );
      if (effectiveMode !== this.mapMode()) {
        this.mapMode.set(effectiveMode);
      }

      const map = createLocalGisMap(container, {
        mode: effectiveMode,
        scrollZoom: false,
        onFallbackToSchematic: () => {
          this.mapMode.set('schematic');
          if (this.map && this.routeCoords.length > 1) {
            setLocalGisRouteLine(this.map, this.routeCoords, { color: '#0284c7', width: 3 });
          }
        },
      });
      this.map = map;
      if (!map) return;

      this.mapResizeObserver = new ResizeObserver(() => {
        this.map?.resize();
      });
      this.mapResizeObserver.observe(container);
    }

    this.renderTargetsOnMap(targets);
    this.updateDroneMarker(untracked(() => this.telemetryService.telemetry()));
  }

  private renderTargetsOnMap(targets: readonly Mission['targets'][number][]): void {
    if (!this.map) return;

    this.targetMarkers.forEach((m) => m.remove());
    this.targetMarkers = [];
    this.clearMapResizeTimers();

    const coords: [number, number][] = targets.map((target) => [
      target.longitude!,
      target.latitude!,
    ]);
    this.routeCoords = coords;

    if (!coords.length) {
      setLocalGisRouteLine(this.map, []);
      fitLocalGisBounds(this.map, []);
      return;
    }

    targets.forEach((target, index) => {
      const lat = target.latitude!;
      const lng = target.longitude!;
      const sequence = target.sequence || index + 1;
      const code = target.towerCode || `Cột ${sequence}`;
      const isStart = index === 0;
      const isEnd = targets.length > 1 && index === targets.length - 1;

      const markerEl = this.createTowerMarkerElement(sequence, isStart, isEnd);
      markerEl.title = code;
      markerEl.setAttribute('aria-label', `Cột ${sequence}: ${code}`);
      markerEl.addEventListener('click', () => this.selectTarget(target.towerId));

      const popup = new Popup({ offset: 20 }).setDOMContent(
        this.createTowerPopupElement(code, lat, lng),
      );
      const marker = new Marker({ element: markerEl })
        .setLngLat([lng, lat])
        .setPopup(popup)
        .addTo(this.map!);

      this.targetMarkers.push(marker);
    });

    setLocalGisRouteLine(this.map, coords, { color: '#0284c7', width: 3 });
    fitLocalGisBounds(this.map, coords, 50, 17);
    this.mapResizeTimers.push(
      setTimeout(() => this.map?.resize(), 100),
      setTimeout(() => this.map?.resize(), 300),
    );
  }

  private createTowerMarkerElement(
    sequence: number,
    isStart = false,
    isEnd = false,
  ): HTMLDivElement {
    const wrapper = document.createElement('div');
    wrapper.className = 'custom-tower-marker';
    wrapper.style.cursor = 'pointer';

    const pin = document.createElement('div');
    pin.className = 'tower-pin';
    if (isStart) pin.classList.add('is-start');
    else if (isEnd) pin.classList.add('is-end');

    const badge = document.createElement('span');
    badge.className = 'pin-badge';
    badge.textContent = String(sequence);

    pin.append(badge);
    wrapper.append(pin);
    return wrapper;
  }

  private createTowerPopupElement(code: string, lat: number, lng: number): HTMLDivElement {
    const content = document.createElement('div');
    const title = document.createElement('strong');
    title.textContent = code;
    const coordsLine = document.createElement('div');
    coordsLine.textContent = `GPS: ${lat.toFixed(5)}, ${lng.toFixed(5)}`;
    content.append(title, coordsLine);
    return content;
  }

  /**
   * Mã UAV của nhiệm vụ luôn được nghe. Thêm serial và UID Flight Controller từ hồ sơ UAV vì drone có thể
   * publish bằng mã thiết bị của nó thay cho mã UAV. Lỗi tải hồ sơ UAV được báo rõ bằng toast.
   */
  private loadTelemetryDeviceIds(droneId: string | null, droneCode: string): void {
    this.telemetryIdsSubscription?.unsubscribe();
    this.telemetryIdsSubscription = null;
    const missionIds = droneCode ? [droneCode] : [];

    if (!droneId) {
      this.telemetryDeviceIds.set(missionIds);
      return;
    }

    this.telemetryDeviceIds.set(null);
    this.telemetryIdsSubscription = this.api.getDroneTelemetryIds(droneId).subscribe({
      next: (uavIds) => {
        const extraIds = uavIds.filter((id) => id.toUpperCase() !== droneCode.toUpperCase());
        this.telemetryDeviceIds.set([...missionIds, ...extraIds]);
      },
      error: (err: unknown) => {
        this.toast.error(this.errorMessage(err, 'Không thể tải hồ sơ UAV để nhận telemetry.'));
        this.telemetryDeviceIds.set(missionIds);
      },
    });
  }

  protected telemetryStatusLabel(): string {
    const missionStatus = normalizeMissionStatus(this.mission()?.status);
    if (missionStatus === 'Completed') return 'Đã dừng telemetry';
    if (missionStatus !== 'InProgress') return 'Chưa bắt đầu telemetry';
    switch (this.telemetryService.status()) {
      case 'connected':
        // Kết nối broker xong chưa có nghĩa là đã có gói dữ liệu của UAV này.
        return this.telemetryService.telemetry()
          ? 'Đang nhận telemetry'
          : 'Đã kết nối, chờ dữ liệu UAV';
      case 'connecting':
        return 'Đang kết nối MQTT...';
      case 'error':
        return 'Lỗi kết nối MQTT';
      default:
        return 'Đã ngắt telemetry';
    }
  }

  protected focusDroneOnMap(): void {
    if (normalizeMissionStatus(this.mission()?.status) !== 'InProgress') return;
    const t = this.telemetryService.telemetry();
    if (!this.map || !t || t.lat === null || t.lng === null || !isValidCoordinate(t.lat, t.lng))
      return;
    this.map.easeTo({
      center: [t.lng, t.lat],
      zoom: Math.max(this.map.getZoom(), 15),
      duration: 500,
    });
  }

  protected formatTelemetryTimestamp(value: string | null | undefined): string {
    const trimmed = value?.trim();
    if (!trimmed) return '—';
    let parsed: number;
    if (/^\d+$/.test(trimmed)) {
      const numeric = Number(trimmed);
      parsed = trimmed.length <= 10 ? numeric * 1000 : numeric;
    } else {
      const normalizedIso = trimmed.replace(/(\.\d{3})\d+/, '$1');
      parsed = Date.parse(normalizedIso);
    }
    if (!Number.isFinite(parsed)) return trimmed;
    return new Intl.DateTimeFormat('vi-VN', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(parsed);
  }

  private updateDroneMarker(data: DroneTelemetry | null): void {
    if (
      !this.map ||
      !data ||
      data.lat === null ||
      data.lng === null ||
      !isValidCoordinate(data.lat, data.lng)
    ) {
      this.droneMarker?.remove();
      this.droneMarker = null;
      return;
    }

    const titleText = data.droneId ? `UAV ${data.droneId}` : 'Vị trí UAV trực tiếp';
    if (!this.droneMarker) {
      const wrapper = this.createDroneMarkerElement();
      wrapper.title = titleText;
      wrapper.setAttribute('aria-label', titleText);
      this.droneMarker = new Marker({ element: wrapper, anchor: 'center' })
        .setLngLat([data.lng, data.lat])
        .addTo(this.map);
    } else {
      this.droneMarker.setLngLat([data.lng, data.lat]);
      const el = this.droneMarker.getElement();
      el.title = titleText;
      el.setAttribute('aria-label', titleText);
    }

    if (!this.targetsWithCoordinates().length && !this.hasFocusedDroneOnce) {
      this.hasFocusedDroneOnce = true;
      this.map.easeTo({
        center: [data.lng, data.lat],
        zoom: Math.max(this.map.getZoom(), 15),
        duration: 500,
      });
    }
  }

  private createDroneMarkerElement(): HTMLDivElement {
    const svgNs = 'http://www.w3.org/2000/svg';
    const makeSvgEl = (tag: string, attrs: Record<string, string>) => {
      const node = document.createElementNS(svgNs, tag);
      for (const [k, v] of Object.entries(attrs)) {
        node.setAttribute(k, v);
      }
      return node;
    };

    const wrapper = document.createElement('div');
    wrapper.className = 'drone-live-marker';
    wrapper.setAttribute('role', 'img');
    wrapper.setAttribute('aria-label', 'Vị trí UAV trực tiếp');

    const pulse = document.createElement('span');
    pulse.className = 'drone-live-pulse';

    const iconBadge = document.createElement('span');
    iconBadge.className = 'drone-live-icon';
    const svg = makeSvgEl('svg', {
      viewBox: '0 0 24 24',
      width: '16',
      height: '16',
      'aria-hidden': 'true',
    });
    svg.append(
      makeSvgEl('line', {
        x1: '5',
        y1: '5',
        x2: '19',
        y2: '19',
        stroke: 'currentColor',
        'stroke-width': '2',
        'stroke-linecap': 'round',
      }),
      makeSvgEl('line', {
        x1: '19',
        y1: '5',
        x2: '5',
        y2: '19',
        stroke: 'currentColor',
        'stroke-width': '2',
        'stroke-linecap': 'round',
      }),
      makeSvgEl('circle', {
        cx: '5',
        cy: '5',
        r: '3',
        fill: 'none',
        stroke: '#38bdf8',
        'stroke-width': '1.8',
      }),
      makeSvgEl('circle', {
        cx: '19',
        cy: '5',
        r: '3',
        fill: 'none',
        stroke: '#38bdf8',
        'stroke-width': '1.8',
      }),
      makeSvgEl('circle', {
        cx: '5',
        cy: '19',
        r: '3',
        fill: 'none',
        stroke: '#38bdf8',
        'stroke-width': '1.8',
      }),
      makeSvgEl('circle', {
        cx: '19',
        cy: '19',
        r: '3',
        fill: 'none',
        stroke: '#38bdf8',
        'stroke-width': '1.8',
      }),
      makeSvgEl('rect', {
        x: '9.2',
        y: '8',
        width: '5.6',
        height: '8',
        rx: '2.4',
        fill: 'currentColor',
      }),
      makeSvgEl('circle', { cx: '12', cy: '9.8', r: '1.1', fill: '#0f172a' }),
    );
    iconBadge.appendChild(svg);

    wrapper.append(pulse, iconBadge);
    return wrapper;
  }

  private clearMapResizeTimers(): void {
    for (const timer of this.mapResizeTimers) {
      clearTimeout(timer);
    }
    this.mapResizeTimers = [];
  }

  private cleanupMap(): void {
    if (this.mapInitTimer !== null) {
      clearTimeout(this.mapInitTimer);
      this.mapInitTimer = null;
    }
    this.clearMapResizeTimers();
    this.mapResizeObserver?.disconnect();
    this.mapResizeObserver = null;
    this.targetMarkers.forEach((m) => m.remove());
    this.targetMarkers = [];
    this.droneMarker?.remove();
    this.droneMarker = null;
    this.hasFocusedDroneOnce = false;
    this.routeCoords = [];
    if (this.map) {
      this.map.remove();
      this.map = null;
    }
  }

  protected chooseMedia(event: Event): void {
    const input = event.target as HTMLInputElement;
    if (this.isUploadLockedByProcessing()) {
      input.value = '';
      this.toast.warning('Đang xử lý AI, vui lòng chờ hoàn tất trước khi chọn thêm tệp.');
      return;
    }
    const files = Array.from(input.files ?? []);
    this.setMediaFiles(files);
    input.value = '';
  }

  protected onMediaDragOver(event: DragEvent): void {
    event.preventDefault();
    if (this.isUploadLockedByProcessing()) return;
    this.dragActive.set(true);
  }

  protected onMediaDragLeave(event: DragEvent): void {
    event.preventDefault();
    this.dragActive.set(false);
  }

  protected onMediaDrop(event: DragEvent): void {
    event.preventDefault();
    this.dragActive.set(false);
    if (this.isUploadLockedByProcessing()) {
      this.toast.warning('Đang xử lý AI, vui lòng chờ hoàn tất trước khi tải thêm tệp.');
      return;
    }
    this.setMediaFiles(Array.from(event.dataTransfer?.files ?? []));
  }

  private setMediaFiles(files: readonly File[]): void {
    if (!files.length) return;

    const startIndex = this.mediaQueue().length;
    const previews = files.map((file, index) => {
      const kind: MediaKind = file.type.startsWith('video/') ? 'video' : 'image';
      const url = URL.createObjectURL(file);
      return {
        id: `${Date.now()}-${startIndex + index}-${file.name}`,
        file,
        url,
        thumbnailUrl: kind === 'image' ? url : '',
        kind,
        name: file.name,
        size: this.formatBytes(file.size),
        resolution: 'Đang đọc...',
        fps: kind === 'video' ? '30 FPS' : '-',
        duration: kind === 'video' ? 'Đang đọc...' : '-',
        durationSeconds: 0,
        status: 'Sẵn sàng gửi AI',
        progress: 0,
        gpsLat: null,
        gpsLng: null,
        capturedAt: null,
      } satisfies MissionMediaPreview;
    });

    this.mediaQueue.update((items) => [...items, ...previews]);
    this.activeMediaId.set(previews[0]?.id ?? this.activeMediaId());
    this.uploadProgress.set(0);
    this.uploadMessage.set('');
    this.aiPipelineFailedStep.set(0);
    if (!this.isAiProcessing()) {
      this.aiPipelineStep.set(0);
    }
    this.selectedDetection.set(null);

    previews.forEach((media) => {
      if (media.kind === 'image') {
        this.readImageMetadata(media.id, media.url);
        void this.inspectImageExifMetadata(media.id, media.file);
        if (media.file && media.file.size < 4 * 1024 * 1024) {
          const reader = new FileReader();
          reader.onload = () => {
            const dataUrl = reader.result as string;
            if (dataUrl) {
              this.updateMedia(media.id, { url: dataUrl, thumbnailUrl: dataUrl });
            }
          };
          reader.readAsDataURL(media.file);
        }
      } else {
        this.extractVideoThumbnail(media.id, media.url);
      }
    });
  }

  private async inspectImageExifMetadata(mediaId: string, file: File): Promise<void> {
    const exif = await extractImageExifMetadata(file);
    if (this.destroyRef.destroyed) return;

    this.mediaQueue.update((items) =>
      items.map((item) =>
        item.id === mediaId
          ? {
              ...item,
              gpsLat: exif.latitude,
              gpsLng: exif.longitude,
              capturedAt: exif.capturedAt,
            }
          : item,
      ),
    );
  }

  protected selectMedia(id: string): void {
    this.activeMediaId.set(id);
  }

  protected openMediaPreview(media: MissionMediaPreview, event?: Event): void {
    event?.stopPropagation();
    this.lightboxMedia.set(media);
  }

  protected closeMediaPreview(): void {
    this.lightboxMedia.set(null);
  }

  private revokeUrls(urls: Iterable<string>): void {
    const seen = new Set<string>();
    for (const url of urls) {
      if (!url.startsWith('blob:') || seen.has(url)) continue;
      seen.add(url);
      URL.revokeObjectURL(url);
    }
  }

  protected clearMediaQueue(): void {
    if (this.isUploadLockedByProcessing()) return;
    this.clearUploadDraft();
  }

  private clearUploadDraft(): void {
    const activeProcessingUrls = new Set(
      this.processingQueue().flatMap((media) => [media.url, media.thumbnailUrl]),
    );
    this.revokeUrls(
      this.mediaQueue()
        .flatMap((media) => [media.url, media.thumbnailUrl])
        .filter((url) => !activeProcessingUrls.has(url)),
    );
    this.mediaQueue.set([]);
    this.activeMediaId.set('');
    this.lightboxMedia.set(null);
    this.uploadProgress.set(0);
    this.uploadMessage.set('');
  }

  /** Xóa hàng đợi hiện tại, đặt lại trạng thái pipeline AI và đưa người dùng về tab tải tệp mới. */
  protected resetAndReupload(): void {
    if (this.isUploadClosed()) return;
    this.isAiProcessing.set(false);
    this.isAiProcessingComplete.set(false);
    this.aiPipelineStatusText.set('');
    this.revokeUrls(
      [...this.mediaQueue(), ...this.processingQueue()].flatMap((media) => [
        media.url,
        media.thumbnailUrl,
      ]),
    );
    this.mediaQueue.set([]);
    this.processingQueue.set([]);
    this.activeMediaId.set('');
    this.lightboxMedia.set(null);
    this.uploadProgress.set(0);
    this.uploadMessage.set('');
    this.aiPipelineStep.set(0);
    this.aiPipelineFailedStep.set(0);
    this.setTab('upload');
  }

  protected removeMedia(id: string, event?: Event): void {
    event?.stopPropagation();
    if (this.isUploadLockedByProcessing()) return;
    const removed = this.mediaQueue().find((media) => media.id === id);
    if (removed) {
      const activeProcessingUrls = new Set(
        this.processingQueue().flatMap((media) => [media.url, media.thumbnailUrl]),
      );
      this.revokeUrls(
        [removed.url, removed.thumbnailUrl].filter((url) => !activeProcessingUrls.has(url)),
      );
    }
    const nextQueue = this.mediaQueue().filter((media) => media.id !== id);
    this.mediaQueue.set(nextQueue);
    if (this.activeMediaId() === id) this.activeMediaId.set(nextQueue[0]?.id ?? '');
    if (this.lightboxMedia()?.id === id) this.lightboxMedia.set(null);
    if (!nextQueue.length) {
      this.uploadProgress.set(0);
      this.uploadMessage.set('');
    }
  }

  protected onVideoMetadata(event: Event, id?: string): void {
    const video = event.target as HTMLVideoElement;
    const media = id ? this.mediaQueue().find((item) => item.id === id) : this.selectedMedia();
    if (!media || media.kind !== 'video') return;

    const durSec = Math.round(video.duration || 60);
    this.updateMedia(media.id, {
      resolution:
        video.videoWidth && video.videoHeight
          ? `${video.videoWidth} x ${video.videoHeight}`
          : '1920 x 1080',
      duration: Number.isFinite(video.duration) ? this.formatTime(video.duration) : '01:00',
      durationSeconds: durSec,
      fps: '30 FPS',
    });
  }

  private extractVideoThumbnail(id: string, url: string): void {
    const video = document.createElement('video');
    video.preload = 'metadata';
    video.muted = true;
    video.src = url;

    video.onloadedmetadata = () => {
      const dur = Math.round(video.duration || 60);
      const res =
        video.videoWidth && video.videoHeight
          ? `${video.videoWidth} x ${video.videoHeight}`
          : '1920 x 1080';
      this.updateMedia(id, {
        resolution: res,
        duration: this.formatTime(dur),
        durationSeconds: dur,
        fps: '30 FPS',
      });
      video.currentTime = Math.min(1.0, dur / 4);
    };

    video.onseeked = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = Math.min(480, video.videoWidth || 480);
        canvas.height = Math.min(270, video.videoHeight || 270);
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
          const thumb = canvas.toDataURL('image/jpeg', 0.85);
          this.updateMedia(id, { thumbnailUrl: thumb });
        }
      } catch {
        this.updateMedia(id, { thumbnailUrl: '' });
      }
    };
  }

  protected uploadSelectedMedia(): void {
    if (this.isUploadLockedByProcessing() || !this.canUpload() || this.isUploadClosed()) return;
    if (this.isLinearUploadBlocked()) {
      this.uploadMessage.set(
        'Chỉ có thể tải ảnh/video khi nhiệm vụ đang thực hiện (sau khi bấm Bắt đầu nhiệm vụ).',
      );
      return;
    }
    const media = this.mediaQueue().filter((item) => !item.accepted);
    const missionId = this.mission()?.id;
    if (!media.length || !missionId) return;

    const batchIds = new Set(media.map((item) => item.id));
    const activeDraftUrls = new Set(
      this.mediaQueue().flatMap((item) => [item.url, item.thumbnailUrl]),
    );
    this.revokeUrls(
      this.processingQueue()
        .filter((item) => !batchIds.has(item.id))
        .flatMap((item) => [item.url, item.thumbnailUrl])
        .filter((url) => !activeDraftUrls.has(url)),
    );

    this.uploadBusy.set(true);
    this.uploadProgress.set(0);
    this.isAiProcessingComplete.set(false);
    this.isAiProcessing.set(true);
    this.aiPipelineFailedStep.set(0);
    this.aiPipelineStep.set(1);
    this.aiPipelineStatusText.set('');
    this.uploadMessage.set('Đang tải tệp lên máy chủ AI Inspection...');
    this.aiStatusEvents.clear();
    const uploadingBatch = media.map(
      (item): MissionMediaPreview => ({
        ...item,
        status: 'Đang tải lên',
        progress: 0,
      }),
    );
    this.processingQueue.set(uploadingBatch);
    this.mediaQueue.update((items) =>
      items.map((item) =>
        item.accepted ? item : { ...item, status: 'Đang tải lên', progress: 0 },
      ),
    );

    const totalBytes = media.reduce((sum, item) => sum + item.file.size, 0) || 1;
    let uploadedBytes = 0;
    let duplicates = 0;
    let acceptedCount = 0;

    from(media)
      .pipe(
        concatMap((item) =>
          this.api
            .uploadMedia(missionId, item.file, {
              latitude: item.gpsLat ?? undefined,
              longitude: item.gpsLng ?? undefined,
              capturedAt: item.capturedAt ?? undefined,
            })
            .pipe(
              tap((event) => {
                if (event.type === HttpEventType.UploadProgress) {
                  const itemTotal = event.total || item.file.size || 1;
                  this.uploadProgress.set(
                    Math.min(100, Math.round(((uploadedBytes + event.loaded) / totalBytes) * 100)),
                  );
                  this.updateMedia(item.id, {
                    status: 'Đang tải lên',
                    progress: Math.round((event.loaded / itemTotal) * 100),
                  });
                } else if (event.type === HttpEventType.Response) {
                  uploadedBytes += item.file.size;
                  const receipt = event.body;
                  const isDuplicate = receipt?.duplicate === true;
                  const isRejected = !receipt?.accepted;
                  if (isDuplicate) duplicates++;
                  const isAccepted = !isDuplicate && !isRejected;
                  if (isAccepted) acceptedCount++;

                  let statusText = 'Đã tải lên, chờ phân tích';
                  if (isDuplicate) {
                    statusText = 'Tệp đã có trong nhiệm vụ';
                  } else if (isRejected) {
                    statusText = 'Tệp không hợp lệ';
                  } else if (!receipt?.mediaId && !receipt?.requestId) {
                    statusText = 'Đã tải lên, chưa có mã theo dõi';
                  }

                  this.updateMedia(item.id, {
                    status: statusText,
                    progress: 100,
                    accepted: isAccepted,
                    mediaId: isAccepted ? receipt?.mediaId : undefined,
                    requestId: isAccepted ? receipt?.requestId : undefined,
                    aiPhase:
                      isAccepted && (receipt?.mediaId || receipt?.requestId)
                        ? 'waiting'
                        : undefined,
                  });
                  const cachedEvent =
                    this.aiStatusEvents.get(receipt?.mediaId ?? '') ??
                    this.aiStatusEvents.get(receipt?.requestId ?? '');
                  if (isAccepted && cachedEvent) this.handleAiAnalysisStatus(cachedEvent);
                }
              }),
            ),
        ),
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.uploadBusy.set(false)),
      )
      .subscribe({
        complete: () => {
          if (this.destroyRef.destroyed) return;
          this.uploadBusy.set(false);
          // Làm sạch hàng đợi chọn tệp ở tab Tải dữ liệu; vẫn giữ danh sách theo dõi ở processingQueue().
          this.mediaQueue.set([]);
          this.activeMediaId.set('');
          this.lightboxMedia.set(null);
          this.uploadProgress.set(0);
          this.uploadMessage.set('');
          // Dừng pipeline ngay tại bước Tải dữ liệu nếu 100% tệp bị trùng hoặc không hợp lệ.
          if (acceptedCount === 0) {
            this.isAiProcessing.set(false);
            this.isAiProcessingComplete.set(false);
            this.aiPipelineStep.set(1);
            this.aiPipelineFailedStep.set(1);
            this.aiPipelineStatusText.set('');
            this.toast.warning('Không có tệp mới hợp lệ để phân tích AI.');
            this.setTab('processing');
            return;
          }

          this.aiPipelineFailedStep.set(0);
          if (duplicates > 0) {
            this.toast.info(
              `Đã tải lên ${acceptedCount}/${media.length} tệp hợp lệ, bỏ qua ${duplicates} tệp trùng.`,
            );
          }
          this.updateAiPipelineFromMedia();
          this.setTab('processing');
        },
        error: (error: unknown) => {
          this.isAiProcessing.set(false);
          this.isAiProcessingComplete.set(false);
          this.aiPipelineStep.set(1);
          this.aiPipelineFailedStep.set(1);
          this.aiPipelineStatusText.set('');
          const markFailed = (item: MissionMediaPreview): MissionMediaPreview =>
            item.accepted || item.progress === 100 ? item : { ...item, status: 'Tải lên lỗi' };
          this.processingQueue.update((items) => items.map(markFailed));
          this.mediaQueue.update((items) => items.filter((item) => !item.accepted).map(markFailed));
          const message = this.errorMessage(error, 'Không thể tải tệp lên. Vui lòng thử lại.');
          this.uploadMessage.set(message);
          this.toast.error(message);
        },
      });
  }

  // JUMP TO DETECTION & VIDEO SEEK
  protected jumpToDetection(detection: MissionDetectionView): void {
    // Quản lý dùng cùng trang chi tiết nhưng chỉ xem kết quả.
    if (detection.categoryCode !== 'NORMAL' && (this.canReview() || this.isManager())) {
      const missionId = this.mission()?.id;
      const returnUrl = missionId ? `/missions/${missionId}?tab=results` : '/missions';
      const missionQueueIds = this.displayedDetections()
        .filter((item) => item.categoryCode !== 'NORMAL')
        .map((item) => item.id)
        .filter((id) => Boolean(id));
      void this.router.navigate(['/ai-review', detection.id], {
        queryParams: { returnUrl },
        state: {
          missionQueueIds,
          missionId: missionId ?? '',
          missionTargets: this.mission()?.targets ?? [],
        },
      });
      return;
    }

    if (this.selectedDetection()?.id === detection.id) {
      this.closeDetectionDetail();
      return;
    }
    this.selectedDetection.set(detection);
    this.reviewNotes.set(detection.notes);
    this.resultMessage.set('');
    this.drawerTowerDropdownOpen.set(false);
    this.drawerTowerQuery.set('');
  }

  protected formatDetectionVideoTime(detection: MissionDetectionView | null): string {
    if (!detection || !this.isVideoDetection(detection)) return '';
    if (detection.timestampLabel && detection.timestampLabel !== '—') {
      return detection.timestampLabel;
    }
    if (
      typeof detection.timestampSeconds === 'number' &&
      Number.isFinite(detection.timestampSeconds)
    ) {
      const sec = Math.max(0, Math.round(detection.timestampSeconds));
      return `${sec} giây (${this.formatTime(sec)})`;
    }
    return '';
  }

  protected toggleDrawerTowerDropdown(): void {
    if (this.drawerAssigningTower()) return;
    this.drawerTowerDropdownOpen.update((open) => !open);
  }

  protected onDrawerTowerQueryInput(value: string): void {
    this.drawerTowerQuery.set(value);
  }

  protected assignTowerInDrawer(detection: MissionDetectionView, tower: MissionTarget): void {
    if (!tower.towerId || this.drawerAssigningTower()) return;
    this.drawerTowerDropdownOpen.set(false);
    if (tower.towerId === detection.towerId) return;

    this.drawerAssigningTower.set(true);
    this.resultMessage.set('');
    this.api
      .assignDetectionTower(detection.id, tower.towerId)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.drawerAssigningTower.set(false)),
      )
      .subscribe({
        next: (result) => {
          const nextTowerCode = result.towerCode || tower.towerCode || 'Đã gắn cột';
          const updated: MissionDetectionView = {
            ...detection,
            towerId: result.towerId,
            tower: nextTowerCode,
          };
          this.selectedDetection.set(updated);
          this.detections.update((items) =>
            items.map((it) => (it.id === updated.id ? updated : it)),
          );
          this.resultMessage.set(`Đã gán cột ${nextTowerCode} cho khuyết tật.`);
          this.toast.success(`Đã gán cột ${nextTowerCode}.`);
        },
        error: (err: unknown) => {
          const msg = this.errorMessage(err, 'Không thể gán cột điện cho khuyết tật.');
          this.resultMessage.set(msg);
          this.toast.error(msg);
        },
      });
  }

  protected closeDetectionDetail(): void {
    this.selectedDetection.set(null);
    this.reviewNotes.set('');
    this.resultMessage.set('');
    this.drawerTowerDropdownOpen.set(false);
    this.drawerTowerQuery.set('');
  }

  protected reviewDetection(decision: DetectionReviewDecision): void {
    const selected = this.selectedDetection();
    const missionId = this.mission()?.id;
    if (
      !selected ||
      !missionId ||
      !this.canReview() ||
      this.reviewBusy() ||
      this.isDetectionFinalized(selected.status)
    )
      return;

    this.reviewBusy.set(true);
    this.resultMessage.set('');
    const backendStatus: 'Approved' | 'Rejected' =
      decision === 'Approved' ? 'Approved' : 'Rejected';

    this.api
      .reviewDetection(missionId, selected.id, {
        status: backendStatus,
        reviewNotes: this.reviewNotes(),
      })
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.reviewBusy.set(false)),
      )
      .subscribe({
        next: () => {
          const updated: MissionDetectionView = {
            ...selected,
            status: backendStatus,
            notes: this.reviewNotes(),
          };
          this.selectedDetection.set(updated);
          this.detections.update((items) =>
            items.map((item) => (item.id === updated.id ? updated : item)),
          );
          if (selected.categoryCode === 'NORMAL') {
            this.resultMessage.set(
              backendStatus === 'Approved'
                ? 'Đã xác nhận kết quả thẩm định ảnh.'
                : 'Đã từ chối kết quả phân tích ảnh.',
            );
          } else {
            this.resultMessage.set(
              backendStatus === 'Approved' ? 'Đã xác nhận khuyết tật.' : 'Đã từ chối phát hiện AI.',
            );
          }
          this.loadMaintenanceTasks(missionId);
        },
        error: (err: unknown) => {
          const message = this.errorMessage(
            err,
            'Không thể thẩm định kết quả phát hiện khuyết tật.',
          );
          this.resultMessage.set(message);
          this.toast.error(message);
        },
      });
  }

  protected setReviewNotes(value: string): void {
    this.reviewNotes.set(value);
  }

  protected refreshDetections(): void {
    const missionId = this.mission()?.id;
    if (missionId) this.loadDetections(missionId);
  }

  protected goToResultPage(page: number): void {
    const nextPage = this.clampPage(page, this.resultTotalPages(), this.resultPage());
    if (nextPage === this.resultPage()) return;
    this.resultPage.set(nextPage);
    this.selectedDetection.set(null);
  }

  protected startResultDetailResize(event: PointerEvent): void {
    event.preventDefault();
    this.resizeStartX = event.clientX;
    this.resizeStartWidth = this.detailPanelWidth();
    window.addEventListener('pointermove', this.handleResultDetailResizeMove);
    window.addEventListener('pointerup', this.stopResultDetailResize);
  }

  protected acceptMemberAssignment(assignment: MissionAssignment): void {
    const currentMission = this.mission();
    if (!currentMission || this.actionBusy()) return;
    if (isConfirmationDeadlineExpired(currentMission, Date.now())) {
      this.toast.warning('Đã quá hạn xác nhận nhiệm vụ.');
      return;
    }
    if (!this.canAcceptMemberAssignment(assignment) || !this.canRespondTo(assignment)) {
      this.toast.warning('Bạn không thể xác nhận phân công này.');
      return;
    }
    this.actionBusy.set(true);

    this.api
      .acceptAssignment(currentMission.id)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.actionBusy.set(false)),
      )
      .subscribe({
        next: (updated) => {
          this.mission.set(updated);
          this.toast.success('Bạn đã xác nhận nhiệm vụ.');
        },
        error: (err: unknown) => this.toast.error(this.errorMessage(err)),
      });
  }

  protected openPostponeModal(assignment?: MissionAssignment): void {
    if (assignment && !this.canPostponeMemberAssignment(assignment)) {
      this.toast.warning('Bạn chỉ có thể báo hoãn phân công của mình.');
      return;
    }
    this.selectedAssignmentToPostpone.set(assignment ?? null);
    this.postponeReason.set('');
    this.showPostponeModal.set(true);
  }

  protected closePostponeModal(): void {
    this.showPostponeModal.set(false);
    this.selectedAssignmentToPostpone.set(null);
  }

  protected submitPostpone(): void {
    const currentMission = this.mission();
    const reason = this.postponeReason().trim();
    if (!currentMission || !reason) return;
    this.actionBusy.set(true);

    const assignment = this.selectedAssignmentToPostpone();
    const role = assignment?.assignmentRole || 'INSPECTOR';

    this.api
      .postponeAssignment(currentMission.id, reason)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.actionBusy.set(false)),
      )
      .subscribe({
        next: (updated) => {
          this.mission.set(updated);
          this.showPostponeModal.set(false);
          this.toast.success(
            `Đã gửi yêu cầu hoãn vai trò ${assignmentRoleLabel(role)} tới Quản lý.`,
          );
        },
        error: (err: unknown) => this.toast.error(this.errorMessage(err)),
      });
  }

  protected async checkInFlight(): Promise<void> {
    const currentMission = this.mission();
    if (!currentMission || this.actionBusy()) return;
    if (!this.canCheckIn()) {
      this.toast.warning('Chỉ Inspector được phân công mới có thể check-in.');
      return;
    }
    const towerOne = findTowerOneForCheckIn(currentMission);
    if (!towerOne) {
      this.toast.error('Cột điện số 1 chưa có tọa độ GPS, không thể check-in.');
      return;
    }
    this.actionBusy.set(true);
    let position: { readonly latitude: number; readonly longitude: number };
    try {
      position = await acquireCurrentGpsPosition();
    } catch {
      this.actionBusy.set(false);
      this.toast.error('Vui lòng bật định vị GPS để check-in tại điểm bay.');
      return;
    }

    const distance = haversineDistanceMeters(
      position.latitude,
      position.longitude,
      towerOne.latitude,
      towerOne.longitude,
    );
    // Chỉ pre-check khi BE đã trả bán kính; nếu không, để BE kiểm tra theo SystemSettings.
    const checkInRadius = checkInRadiusOf(currentMission);
    if (checkInRadius !== null && distance > checkInRadius) {
      this.actionBusy.set(false);
      const meters = Math.max(Math.round(distance), checkInRadius + 1);
      this.toast.error(`Cách Cột 1 khoảng ${meters}m, vượt giới hạn ${checkInRadius}m.`);
      return;
    }

    this.api
      .checkIn(currentMission.id, position)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.actionBusy.set(false)),
      )
      .subscribe({
        next: () => {
          const checkedInAt = new Date().toISOString();
          const uid = this.auth.user()?.id;
          if (uid) {
            this.localCheckedInUsers.update((curr) => ({
              ...curr,
              [uid]: curr[uid] ?? checkedInAt,
            }));
          }
          this.mission.update((curr) =>
            curr
              ? {
                  ...curr,
                  team: curr.team?.map((member) =>
                    member.userId === uid
                      ? { ...member, checkedInAt: member.checkedInAt ?? checkedInAt }
                      : member,
                  ),
                }
              : null,
          );
          this.toast.success('Check-in thành công.');
          this.reloadMission(currentMission.id);
        },
        error: (err: unknown) => {
          const uid = this.auth.user()?.id;
          if (uid && readBackendError(err).code === 'DUPLICATE_CHECK_IN') {
            this.localCheckedInUsers.update((curr) => ({
              ...curr,
              [uid]: curr[uid] ?? new Date().toISOString(),
            }));
          }
          this.toast.error(this.errorMessage(err, 'Không thể check-in tại điểm bay.'));
        },
      });
  }

  /** Thao tác đang chờ người dùng xác nhận trong hộp thoại (hộp thoại không đóng khi bấm nền mờ). */
  protected readonly pendingConfirm = signal<{
    readonly key: MissionConfirmKey;
    readonly assignment?: MissionAssignment;
  } | null>(null);
  protected readonly confirmCopy = computed(() => {
    const pending = this.pendingConfirm();
    return pending ? MISSION_CONFIRMATIONS[pending.key] : null;
  });

  protected askConfirm(key: MissionConfirmKey, assignment?: MissionAssignment): void {
    this.pendingConfirm.set({ key, assignment });
  }

  protected cancelConfirm(): void {
    this.pendingConfirm.set(null);
  }

  protected runConfirm(): void {
    const pending = this.pendingConfirm();
    this.pendingConfirm.set(null);
    if (!pending) return;
    switch (pending.key) {
      case 'accept':
        if (pending.assignment) this.acceptMemberAssignment(pending.assignment);
        break;
      case 'checkIn':
        void this.checkInFlight();
        break;
      case 'start':
        this.startFlight();
        break;
      case 'complete':
        this.completeFlight();
        break;
      case 'confirmDraft':
        this.confirmDraftAndNotify();
        break;
      case 'resume':
        this.resumeMission();
        break;
      case 'approveDetection':
        this.reviewDetection('Approved');
        break;
      case 'rejectDetection':
        this.reviewDetection('Rejected');
        break;
    }
  }

  protected startFlight(): void {
    const currentMission = this.mission();
    if (!currentMission) return;
    const blocker = this.startBlocker();
    if (blocker) {
      this.toast.warning(blocker);
      return;
    }
    this.actionBusy.set(true);

    this.api
      .start(currentMission.id)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.actionBusy.set(false)),
      )
      .subscribe({
        next: () => {
          // Kết nối telemetry chỉ sau khi đọc được trạng thái InProgress thật từ máy chủ.
          this.reloadMission(currentMission.id);
          this.loadActivities(currentMission.id);
          this.toast.success('Đã bắt đầu nhiệm vụ. Trạng thái: Đang thực hiện.');
        },
        error: (err: unknown) => {
          // REQUIRED_ACCEPTANCE_PENDING, MISSION_START_TOO_EARLY, DRONE_IN_USE, ... (Vietnamese).
          this.toast.error(this.errorMessage(err, 'Không thể bắt đầu nhiệm vụ.'));
          this.reloadMission(currentMission.id);
        },
      });
  }

  protected completeFlight(): void {
    const currentMission = this.mission();
    if (
      !currentMission ||
      normalizeMissionStatus(currentMission.status) !== 'InProgress' ||
      this.actionBusy() ||
      !this.canOperateFlight()
    )
      return;
    const blocker = this.completionBlocker();
    if (blocker) {
      this.toast.warning(blocker);
      return;
    }
    this.actionBusy.set(true);

    this.api
      .complete(currentMission.id)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.actionBusy.set(false)),
      )
      .subscribe({
        next: () => {
          // Sau khi máy chủ chấp nhận, khóa thao tác lặp trong lúc tải lại giờ hoàn thành thật.
          this.mission.update((current) => (current ? { ...current, status: 'Completed' } : null));
          this.reloadMission(currentMission.id);
          this.loadActivities(currentMission.id);
          this.toast.success('Đã hoàn thành nhiệm vụ.');
        },
        error: (err: unknown) => this.toast.error(this.errorMessage(err)),
      });
  }

  protected openReassignModal(assignment: MissionAssignment): void {
    this.selectedAssignmentToReassign.set(assignment);
    this.reassignReason.set('');
    const pool = this.reassignCandidatePool();
    const candidate = pool.find((u) => u.id !== assignment.userId) || pool[0];
    this.reassignNewUserId.set(candidate?.id || '');
    this.showReassignModal.set(true);
  }

  protected closeReassignModal(): void {
    this.showReassignModal.set(false);
    this.selectedAssignmentToReassign.set(null);
  }

  protected submitReassign(): void {
    const currentMission = this.mission();
    const assignment = this.selectedAssignmentToReassign();
    const newUserId = this.reassignNewUserId();
    const reason = this.reassignReason().trim();
    if (!currentMission || !assignment || !newUserId || this.actionBusy()) return;

    this.actionBusy.set(true);
    this.api
      .reassignAssignment(currentMission.id, assignment.id, newUserId, reason)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.actionBusy.set(false)),
      )
      .subscribe({
        next: (updated) => {
          this.mission.set(updated);
          this.showReassignModal.set(false);
          const newUser = this.availableUsers().find((u) => u.id === newUserId);
          const newName = newUser?.fullName || newUser?.email || 'Thành viên mới';
          this.toast.success(
            `Đã tái phân công vai trò ${assignmentRoleLabel(assignment.assignmentRole)} cho ${newName}.`,
          );
          // The backend revokes the old assignment and creates a new one (new id): reload the member list.
          this.loadAssignmentsOverview(currentMission.id);
        },
        error: (err: unknown) => {
          const notFound = err instanceof HttpErrorResponse && err.status === 404;
          this.toast.error(
            notFound
              ? 'Phân công này không còn tồn tại. Danh sách thành viên đã được tải lại.'
              : this.errorMessage(err, 'Không thể tái phân công nhân sự.'),
          );
          if (notFound) {
            this.showReassignModal.set(false);
            this.reloadMission(currentMission.id);
          }
        },
      });
  }

  protected openSuspendModal(): void {
    this.suspendReason.set('');
    this.showSuspendModal.set(true);
  }

  protected closeSuspendModal(): void {
    this.showSuspendModal.set(false);
  }

  protected submitSuspend(): void {
    const currentMission = this.mission();
    const reason = this.suspendReason().trim();
    if (!currentMission || !reason) return;
    this.actionBusy.set(true);

    this.api
      .suspendMission(currentMission.id, reason)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.actionBusy.set(false)),
      )
      .subscribe({
        next: (updated) => {
          this.mission.set(updated);
          this.showSuspendModal.set(false);
          this.toast.success('Đã tạm đình chỉ nhiệm vụ.');
        },
        error: (err: unknown) => this.toast.error(this.errorMessage(err)),
      });
  }

  protected resumeMission(): void {
    const currentMission = this.mission();
    if (!currentMission) return;
    this.actionBusy.set(true);

    this.api
      .resumeMission(currentMission.id)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.actionBusy.set(false)),
      )
      .subscribe({
        next: (updated) => {
          this.mission.set(updated);
          this.toast.success('Đã khôi phục nhiệm vụ thành công.');
        },
        error: (err: unknown) => this.toast.error(this.errorMessage(err)),
      });
  }

  protected openCancelModal(): void {
    this.cancelReason.set('');
    this.showCancelModal.set(true);
  }

  protected closeCancelModal(): void {
    this.showCancelModal.set(false);
  }

  protected submitCancel(): void {
    const currentMission = this.mission();
    const reason = this.cancelReason().trim();
    if (!currentMission || !reason || this.actionBusy()) return;
    this.actionBusy.set(true);
    this.cancelInitiatedLocally = true;
    const cancelToastTag = toastActionKey('mission-cancel', currentMission.id);
    this.toast.suppressTag(cancelToastTag, 30_000);

    this.api
      .cancelMissionWithReason(currentMission.id, reason)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.actionBusy.set(false)),
      )
      .subscribe({
        next: (updated) => {
          this.mission.set(updated);
          this.showCancelModal.set(false);
          this.toast.suppressTag(cancelToastTag);
          this.toast.action('mission-cancel', currentMission.id);
        },
        error: (err: unknown) => {
          this.cancelInitiatedLocally = false;
          this.toast.error(this.errorMessage(err));
        },
      });
  }

  protected confirmDraftAndNotify(): void {
    const currentMission = this.mission();
    if (!currentMission) return;
    this.actionBusy.set(true);

    // `POST /dispatch` kiểm tra đủ định mức, khóa lịch, chuyển Draft → PendingAcceptance và tự báo thành viên.
    this.api
      .dispatchDraft(currentMission.id)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.actionBusy.set(false)),
      )
      .subscribe({
        next: (updated) => {
          this.mission.set(updated);
          this.toast.success('Đã xác nhận bản nháp và gửi yêu cầu tiếp nhận tới đội ngũ.');
        },
        error: (err: unknown) =>
          this.toast.error(this.errorMessage(err, 'Không thể xác nhận và gửi tiếp nhận nhiệm vụ.')),
      });
  }

  protected canRemindCheckIn(): boolean {
    if (normalizeMissionStatus(this.mission()?.status) !== 'Confirmed') return false;
    return this.multiRoleTeam().some(
      (member) => activitySenderKind(member.assignmentRole) === 'INSPECTOR' && !member.checkedInAt,
    );
  }

  protected sendReminder(): void {
    const currentMission = this.mission();
    if (!currentMission) return;
    const reminderMessage = formatMissionReminderToast(currentMission, (member) =>
      this.getMemberDisplayName(member),
    );
    this.actionBusy.set(true);

    this.api
      .sendReminder(currentMission.id)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.actionBusy.set(false)),
      )
      .subscribe({
        next: (updated) => {
          this.mission.set(updated);
          this.toast.success(reminderMessage);
        },
        error: (err: unknown) => this.toast.error(this.errorMessage(err)),
      });
  }

  protected sendChatMessage(): void {
    const currentMission = this.mission();
    const content = this.chatMessage().trim();
    if (!currentMission || !content) return;

    // The backend resolves the sender's role itself; we send the real one for consistency.
    const role = this.senderRole();
    const senderName = this.senderName();
    const senderId = this.auth.user()?.id ?? '';
    const clientMessageId = this.createClientMessageId();
    const sentAtMs = Date.now();

    this.pruneExpiredPendingChatMessages(sentAtMs);
    this.pendingLocalChatMessages.set(clientMessageId, {
      content,
      senderId,
      sentAtMs,
      receivedViaRealtime: false,
    });

    this.actionBusy.set(true);
    this.api
      .addMissionActivity(currentMission.id, content, role)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.actionBusy.set(false)),
      )
      .subscribe({
        next: (res) => {
          const pending = this.pendingLocalChatMessages.get(clientMessageId);
          const serverMessageId = this.extractActivityMessageId(res);
          if (serverMessageId) {
            this.seenActivityMessageIds.add(serverMessageId);
          }

          if (res && typeof res === 'object' && 'id' in res && 'targets' in res) {
            const updatedMission = res as Mission;
            for (const log of updatedMission.communicationLogs ?? []) {
              if (log.id) this.seenActivityMessageIds.add(log.id);
            }
            this.mission.set(updatedMission);
          } else if (!pending?.receivedViaRealtime) {
            const resolvedId = serverMessageId || clientMessageId;
            this.seenActivityMessageIds.add(resolvedId);
            const newLog: MissionCommunicationLog = {
              id: resolvedId,
              senderId,
              senderName,
              senderRole: activitySenderKind(role),
              type: 'MESSAGE',
              content,
              timestamp: new Date().toISOString(),
            };
            this.mission.update((curr) => {
              if (!curr) return null;
              const existing = curr.communicationLogs ?? [];
              const alreadyPresent = existing.some(
                (item) =>
                  item.id === resolvedId ||
                  item.id === clientMessageId ||
                  (item.content.trim() === content &&
                    (!senderId || !item.senderId || item.senderId === senderId) &&
                    Math.abs(Date.parse(item.timestamp) - sentAtMs) < 15_000),
              );
              if (alreadyPresent) return curr;
              return {
                ...curr,
                communicationLogs: [newLog, ...existing],
              };
            });
          }
          this.chatMessage.set('');
        },
        error: (err: unknown) => {
          this.pendingLocalChatMessages.delete(clientMessageId);
          this.toast.error(this.errorMessage(err));
        },
      });
  }

  private createClientMessageId(): string {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `client-${crypto.randomUUID()}`;
    }
    return `client-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  }

  private extractActivityMessageId(res: unknown): string {
    if (!res || typeof res !== 'object') return '';
    const record = res as Record<string, unknown>;
    const nested =
      record['data'] && typeof record['data'] === 'object'
        ? (record['data'] as Record<string, unknown>)
        : null;
    const rawId = record['id'] ?? record['messageId'] ?? nested?.['id'] ?? nested?.['messageId'];
    return typeof rawId === 'string' && rawId.trim() ? rawId.trim() : '';
  }

  private pruneExpiredPendingChatMessages(nowMs: number): void {
    for (const [id, entry] of this.pendingLocalChatMessages.entries()) {
      if (nowMs - entry.sentAtMs > 15_000) {
        this.pendingLocalChatMessages.delete(id);
      }
    }
  }

  protected priorityLabel(priority?: MissionPriority): string {
    switch ((priority || '').toUpperCase()) {
      case 'EMERGENCY':
        return 'Khẩn cấp';
      case 'HIGH':
        return 'Ưu tiên cao';
      default:
        return 'Bình thường';
    }
  }

  protected priorityClass(priority?: MissionPriority): string {
    switch ((priority || '').toUpperCase()) {
      case 'EMERGENCY':
        return 'priority-emergency';
      case 'HIGH':
        return 'priority-high';
      default:
        return 'priority-normal';
    }
  }

  protected objectiveLabel(obj?: string): string {
    switch (obj) {
      case 'PERIODIC_INSPECTION':
        return 'Kiểm tra định kỳ';
      case 'TARGETED_REINSPECTION':
        return 'Kiểm tra lại mục tiêu';
      case 'INCIDENT_FOLLOW_UP':
        return 'Theo dõi xử lý sự cố';
      case 'EMERGENCY_INSPECTION':
        return 'Khảo sát khẩn cấp';
      default:
        return obj || 'Kiểm tra định kỳ';
    }
  }

  protected defectLabel(key: string): string {
    const found = PRIORITY_DEFECT_CATEGORIES.find((c) => c.key === key);
    return found ? found.label : key;
  }

  protected openPriorityModal(): void {
    const m = this.mission();
    if (!m) return;
    this.editPriority.set(m.priority || 'NORMAL');
    this.editObjective.set(m.objective || 'PERIODIC_INSPECTION');
    this.editEmergencyReason.set(m.emergencyReason || '');
    this.editPriorityDefects.set([...(m.priorityDefects || [])]);
    this.showPriorityModal.set(true);
  }

  protected closePriorityModal(): void {
    this.showPriorityModal.set(false);
  }

  protected toggleEditDefect(categoryKey: string): void {
    const current = this.editPriorityDefects();
    if (current.includes(categoryKey)) {
      this.editPriorityDefects.set(current.filter((k) => k !== categoryKey));
    } else {
      this.editPriorityDefects.set([...current, categoryKey]);
    }
  }

  protected submitPriorityUpdate(): void {
    const currentMission = this.mission();
    if (!currentMission) return;
    const p = this.editPriority();
    const reason = this.editEmergencyReason().trim();

    if (p === 'EMERGENCY' && reason.length < 10) {
      this.toast.warning(
        'Theo quy định an toàn BR-06, nhiệm vụ Khẩn cấp yêu cầu nhập lý do khẩn cấp tối thiểu 10 ký tự.',
      );
      return;
    }

    this.actionBusy.set(true);
    const payload: UpdateMissionPriorityRequest = {
      priority: p,
      objective: this.editObjective(),
      emergencyReason: p === 'EMERGENCY' ? reason : undefined,
      priorityDefects: this.editPriorityDefects(),
    };

    this.api
      .updatePriority(currentMission.id, payload)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.actionBusy.set(false)),
      )
      .subscribe({
        next: (updatedMission) => {
          const merged: Mission = {
            ...currentMission,
            ...updatedMission,
            team:
              updatedMission.team && updatedMission.team.length
                ? updatedMission.team
                : currentMission.team,
            targets:
              updatedMission.targets && updatedMission.targets.length
                ? updatedMission.targets
                : currentMission.targets,
            status:
              updatedMission.status && updatedMission.status !== 'Draft'
                ? updatedMission.status
                : currentMission.status,
            priority: p,
            objective: payload.objective ?? currentMission.objective,
            emergencyReason: payload.emergencyReason ?? currentMission.emergencyReason,
            priorityDefects: payload.priorityDefects ?? currentMission.priorityDefects,
          };
          this.mission.set(merged);
          this.closePriorityModal();
          this.toast.success(
            `Đã cập nhật mức độ ưu tiên nhiệm vụ thành: ${this.priorityLabel(p)}.`,
          );
        },
        error: (err: unknown) => this.toast.error(this.errorMessage(err)),
      });
  }

  protected readonly statusColorClass = statusColorClass;
  protected readonly priorityColorClass = priorityColorClass;

  protected statusLabel(status: string): string {
    const normalized = normalizeMissionStatus(status);
    if (normalized === 'Completed' || (status ?? '').trim().toUpperCase() === 'FINISHED') {
      return 'Hoàn thành';
    }
    return globalStatusLabel(status);
  }

  protected isMissionCompleted(status: string | null | undefined): boolean {
    const normalized = normalizeMissionStatus(status);
    return normalized === 'Completed' || (status ?? '').trim().toUpperCase() === 'FINISHED';
  }

  protected statusClass(status: string): string {
    const normalized = normalizeMissionStatus(status);
    if (['Cancelled', 'Suspended', 'Rejected', 'Failed'].includes(normalized)) return 'danger';
    if (['Completed', 'Approved', 'Accepted', 'Assigned', 'Ready'].includes(normalized))
      return 'success';
    if (['InProgress', 'Preparing', 'PendingAcceptance', 'Postponed'].includes(normalized))
      return 'warning';
    return 'neutral';
  }

  protected towerStatusLabel(status: string): string {
    return towerInspectionStatusLabel(status);
  }

  protected isTowerDone(status: string): boolean {
    return isTowerInspected(status);
  }

  protected maintenanceStatusText(status: string): string {
    return maintenanceStatusLabel(status);
  }

  protected maintenanceStatusTone(status: string): string {
    return maintenanceStatusTone(status);
  }

  protected formatSenderName(name: string): string {
    return cleanMissionDisplayName(name) || 'Thành viên';
  }

  protected senderBadge(senderRole: string): string {
    return activitySenderLabel(activitySenderKind(senderRole));
  }

  protected senderClass(senderRole: string): string {
    return activitySenderKind(senderRole).toLowerCase();
  }

  protected setResultStatusFilter(status: ResultStatusFilter): void {
    this.resultStatusFilter.set(status);
    this.resultPage.set(1);
  }

  protected onResultSearchInput(event: Event): void {
    const input = event.target as HTMLInputElement | null;
    this.resultSearch.set(input?.value ?? '');
    this.resultPage.set(1);
  }

  protected onResultPriorityChange(event: Event): void {
    const select = event.target as HTMLSelectElement | null;
    const raw = select?.value ?? '';
    const nextPriority: ResultPriorityFilter = raw === 'emergency' || raw === 'normal' ? raw : '';
    this.resultPriorityFilter.set(nextPriority);
    this.resultPage.set(1);
  }

  protected resetResultFilters(): void {
    this.resultStatusFilter.set('ALL');
    this.resultSearch.set('');
    this.resultPriorityFilter.set('');
    this.resultPage.set(1);
  }

  protected detectionStatusTextClass(status: string): string {
    const group = this.resultReviewGroup(status);
    if (group === 'Approved') return 'text-emerald-700 font-semibold';
    if (group === 'Rejected') return 'text-rose-600 font-semibold';
    return 'text-amber-700 font-medium';
  }

  protected isDetectionFinalized(status: string): boolean {
    const normalized = String(status || '')
      .trim()
      .toLowerCase()
      .replace(/[\s_-]/g, '');
    return FINALIZED_RESULT_STATUSES.has(normalized);
  }

  // Nhóm trạng thái thẩm định thành 3 tab thống nhất giữa số đếm và bộ lọc danh sách.
  private resultReviewGroup(status: string): 'Approved' | 'Rejected' | 'Pending' {
    const normalized = String(status || '')
      .trim()
      .toLowerCase()
      .replace(/[\s_-]/g, '');
    if (APPROVED_RESULT_STATUSES.has(normalized)) return 'Approved';
    if (REJECTED_RESULT_STATUSES.has(normalized)) return 'Rejected';
    return 'Pending';
  }

  protected detectionStatusLabel(status: string): string {
    const s = String(status || '')
      .trim()
      .toLowerCase()
      .replace(/[\s_-]/g, '');
    if (s === 'confirmed' || s === 'approved' || s === 'accepted') return 'Đã xác nhận';
    if (s === 'rejected' || s === 'dismissed') return 'Đã từ chối';
    if (s === 'resolved' || s === 'closed') return 'Đã khắc phục';
    if (s === 'inreview' || s === 'underreview') return 'Đang thẩm định';
    return 'Chờ duyệt';
  }

  protected displayValue(value: string | null | undefined): string {
    return formatMissionMetaValue(value);
  }

  protected middleEllipsis(value: string, max = 32): string {
    const text = value?.trim() ?? '';
    if (text.length <= max) return text;
    const edge = Math.max(6, Math.floor((max - 3) / 2));
    return `${text.slice(0, edge)}...${text.slice(-edge)}`;
  }

  protected isVideoDetection(detection: MissionDetectionView): boolean {
    if (!detection) return false;
    if ((detection.mediaType || '').toLowerCase().includes('image')) return false;
    if ((detection.mediaType || '').toLowerCase().includes('video')) return true;
    return /\.(mp4|mov|avi|webm)(\?|$)/i.test(detection.sourceUrl ?? '');
  }

  protected cardTimestampLabel(detection: MissionDetectionView): string {
    return this.isVideoDetection(detection)
      ? detection.videoDurationLabel
      : detection.timestampLabel;
  }

  private loadAssignmentsOverview(missionId: string): void {
    this.api
      .getAssignmentsOverview(missionId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (overview) => {
          if (!overview) return;
          this.mission.update((curr) => {
            if (!curr) return null;
            const existingCheckIns = new Map<string, string>();
            for (const member of curr.team ?? []) {
              if (member.userId && member.checkedInAt) {
                existingCheckIns.set(member.userId, member.checkedInAt);
              }
            }
            for (const [uid, timestamp] of Object.entries(this.localCheckedInUsers())) {
              if (!existingCheckIns.has(uid)) {
                existingCheckIns.set(uid, timestamp);
              }
            }
            const mergedTeam = overview.assignments.length
              ? overview.assignments.map((member) => ({
                  ...member,
                  checkedInAt: member.checkedInAt ?? existingCheckIns.get(member.userId) ?? null,
                }))
              : curr.team;
            return {
              ...curr,
              status:
                overview.allConfirmed &&
                (curr.status === 'PendingAcceptance' || curr.status === 'Assigned')
                  ? 'Confirmed'
                  : curr.status,
              confirmedAt:
                overview.allConfirmed && !curr.confirmedAt
                  ? new Date().toISOString()
                  : curr.confirmedAt,
              team: mergedTeam,
              totalRequiredCount: overview.totalRequiredCount,
              confirmedCount: overview.confirmedCount,
              allConfirmed: overview.allConfirmed,
              confirmationProgress: `${overview.confirmedCount}/${overview.totalRequiredCount}`,
              confirmationDeadline: overview.confirmationDeadline || curr.confirmationDeadline,
            };
          });
        },
        error: (err: unknown) =>
          this.toast.error(this.errorMessage(err, 'Không thể tải danh sách phân công.')),
      });
  }

  private loadDetections(missionId: string, automatic = false): void {
    if (automatic && this.detectionsRefreshBlocked) return;
    this.detectionsRequest?.unsubscribe();
    // Chỉ dùng trạng thái đã biết trước khi đọc kết quả, để không mở nhầm dòng NORMAL cũ.
    const mediaStatusesAtRequest = this.mediaReviewStatuses();
    this.detectionsLoading.set(true);
    this.detectionsRequest = this.api
      .getMissionDetections(missionId)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.detectionsLoading.set(false)),
      )
      .subscribe({
        next: (detections) => {
          this.detectionsRefreshBlocked = false;
          this.detectionsLoadError.set('');
          const visible = detections.filter(
            (item) =>
              item.categoryCode !== 'NORMAL' ||
              this.canShowNormalResult(mediaStatusesAtRequest.get(item.mediaId ?? '')),
          );
          const mapped = visible.map((item) => this.mapDetection(item));
          this.resultPage.set(1);
          this.detections.set(mapped);
          const selectedId = this.selectedDetection()?.id;
          if (selectedId)
            this.selectedDetection.set(mapped.find((item) => item.id === selectedId) ?? null);
          const needsMediaStatus = detections.some(
            (item) =>
              item.categoryCode === 'NORMAL' &&
              item.mediaId &&
              (!mediaStatusesAtRequest.has(item.mediaId) ||
                (!automatic &&
                  !this.canShowNormalResult(mediaStatusesAtRequest.get(item.mediaId)))),
          );
          if (needsMediaStatus && !this.mediaStatusPollBlocked) {
            this.loadMediaReviewStatuses(missionId);
          }
        },
        error: (err: unknown) => {
          this.detectionsRefreshBlocked =
            err instanceof HttpErrorResponse && (err.status === 401 || err.status === 403);
          this.resultPage.set(1);
          this.detections.set([]);
          this.selectedDetection.set(null);
          const msg = this.errorMessage(err, 'Không thể tải danh sách khuyết tật.');
          this.detectionsLoadError.set(msg);
          this.toast.error(msg);
        },
      });
  }

  private canShowNormalResult(status: string | undefined): boolean {
    return (
      status === 'pendingreview' ||
      status === 'confirmed' ||
      status === 'approved' ||
      status === 'rejected'
    );
  }

  private loadMediaReviewStatuses(missionId: string): void {
    if (this.readingMediaStatuses) return;
    this.readingMediaStatuses = true;
    this.api
      .getMissionMediaReviewStatuses(missionId)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => {
          this.readingMediaStatuses = false;
        }),
      )
      .subscribe({
        next: (snapshot) => {
          const { statuses } = snapshot;
          const previous = this.mediaReviewStatuses();
          this.persistedMediaReview.set(snapshot);
          this.mediaReviewStatuses.set(statuses);
          this.mediaStatusLoadError.set('');
          this.mediaStatusPollBlocked = false;
          const queue = this.processingQueue();
          let updated = false;
          const media = queue.map((item): MissionMediaPreview => {
            if (!item.mediaId || (item.aiPhase !== 'waiting' && item.aiPhase !== 'processing'))
              return item;
            // Upload tạo Pending. Worker lưu PendingReview cùng kết quả sau khi phân tích thành công.
            if (statuses.get(item.mediaId) !== 'pendingreview') return item;
            updated = true;
            return { ...item, aiPhase: 'completed', status: 'Đã phân tích' };
          });
          if (updated) {
            this.processingQueue.set(media);
            if (!this.uploadBusy()) this.updateAiPipelineFromMedia();
          }
          const newlyReviewable = [...statuses].some(
            ([id, status]) =>
              this.canShowNormalResult(status) && !this.canShowNormalResult(previous.get(id)),
          );
          if (updated || newlyReviewable) this.loadDetections(missionId, true);
        },
        error: (err: unknown) => {
          const message = this.errorMessage(err, 'Không thể tải trạng thái phân tích từng tệp.');
          this.mediaStatusPollBlocked =
            err instanceof HttpErrorResponse && (err.status === 401 || err.status === 403);
          if (message !== this.mediaStatusLoadError()) this.toast.error(message);
          this.mediaStatusLoadError.set(message);
        },
      });
  }

  private loadMaintenanceTasks(missionId: string): void {
    this.api
      .getMissionMaintenanceTasks(missionId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (tasks) => {
          const mapped: MissionMaintenanceTask[] = tasks.map((t) => ({
            id: t.id,
            title: t.title,
            priority: t.priority === 'Low' ? 'Scheduled' : t.priority,
            towerCode: t.towerCode || '—',
            defectDescription: t.defectDescription || '—',
            suggestedAction: t.suggestedAction || '—',
            status: t.status,
            assignedTeam: t.assignedTeam || '—',
            detectionId: t.detectionId,
          }));
          this.maintenanceTasks.set(mapped);
        },
        error: (err: unknown) => {
          this.maintenanceTasks.set([]);
          this.toast.error(this.errorMessage(err, 'Không thể tải danh sách phiếu bảo trì.'));
        },
      });
  }

  private loadActivities(missionId: string): void {
    this.api
      .getMissionActivities(missionId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (activities) => {
          if (!activities || !activities.length) return;
          const logs: MissionCommunicationLog[] = activities.map((a) => ({
            id: a.id,
            senderId: a.senderUserId || 'user',
            senderName: a.senderName,
            senderRole: activitySenderKind(a.senderRole),
            type: 'MESSAGE',
            content: a.content,
            timestamp: a.timestamp,
          }));
          for (const log of logs) {
            if (log.id) this.seenActivityMessageIds.add(log.id);
          }
          this.mission.update((curr) => {
            if (!curr) return null;
            const existing = curr.communicationLogs ?? [];
            const merged = [...logs];
            for (const l of existing) {
              if (
                !merged.some(
                  (m) =>
                    m.id === l.id ||
                    (m.content.trim() === l.content.trim() &&
                      Math.abs(new Date(m.timestamp).getTime() - new Date(l.timestamp).getTime()) <
                        15_000),
                )
              ) {
                merged.push(l);
              }
            }
            merged.sort(
              (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime(),
            );
            return { ...curr, communicationLogs: merged };
          });
        },
        error: (err: unknown) =>
          this.toast.error(this.errorMessage(err, 'Không thể tải nhật ký hoạt động.')),
      });
  }

  private mapDetection(item: MissionBackendDetection): MissionDetectionView {
    const isNoDetection = item.categoryCode === 'NORMAL';
    const tsSec = item.timestampSeconds ?? null;
    const tsLabel = item.timestampLabel || (tsSec !== null ? this.formatTime(tsSec) : '—');
    const sourceIsVideo = /\.(mp4|mov|avi|webm|mkv)(\?|$)/i.test(item.sourceUrl ?? '');
    const isVideo = tsSec !== null || sourceIsVideo;
    const previewUrl = item.imageUrl || (sourceIsVideo ? undefined : item.sourceUrl);
    const coords = parseGpsCoordinates(item.gps, item.latitude, item.longitude);

    return {
      id: item.id,
      mediaId: item.mediaId || '',
      title: isNoDetection ? 'AI chưa ghi nhận khuyết tật' : item.title,
      timestampLabel: tsLabel,
      timestampSeconds: tsSec,
      frameIndex: item.frameIndex ?? null,
      videoDurationLabel: tsLabel,
      status: item.status,
      mediaStatus: 'Analyzed',
      categoryCode: item.categoryCode || '—',
      severityWeight: item.severityWeight ?? null,
      isEmergency: item.isEmergency ?? false,
      aiSource: '',
      mediaType: isVideo ? 'video' : 'image',
      sourceUrl: item.sourceUrl,
      imageUrl: previewUrl,
      cropImageUrl: previewUrl,
      boundingBox: item.boundingBox,
      missionId: item.missionId,
      towerId: item.towerId || '',
      tower: item.tower || '—',
      gps: item.gps || '—',
      latitude: coords?.lat ?? null,
      longitude: coords?.lng ?? null,
      description: isNoDetection ? 'Đối chiếu ảnh gốc khi thẩm định.' : item.description || '—',
      notes: item.reviewNotes || '',
      detectedAt: item.detectedAt || '',
      validatedAt: item.reviewedAt || '',
    };
  }

  private updateMedia(id: string, patch: Partial<MissionMediaPreview>): void {
    const patchList = (items: readonly MissionMediaPreview[]) =>
      items.map((item) => (item.id === id ? { ...item, ...patch } : item));
    this.mediaQueue.update(patchList);
    this.processingQueue.update(patchList);
  }

  private handleAiAnalysisStatus(event: AiAnalysisStatusChangedEvent): void {
    const missionId = this.mission()?.id;
    if (!missionId || (event.missionId && event.missionId !== missionId)) return;

    const receivedStatus = event.status.trim().toLowerCase();
    let phase: MissionMediaPreview['aiPhase'];
    if (receivedStatus === 'completed' || receivedStatus === 'failed') phase = receivedStatus;
    else if (receivedStatus === 'pending' || receivedStatus === 'queued') phase = 'waiting';
    else if (/extract|process|evaluat|running/.test(receivedStatus)) phase = 'processing';
    if (!phase) return;

    const matches = (item: MissionMediaPreview): boolean => {
      if (!item.accepted) return false;
      if (event.mediaId && item.mediaId) return event.mediaId === item.mediaId;
      return Boolean(event.requestId && item.requestId === event.requestId);
    };
    if (this.uploadBusy() && event.missionId === missionId) {
      if (event.requestId) this.aiStatusEvents.set(event.requestId, event);
      if (event.mediaId) this.aiStatusEvents.set(event.mediaId, event);
    }
    const media = this.processingQueue();
    if (media.some(matches)) {
      this.processingQueue.set(
        media.map((item) => {
          if (!matches(item) || item.aiPhase === 'completed' || item.aiPhase === 'failed')
            return item;
          if (item.aiPhase === 'processing' && phase === 'waiting') return item;
          return {
            ...this.applyAiStatusToMedia(item, event, this.aiStatusLabel(event)),
            aiPhase: phase,
          };
        }),
      );
      if (!this.uploadBusy()) this.updateAiPipelineFromMedia();
    }
    // Kết quả toàn nhiệm vụ có thể cập nhật độc lập với các tệp của lượt tải hiện tại.
    if (phase === 'completed' && (event.missionId === missionId || media.some(matches))) {
      if (
        event.mediaId &&
        !this.canShowNormalResult(this.mediaReviewStatuses().get(event.mediaId))
      ) {
        this.mediaReviewStatuses.update((prev) => {
          const next = new Map(prev);
          next.set(event.mediaId, 'pendingreview');
          return next;
        });
      }
      this.loadDetections(missionId, true);
      if (!this.mediaStatusPollBlocked) this.loadMediaReviewStatuses(missionId);
    }
  }

  private updateAiPipelineFromMedia(): void {
    if (this.aiPipelineFailedStep() === 1) return;
    const accepted = this.processingQueue().filter((item) => item.accepted);
    if (!accepted.length) return;
    const waiting = accepted.some((item) => item.aiPhase === 'waiting');
    const processing = accepted.some((item) => item.aiPhase === 'processing');
    const failed = accepted.find((item) => item.aiPhase === 'failed');
    const completed = accepted.every((item) => item.aiPhase === 'completed');
    this.isAiProcessing.set(waiting || processing);
    this.isAiProcessingComplete.set(completed);
    if (waiting || processing) {
      this.aiPipelineStep.set(processing ? 3 : 2);
      this.aiPipelineStatusText.set(
        processing ? 'Máy chủ đang phân tích dữ liệu.' : 'Đã tải lên, đang chờ máy chủ phân tích.',
      );
    } else if (failed) {
      this.aiPipelineStep.set(3);
      this.aiPipelineFailedStep.set(3);
      this.aiPipelineStatusText.set(failed.errorMessage || 'Có tệp xử lý AI thất bại.');
    } else if (completed) {
      this.aiPipelineStep.set(4);
      this.aiPipelineFailedStep.set(0);
      this.aiPipelineStatusText.set('Máy chủ đã hoàn tất phân tích các tệp đã tải.');
      // Tự động xóa hàng đợi nháp ở tab Tải dữ liệu để sẵn sàng cho lượt tải tiếp theo.
      this.clearUploadDraft();
    } else {
      this.aiPipelineStep.set(1);
      this.aiPipelineStatusText.set(
        'Máy chủ chưa trả đủ mã theo dõi; chưa xác nhận được kết quả của lượt tải này.',
      );
    }
  }

  private handleMissionRealtimeEvent(event: MissionLifecycleRealtimeEvent): void {
    const currentMission = this.mission();
    if (
      !currentMission ||
      (event.missionId !== currentMission.id && event.missionId !== currentMission.missionCode)
    ) {
      return;
    }

    if (event.type === 'CONFIRMED') {
      this.mission.update((curr) => {
        if (!curr) return null;
        const isMatch = (a: MissionAssignment) =>
          (event.assignmentId && a.id === event.assignmentId) ||
          (event.actorRole && a.assignmentRole?.toUpperCase() === event.actorRole.toUpperCase()) ||
          (event.actorId && a.userId === event.actorId);

        const updatedTeam = curr.team
          ? curr.team.map((a) =>
              isMatch(a)
                ? {
                    ...a,
                    responseStatus: 'ACCEPTED' as const,
                    respondedAt: event.timestamp || new Date().toISOString(),
                    responseReason: event.reason || a.responseReason,
                  }
                : a,
            )
          : [];

        const totalReq =
          event.totalRequiredCount ??
          curr.totalRequiredCount ??
          (updatedTeam ? updatedTeam.length : 3);
        const confCount =
          event.confirmedCount ??
          (updatedTeam ? updatedTeam.filter((a) => a.responseStatus === 'ACCEPTED').length : 1);
        const statusSaysConfirmed = normalizeMissionStatus(event.status ?? '') === 'Confirmed';
        const isAllConfirmed = event.allConfirmed ?? (statusSaysConfirmed || confCount >= totalReq);

        return {
          ...curr,
          status: isAllConfirmed ? 'Confirmed' : 'PendingAcceptance',
          confirmedAt: isAllConfirmed
            ? event.timestamp || new Date().toISOString()
            : (curr.confirmedAt ?? null),
          allConfirmed: isAllConfirmed,
          confirmedCount: confCount,
          totalRequiredCount: totalReq,
          confirmationProgress: totalReq > 0 ? `${confCount}/${totalReq}` : `${confCount}/3`,
          team: updatedTeam,
        };
      });

      this.reloadMission(currentMission.id);
      this.loadAssignmentsOverview(currentMission.id);

      if (this.isManager() && event.actorId !== this.auth.user()?.id) {
        this.toast.info(
          event.allConfirmed
            ? 'Tất cả thành viên bắt buộc đã xác nhận.'
            : `${event.actorName || 'Thành viên'} đã xác nhận nhiệm vụ.`,
        );
      }
    } else if (event.type === 'POSTPONED') {
      this.mission.update((curr) => {
        if (!curr) return null;
        const isMatch = (a: MissionAssignment) =>
          (event.assignmentId && a.id === event.assignmentId) ||
          (event.actorRole && a.assignmentRole?.toUpperCase() === event.actorRole.toUpperCase()) ||
          (event.actorId && a.userId === event.actorId);

        const updatedTeam = curr.team
          ? curr.team.map((a) =>
              isMatch(a)
                ? {
                    ...a,
                    responseStatus: 'POSTPONED' as const,
                    responseReason: event.reason || 'Bận việc đột xuất',
                  }
                : a,
            )
          : [];

        return {
          ...curr,
          status: event.status ? normalizeMissionStatus(event.status) : curr.status,
          postponeReason: event.reason || curr.postponeReason,
          team: updatedTeam,
          requiresReassignment: true,
        };
      });

      this.loadAssignmentsOverview(currentMission.id);
      if (this.isManager()) {
        this.toast.warning(`${event.actorName || 'Thành viên'} đã yêu cầu hoãn nhiệm vụ.`);
      }
    } else if (
      event.type === 'REASSIGNED' ||
      event.type === 'DISPATCHED' ||
      event.type === 'ASSIGNED' ||
      event.type === 'CREATED' ||
      event.type === 'PRIORITY_UPDATED' ||
      event.type === 'REMINDER'
    ) {
      this.reloadMission(currentMission.id);
      this.loadAssignmentsOverview(currentMission.id);
    } else if (event.type === 'SUSPENDED') {
      this.mission.update((curr) =>
        curr
          ? {
              ...curr,
              status: 'Suspended',
              suspendedReason: event.reason || curr.suspendedReason,
            }
          : null,
      );
      this.toast.warning(
        event.reason ? `Nhiệm vụ tạm đình chỉ: ${event.reason}` : 'Nhiệm vụ đã tạm đình chỉ.',
      );
    } else if (event.type === 'RESUMED') {
      this.mission.update((curr) =>
        curr
          ? { ...curr, status: event.status ? normalizeMissionStatus(event.status) : 'Assigned' }
          : null,
      );
      this.toast.success('Nhiệm vụ đã được khôi phục thành công.');
    } else if (event.type === 'CANCELLED') {
      const wasAlreadyCancelled = normalizeMissionStatus(currentMission.status) === 'Cancelled';
      const isSelfActor = Boolean(event.actorId && event.actorId === this.auth.user()?.id);
      this.mission.update((curr) =>
        curr
          ? {
              ...curr,
              status: 'Cancelled',
              cancellationReason: event.reason || curr.cancellationReason,
            }
          : null,
      );
      // Tránh bắn toast trùng nếu chính người dùng vừa xác nhận hủy trên màn hình này.
      if (!this.cancelInitiatedLocally && !isSelfActor && !wasAlreadyCancelled) {
        this.toast.action('mission-cancel', currentMission.id, 'warning');
      }
    } else if (
      event.type === 'CHECKED_IN' ||
      event.type === 'STARTED' ||
      event.type === 'COMPLETED' ||
      event.type === 'OVERDUE'
    ) {
      // Inspector check-in / bắt đầu / hoàn thành: cập nhật ngay trạng thái rồi lấy lại dữ liệu thật
      // (checkedInAt, đủ xác nhận...) để nút Check-in / Bắt đầu nhiệm vụ hiện đúng lúc, không cần F5.
      const impliedStatus =
        event.type === 'CHECKED_IN'
          ? 'Ready'
          : event.type === 'STARTED'
            ? 'InProgress'
            : event.type === 'COMPLETED'
              ? 'Completed'
              : null;
      const nextStatus = event.status ? normalizeMissionStatus(event.status) : impliedStatus;
      if (nextStatus) {
        this.mission.update((curr) => (curr ? { ...curr, status: nextStatus } : null));
      }
      this.reloadMission(currentMission.id);
      this.loadAssignmentsOverview(currentMission.id);
    } else if (event.type === 'COMMUNICATION') {
      const content = (event.log?.content ?? event.message ?? '').trim();
      if (content) {
        const nowMs = Date.now();
        this.pruneExpiredPendingChatMessages(nowMs);

        const serverId = event.log?.id?.trim() ?? '';
        if (serverId && this.seenActivityMessageIds.has(serverId)) {
          return;
        }

        const actorId = event.log?.senderId || event.actorId || '';
        const currentUserId = this.auth.user()?.id ?? '';
        const newLog: MissionCommunicationLog = {
          id: serverId || `log-${nowMs}-${Math.random().toString(36).substring(2, 6)}`,
          senderId: actorId || 'user',
          senderRole: activitySenderKind(event.log?.senderRole ?? event.actorRole),
          senderName: event.log?.senderName || event.actorName || 'Thành viên',
          type: 'MESSAGE',
          content,
          timestamp: event.log?.timestamp || event.timestamp || new Date().toISOString(),
        };

        // Nếu tin nhắn này là bản SignalR broadcast lại của chính client vừa gửi, đánh dấu đã nhận và không thêm trùng.
        let matchedLocalClientId: string | null = null;
        for (const [clientId, pending] of this.pendingLocalChatMessages.entries()) {
          const sameContent = pending.content === content;
          const sameSender =
            !actorId || !currentUserId || actorId === currentUserId || pending.senderId === actorId;
          if (sameContent && sameSender) {
            matchedLocalClientId = clientId;
            pending.receivedViaRealtime = true;
            break;
          }
        }

        this.mission.update((curr) => {
          if (!curr) return null;
          const existing = curr.communicationLogs ?? [];
          const duplicateIndex = existing.findIndex(
            (l) =>
              (serverId && l.id === serverId) ||
              (matchedLocalClientId !== null && l.id === matchedLocalClientId) ||
              (l.content.trim() === content &&
                Math.abs(Date.parse(l.timestamp) - Date.parse(newLog.timestamp)) < 15_000),
          );
          if (duplicateIndex >= 0) {
            if (serverId) {
              this.seenActivityMessageIds.add(serverId);
            }
            return curr;
          }

          this.seenActivityMessageIds.add(newLog.id);
          return {
            ...curr,
            communicationLogs: [newLog, ...existing],
          };
        });
      }
    } else if (event.type === 'DETECTION_REVIEWED') {
      this.toast.info(
        `${event.actorName || 'Chuyên viên'} đã ${event.status === 'Approved' ? 'xác nhận' : 'từ chối'} khuyết tật.`,
      );
      this.loadDetections(currentMission.id, true);
      this.loadMaintenanceTasks(currentMission.id);
    } else if (event.type === 'MEDIA_UPLOADED') {
      this.toast.info('Đã có tệp bay mới được tải lên.');
      this.loadDetections(currentMission.id, true);
      if (!this.mediaStatusPollBlocked) this.loadMediaReviewStatuses(currentMission.id);
    } else if (
      event.type === 'MAINTENANCE_TASK_CREATED' ||
      event.type === 'MAINTENANCE_TASK_STATUS_CHANGED' ||
      event.type === 'MAINTENANCE_TASK_CLOSED'
    ) {
      this.toast.info('Phiếu bảo dưỡng đã được cập nhật.');
      this.loadMaintenanceTasks(currentMission.id);
    } else if (event.type === 'EMERGENCY_ALERT') {
      this.triggerEmergencySiren(
        event.reason || event.message || 'Phát hiện sự cố khẩn cấp trên tuyến bay!',
      );
    }
  }

  // --- AUDIO SYNTHESIS ALERT BEEP ---
  protected playWarningBeep(): void {
    try {
      const ctx =
        this.audioCtx ||
        new (
          window.AudioContext ||
          (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
        )();
      this.audioCtx = ctx;

      const osc = ctx.createOscillator();
      const gain = ctx.createGain();

      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(880, ctx.currentTime);
      osc.frequency.setValueAtTime(660, ctx.currentTime + 0.15);
      osc.frequency.setValueAtTime(880, ctx.currentTime + 0.3);

      gain.gain.setValueAtTime(0.3, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.6);

      osc.connect(gain);
      gain.connect(ctx.destination);

      osc.start();
      osc.stop(ctx.currentTime + 0.6);
    } catch (e) {
      console.warn('Audio alert not supported or user has not interacted yet', e);
    }
  }

  protected triggerEmergencySiren(title: string, message?: string): void {
    this.emergencyReviewAvailable.set(true);
    this.toast.warning(message || 'Phát hiện sự cố nghiêm trọng trên tuyến bay.', title);
    this.playWarningBeep();
    if (this.sirenInterval) clearInterval(this.sirenInterval);
    let count = 0;
    this.sirenInterval = setInterval(() => {
      count++;
      if (count >= 3) {
        if (this.sirenInterval) clearInterval(this.sirenInterval);
        this.sirenInterval = null;
      } else {
        this.playWarningBeep();
      }
    }, 1000);
  }

  private applyAiStatusToMedia(
    item: MissionMediaPreview,
    event: AiAnalysisStatusChangedEvent,
    status: string,
  ): MissionMediaPreview {
    return {
      ...item,
      status,
      progress: 100,
      savedDetections: event.savedDetections,
      createdAlerts: event.createdAlerts,
      completedAt: event.completedAt,
      errorMessage: event.errorMessage,
    };
  }

  private readImageMetadata(id: string, url: string): void {
    const image = new Image();
    image.onload = () =>
      this.updateMedia(id, { resolution: `${image.naturalWidth} x ${image.naturalHeight}` });
    image.onerror = () => this.updateMedia(id, { resolution: '—' });
    image.src = url;
  }

  private isTab(value: string | null): value is MissionDetailTab {
    return (
      value === 'overview' ||
      value === 'upload' ||
      value === 'processing' ||
      value === 'results' ||
      value === 'towers' ||
      value === 'maintenance' ||
      value === 'activity'
    );
  }

  private formatBytes(bytes: number): string {
    if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
    return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  }

  protected formatTime(seconds: number): string {
    const total = Math.max(0, Math.floor(seconds));
    const minutes = Math.floor(total / 60);
    const remaining = total % 60;
    return `${minutes.toString().padStart(2, '0')}:${remaining.toString().padStart(2, '0')}`;
  }

  private clampPage(page: number, total: number, fallback: number): number {
    if (!Number.isFinite(page)) return fallback;
    return Math.min(Math.max(1, Math.trunc(page)), Math.max(1, total));
  }

  private aiStatusLabel(event: AiAnalysisStatusChangedEvent): string {
    const status = event.status.trim().toLowerCase();
    if (status === 'completed') return 'Đã phân tích';
    if (status === 'failed')
      return event.errorMessage ? `AI lỗi - ${event.errorMessage}` : 'AI lỗi';
    if (status === 'evaluating' || status === 'processing' || status === 'running')
      return 'AI đang phân tích đánh giá';
    if (status === 'pending' || status === 'queued') return 'Đang chờ AI xử lý';
    return 'Đang xử lý AI';
  }

  /**
   * Nhãn trạng thái của tệp đã lưu. `Pending` chỉ nói "chưa có kết quả AI": máy chủ chưa trả trạng thái lượt
   * phân tích nên FE không khẳng định tệp đang được phân tích hay đã lỗi.
   */
  protected savedMediaStatusLabel(status: string): string {
    if (status === 'pending') return 'Chưa có kết quả AI';
    if (status === 'pendingreview') return 'Đã phân tích, chờ thẩm định';
    if (status === 'confirmed' || status === 'approved' || status === 'rejected') {
      return 'Đã thẩm định';
    }
    return status ? `Trạng thái máy chủ: ${status}` : 'Thiếu dữ liệu';
  }

  protected savedMediaStatusTone(status: string): 'success' | 'info' | 'warning' | 'neutral' {
    if (status === 'pending') return 'warning';
    if (status === 'pendingreview') return 'info';
    if (status === 'confirmed' || status === 'approved' || status === 'rejected') return 'success';
    return 'neutral';
  }

  protected savedMediaKindLabel(kind: MissionSavedMedia['kind']): string {
    if (kind === 'image') return 'Ảnh';
    if (kind === 'video') return 'Video';
    return 'Tệp khảo sát';
  }

  /** Vietnamese text for a backend error (business codes are mapped; raw English messages are never shown). */
  private errorMessage(
    error: unknown,
    fallback = 'Không thể thực hiện thao tác. Vui lòng thử lại.',
  ): string {
    return describeHttpError(error, fallback);
  }

  /** Reloads the mission and its member list (surfaces real backend error if reload fails). */
  private reloadMission(missionId: string): void {
    this.api
      .get(missionId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (mission) => {
          if (!this.showAuthorizedMission(mission)) return;
          this.loadAssignmentsOverview(mission.id);
          if (['InProgress', 'Completed'].includes(normalizeMissionStatus(mission.status))) {
            this.loadMediaReviewStatuses(mission.id);
          }
        },
        error: (err: unknown) => {
          if (err instanceof HttpErrorResponse && (err.status === 401 || err.status === 403)) {
            this.showMissionLoadError(err);
            return;
          }
          this.toast.error(this.errorMessage(err, 'Không thể tải lại thông tin nhiệm vụ.'));
        },
      });
  }

  // ==========================================
  // Kết quả phân tích và bảo trì (MF04)
  // ==========================================

  protected ticketForDetection(detectionId: string): MissionMaintenanceTask | null {
    return this.maintenanceTasks().find((t) => t.detectionId === detectionId) ?? null;
  }

  protected defectCropStyle(box: MissionDetectionView['boundingBox']): DefectCropStyle | null {
    return computeDefectCropStyle(box);
  }

  /** Lưu kích thước ảnh gốc của thẻ phát hiện để quy đổi BBox pixel sang phần trăm khớp ảnh thật. */
  protected onDetectionCardImageLoad(itemId: string, event: Event): void {
    const img = event.target as HTMLImageElement | null;
    if (!img || img.naturalWidth <= 0 || img.naturalHeight <= 0) return;

    const current = this.detectionImageDimensions().get(itemId);
    if (current && current.w === img.naturalWidth && current.h === img.naturalHeight) return;

    this.detectionImageDimensions.update((prev) => {
      const next = new Map(prev);
      next.set(itemId, { w: img.naturalWidth, h: img.naturalHeight });
      return next;
    });
  }

  /** Tính vị trí khung khoanh lỗi theo tỷ lệ ảnh gốc; không tự vẽ khung giả khi thiếu tọa độ hợp lệ. */
  protected detectionCardBoxStyle(item: MissionDetectionView): {
    readonly left: string;
    readonly top: string;
    readonly width: string;
    readonly height: string;
  } | null {
    const box = item.boundingBox;
    if (!box || box.x < 0 || box.y < 0 || box.width <= 0 || box.height <= 0) return null;

    const isUnitNormalized =
      box.x <= 1 &&
      box.y <= 1 &&
      box.width <= 1 &&
      box.height <= 1 &&
      box.x + box.width <= 1.005 &&
      box.y + box.height <= 1.005;
    if (isUnitNormalized) {
      return {
        left: `${box.x * 100}%`,
        top: `${box.y * 100}%`,
        width: `${box.width * 100}%`,
        height: `${box.height * 100}%`,
      };
    }

    const dims = this.detectionImageDimensions().get(item.id);
    const naturalW = dims?.w ?? 0;
    const naturalH = dims?.h ?? 0;

    const fitsPercent =
      box.x <= 100 &&
      box.y <= 100 &&
      box.width <= 100 &&
      box.height <= 100 &&
      box.x + box.width <= 100.5 &&
      box.y + box.height <= 100.5;
    if (fitsPercent && !(naturalW > 0 && naturalW <= 320 && box.x + box.width > naturalW * 0.95)) {
      return {
        left: `${box.x}%`,
        top: `${box.y}%`,
        width: `${box.width}%`,
        height: `${box.height}%`,
      };
    }

    if (naturalW <= 0 || naturalH <= 0) return null;
    if (box.x + box.width > naturalW * 1.02 || box.y + box.height > naturalH * 1.02) return null;

    return {
      left: `${Math.max(0, Math.min(95, (box.x / naturalW) * 100))}%`,
      top: `${Math.max(0, Math.min(95, (box.y / naturalH) * 100))}%`,
      width: `${Math.min(100, (box.width / naturalW) * 100)}%`,
      height: `${Math.min(100, (box.height / naturalH) * 100)}%`,
    };
  }

  protected canCreateMaintenance(detection: MissionDetectionView): boolean {
    return canCreateMaintenanceForDetection(detection);
  }

  protected formatDetectedAt(iso: string | null | undefined): string {
    return formatVietnamDateTime(iso);
  }

  protected handleDefectImageError(event: Event): void {
    if (!(event.target instanceof HTMLImageElement)) return;
    event.target.removeAttribute('src');
    event.target.alt = 'Không tải được ảnh gốc';
  }
}
import { FeedbackToast } from '../../../../shared/ui/feedback-toast.directive';
