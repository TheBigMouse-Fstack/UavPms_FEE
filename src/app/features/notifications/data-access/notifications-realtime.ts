import { Injectable, NgZone, inject } from '@angular/core';
import { HubConnection, HubConnectionBuilder, HubConnectionState, LogLevel } from '@microsoft/signalr';
import { Subject } from 'rxjs';
import { Auth } from '../../../core/auth/auth';
import { BackendFallbackService } from '../../../core/http/backend-fallback.service';
import { RealtimeRefreshService } from '../../../core/services/realtime-refresh.service';
import { Mission, MissionCommunicationLog } from '../../../models/missions.models';
import { AppNotification } from '../../../models/notification.models';
import { asRecord, readArray, readFirstNumber, readFirstString, readOptionalNumber, readString } from '../../../shared/utils';
import { extractNotificationActorId, normalizeNotification } from './notifications-api';

const DEDUPE_FALLBACK_WINDOW_MS = 5_000;
const DEDUPE_ID_TTL_MS = 300_000;
const MAX_DEDUPE_CACHE_SIZE = 500;
const MISSION_GROUP_PREFIX = 'mission_';
const ASSESSMENT_GROUP_PREFIX = 'assessment_';
const MAINTENANCE_GROUP_PREFIX = 'maintenance_';
const MISSION_REMINDER_NOTIFICATION_TYPE = 'MISSION_REMINDER';
const MISSION_REFERENCE_TYPE = 'Mission';

export type AiAnalysisRealtimeStatus = 'Pending' | 'Evaluating' | 'Completed' | 'Failed' | string;

export interface AiAnalysisStatusChangedEvent {
  readonly requestId: string;
  readonly batchId: string;
  readonly missionId: string;
  readonly mediaId: string;
  readonly mediaType: string;
  readonly status: AiAnalysisRealtimeStatus;
  readonly savedDetections: number;
  readonly createdAlerts: number;
  readonly errorCode: string;
  readonly errorMessage: string;
  readonly createdAt: string;
  readonly completedAt: string;
}

export type MissionLifecycleEventType =
  | 'CONFIRMED'
  | 'DISPATCHED'
  | 'ASSIGNED'
  | 'CREATED'
  | 'SUSPENDED'
  | 'POSTPONED'
  | 'REASSIGNED'
  | 'RESUMED'
  | 'CANCELLED'
  | 'REMINDER'
  | 'COMMUNICATION'
  | 'CHECKED_IN'
  | 'STARTED'
  | 'COMPLETED'
  | 'OVERDUE'
  | 'DETECTION_REVIEWED'
  | 'MEDIA_UPLOADED'
  | 'MAINTENANCE_TASK_CREATED'
  | 'MAINTENANCE_TASK_STATUS_CHANGED'
  | 'MAINTENANCE_TASK_CLOSED'
  | 'EMERGENCY_ALERT'
  | 'PRIORITY_UPDATED';

export interface MissionLifecycleRealtimeEvent {
  readonly missionId: string;
  readonly type: MissionLifecycleEventType;
  readonly status?: string;
  readonly assignmentId?: string;
  readonly confirmationDeadline?: string;
  readonly priority?: string;
  readonly managerInstructions?: string;
  readonly mission?: Partial<Mission>;
  readonly actorId?: string;
  readonly actorName?: string;
  readonly actorRole?: 'MANAGER' | 'INSPECTOR' | 'ANALYST' | 'TECHNICIAN' | 'SYSTEM' | string;
  readonly allConfirmed?: boolean;
  readonly confirmedCount?: number;
  readonly totalRequiredCount?: number;
  readonly pendingRoles?: readonly string[];
  readonly reason?: string;
  readonly message?: string;
  readonly log?: MissionCommunicationLog;
  readonly detectionId?: string;
  readonly taskId?: string;
  readonly timestamp: string;
}


export type AssessmentRealtimeEventType =
  | 'AssessmentStatusChanged'
  | 'DroneInspectionCompleted'
  | 'AssessmentCompleted'
  | 'MeteoAlertTriggered'
  | string;

export interface AssessmentRealtimeEvent {
  readonly assessmentId: string;
  readonly type: AssessmentRealtimeEventType;
  readonly status?: string;
  readonly droneId?: string;
  readonly droneCode?: string;
  readonly technicalHealth?: string;
  readonly technicalStatus?: string;
  readonly consumedMissionId?: string;
  readonly consumedMissionCode?: string;
  readonly completedMissionId?: string;
  readonly completedMissionCode?: string;
  readonly windSpeed?: number;
  readonly windGust?: number;
  readonly isMeteoSafe?: boolean;
  readonly message?: string;
  readonly actorId?: string;
  readonly actorName?: string;
  readonly actorRole?: string;
  readonly timestamp: string;
}

export type MaintenanceRealtimeEventType =
  | 'CREATED'
  | 'ASSIGNED'
  | 'UPDATED'
  | 'STATUS_CHANGED'
  | 'PROOF_UPLOADED'
  | 'REPORT_SUBMITTED'
  | 'CLOSED'
  | 'CANCELLED';

export interface MaintenanceRealtimeEvent {
  readonly ticketId: string;
  readonly missionId?: string;
  readonly type: MaintenanceRealtimeEventType;
  readonly status?: string;
  readonly technicianId?: string;
  readonly message?: string;
  readonly timestamp: string;
}

@Injectable({
  providedIn: 'root',
})
export class NotificationsRealtime {
  private readonly auth = inject(Auth);
  private readonly backendFallback = inject(BackendFallbackService);
  private readonly refreshBus = inject(RealtimeRefreshService);
  private readonly zone = inject(NgZone);
  private readonly notificationSubject = new Subject<AppNotification>();
  private readonly aiAnalysisStatusSubject = new Subject<AiAnalysisStatusChangedEvent>();
  private readonly missionEventsSubject = new Subject<MissionLifecycleRealtimeEvent>();
  private readonly assessmentEventsSubject = new Subject<AssessmentRealtimeEvent>();
  private readonly maintenanceEventsSubject = new Subject<MaintenanceRealtimeEvent>();
  private readonly statusSubject = new Subject<'connected' | 'disconnected' | 'reconnecting'>();

  private connection: HubConnection | null = null;
  private starting: Promise<void> | null = null;
  private readonly activeMissionGroups = new Set<string>();
  private readonly activeAssessmentGroups = new Set<string>();
  private readonly activeMaintenanceGroups = new Set<string>();
  private isInAssessmentsListGroup = false;
  private isInMaintenanceListGroup = false;
  private readonly seenIds = new Map<string, number>();
  private readonly seenFallbackKeys = new Map<string, number>();

  readonly notifications$ = this.notificationSubject.asObservable();
  readonly aiAnalysisStatus$ = this.aiAnalysisStatusSubject.asObservable();
  readonly missionEvents$ = this.missionEventsSubject.asObservable();
  readonly assessmentEvents$ = this.assessmentEventsSubject.asObservable();
  readonly maintenanceEvents$ = this.maintenanceEventsSubject.asObservable();
  readonly status$ = this.statusSubject.asObservable();

  joinMission(missionId: string): void {
    const cleanId = normalizeGroupId(missionId, MISSION_GROUP_PREFIX);
    if (!cleanId) return;
    this.activeMissionGroups.add(cleanId);
    if (!this.connection || this.connection.state === HubConnectionState.Disconnected) {
      this.connect();
    }
    if (this.connection && this.connection.state === HubConnectionState.Connected) {
      this.connection.invoke('JoinMissionGroup', cleanId).catch(() => undefined);
      this.connection.invoke('JoinMission', cleanId).catch(() => undefined);
      this.connection.invoke('JoinGroup', `${MISSION_GROUP_PREFIX}${cleanId}`).catch(() => undefined);
      this.connection.invoke('JoinGroup', cleanId).catch(() => undefined);
    }
  }

  leaveMission(missionId: string): void {
    const cleanId = normalizeGroupId(missionId, MISSION_GROUP_PREFIX);
    if (!cleanId) return;
    this.activeMissionGroups.delete(cleanId);
    if (this.connection && this.connection.state === HubConnectionState.Connected) {
      this.connection.invoke('LeaveMissionGroup', cleanId).catch(() => undefined);
      this.connection.invoke('LeaveMission', cleanId).catch(() => undefined);
      this.connection.invoke('LeaveGroup', `${MISSION_GROUP_PREFIX}${cleanId}`).catch(() => undefined);
      this.connection.invoke('LeaveGroup', cleanId).catch(() => undefined);
    }
  }

  joinAssessment(assessmentId: string): void {
    const cleanId = normalizeGroupId(assessmentId, ASSESSMENT_GROUP_PREFIX);
    if (!cleanId) return;
    this.activeAssessmentGroups.add(cleanId);
    if (this.connection && this.connection.state === HubConnectionState.Connected) {
      this.connection.invoke('JoinAssessmentGroup', cleanId).catch(() => undefined);
      this.connection.invoke('JoinGroup', `${ASSESSMENT_GROUP_PREFIX}${cleanId}`).catch(() => undefined);
    }
  }

  leaveAssessment(assessmentId: string): void {
    const cleanId = normalizeGroupId(assessmentId, ASSESSMENT_GROUP_PREFIX);
    if (!cleanId) return;
    this.activeAssessmentGroups.delete(cleanId);
    if (this.connection && this.connection.state === HubConnectionState.Connected) {
      this.connection.invoke('LeaveAssessmentGroup', cleanId).catch(() => undefined);
      this.connection.invoke('LeaveGroup', `${ASSESSMENT_GROUP_PREFIX}${cleanId}`).catch(() => undefined);
    }
  }

  joinAssessmentsList(): void {
    this.isInAssessmentsListGroup = true;
    if (this.connection && this.connection.state === HubConnectionState.Connected) {
      this.connection.invoke('JoinAssessmentsListGroup').catch(() => undefined);
      this.connection.invoke('JoinGroup', 'assessments').catch(() => undefined);
    }
  }

  leaveAssessmentsList(): void {
    this.isInAssessmentsListGroup = false;
    if (this.connection && this.connection.state === HubConnectionState.Connected) {
      this.connection.invoke('LeaveAssessmentsListGroup').catch(() => undefined);
      this.connection.invoke('LeaveGroup', 'assessments').catch(() => undefined);
    }
  }

  joinMaintenance(ticketId: string): void {
    const cleanId = normalizeGroupId(ticketId, MAINTENANCE_GROUP_PREFIX);
    if (!cleanId) return;
    this.activeMaintenanceGroups.add(cleanId);
    if (this.connection && this.connection.state === HubConnectionState.Connected) {
      this.connection.invoke('JoinMaintenanceGroup', cleanId).catch(() => undefined);
      this.connection.invoke('JoinGroup', `${MAINTENANCE_GROUP_PREFIX}${cleanId}`).catch(() => undefined);
    }
  }

  leaveMaintenance(ticketId: string): void {
    const cleanId = normalizeGroupId(ticketId, MAINTENANCE_GROUP_PREFIX);
    if (!cleanId) return;
    this.activeMaintenanceGroups.delete(cleanId);
    if (this.connection && this.connection.state === HubConnectionState.Connected) {
      this.connection.invoke('LeaveMaintenanceGroup', cleanId).catch(() => undefined);
      this.connection.invoke('LeaveGroup', `${MAINTENANCE_GROUP_PREFIX}${cleanId}`).catch(() => undefined);
    }
  }

  joinMaintenanceList(): void {
    this.isInMaintenanceListGroup = true;
    if (this.connection && this.connection.state === HubConnectionState.Connected) {
      this.connection.invoke('JoinMaintenanceListGroup').catch(() => undefined);
      this.connection.invoke('JoinGroup', 'maintenance').catch(() => undefined);
    }
  }

  leaveMaintenanceList(): void {
    this.isInMaintenanceListGroup = false;
    if (this.connection && this.connection.state === HubConnectionState.Connected) {
      this.connection.invoke('LeaveMaintenanceListGroup').catch(() => undefined);
      this.connection.invoke('LeaveGroup', 'maintenance').catch(() => undefined);
    }
  }

  connect(): void {
    if (this.connection?.state === HubConnectionState.Connected || this.starting) return;
    const initialHubUrl = this.backendFallback.getActiveHubUrl();
    this.connection = this.buildConnection(initialHubUrl);
    this.registerHandlers(this.connection);
    this.starting = this.connection
      .start()
      .then(() => {
        this.onHubConnected();
      })
      .catch(() => {
        if (!this.backendFallback.isUsingFallback() && this.backendFallback.fallbackHubUrl !== initialHubUrl) {
          this.backendFallback.activateFallback();
          const fallbackConn = this.buildConnection(this.backendFallback.fallbackHubUrl);
          this.connection = fallbackConn;
          this.registerHandlers(fallbackConn);
          return fallbackConn
            .start()
            .then(() => this.onHubConnected())
            .catch(() => this.zone.run(() => this.statusSubject.next('disconnected')));
        }
        this.zone.run(() => this.statusSubject.next('disconnected'));
        return;
      })
      .finally(() => {
        this.starting = null;
      });
  }

  private onHubConnected(): void {
    this.zone.run(() => {
      this.statusSubject.next('connected');
      this.rejoinTrackedGroups();
    });
  }

  private rejoinTrackedGroups(): void {
    for (const mId of this.activeMissionGroups) {
      this.joinMission(mId);
    }
    for (const aId of this.activeAssessmentGroups) {
      this.joinAssessment(aId);
    }
    if (this.isInAssessmentsListGroup) {
      this.joinAssessmentsList();
    }
    for (const tId of this.activeMaintenanceGroups) {
      this.joinMaintenance(tId);
    }
    if (this.isInMaintenanceListGroup) {
      this.joinMaintenanceList();
    }
  }

  disconnect(): void {
    const connection = this.connection;
    this.connection = null;
    this.starting = null;
    this.seenIds.clear();
    this.seenFallbackKeys.clear();
    void connection?.stop();
  }

  /**
   * Khử trùng lặp thông báo SignalR trước khi đẩy vào Store:
   * ưu tiên khóa theo notificationId/eventId, dự phòng khóa tổng hợp trong cửa sổ 5 giây.
   */
  handleIncomingNotification(payload: unknown, now = Date.now()): void {
    this.pruneDedupeCaches(now);
    const normalized = normalizeNotification(payload);
    const actorId = extractNotificationActorId(payload);
    const rawEntityRef = normalized.referenceId ? '' : extractRawEntityRef(payload);
    const typeKey = (normalized.type ?? '').trim().toLowerCase();
    const refKey = (normalized.referenceId || rawEntityRef).trim().toLowerCase();
    const actorOrTitleKey = (actorId || normalized.title || normalized.body).trim().toLowerCase();
    const fallbackKey = `${typeKey}|${refKey}|${actorOrTitleKey}`;

    if (normalized.id) {
      if (this.seenIds.has(normalized.id)) return;
      this.seenIds.set(normalized.id, now);
      this.seenFallbackKeys.set(fallbackKey, now);
    } else {
      const prevTs = this.seenFallbackKeys.get(fallbackKey);
      if (prevTs !== undefined && now - prevTs < DEDUPE_FALLBACK_WINDOW_MS) return;
      this.seenFallbackKeys.set(fallbackKey, now);
    }

    this.zone.run(() => {
      this.notificationSubject.next(normalized);
      this.refreshBus.notify('notification');
    });
  }

  private pruneDedupeCaches(now: number): void {
    for (const [key, ts] of this.seenFallbackKeys) {
      if (now - ts >= DEDUPE_FALLBACK_WINDOW_MS) {
        this.seenFallbackKeys.delete(key);
      }
    }
    for (const [id, ts] of this.seenIds) {
      if (now - ts >= DEDUPE_ID_TTL_MS) {
        this.seenIds.delete(id);
      }
    }
    while (this.seenIds.size > MAX_DEDUPE_CACHE_SIZE) {
      const oldestKey = this.seenIds.keys().next().value;
      if (oldestKey === undefined) break;
      this.seenIds.delete(oldestKey);
    }
    while (this.seenFallbackKeys.size > MAX_DEDUPE_CACHE_SIZE) {
      const oldestKey = this.seenFallbackKeys.keys().next().value;
      if (oldestKey === undefined) break;
      this.seenFallbackKeys.delete(oldestKey);
    }
  }

  private buildConnection(hubUrl: string = this.backendFallback.getActiveHubUrl()): HubConnection {
    return new HubConnectionBuilder()
      .withUrl(hubUrl, {
        accessTokenFactory: () => this.auth.session()?.tokens.accessToken ?? '',
      })
      .withAutomaticReconnect()
      .configureLogging(LogLevel.Warning)
      .build();
  }

  private registerHandlers(connection: HubConnection): void {
    const receive = (payload: unknown) => this.handleIncomingNotification(payload);
    connection.on('ReceiveNotification', receive);
    connection.on('NotificationReceived', receive);
    connection.on('NewNotification', receive);
    connection.on('notification', receive);

    // AI Status handler
    connection.on('AiAnalysisStatusChanged', (payload: unknown) => {
      this.zone.run(() => {
        this.aiAnalysisStatusSubject.next(normalizeAiAnalysisStatus(payload));
        this.refreshBus.notify('ai-analysis');
      });
    });

    // MF04 Maintenance ticket real-time handlers
    const emitMaintenance = (type: MaintenanceRealtimeEventType, payload: unknown) => {
      const parsed = normalizeMaintenanceRealtimeEvent(type, payload);
      this.zone.run(() => {
        this.maintenanceEventsSubject.next(parsed);
        this.refreshBus.notify('maintenance');
      });
    };

    // MF02 Lifecycle & Dispatch Real-time handlers
    const emitLifecycle = (type: MissionLifecycleEventType, payload: unknown, inferFromStatus = false) => {
      const parsed = normalizeMissionLifecycleEvent(type, payload, inferFromStatus);
      this.zone.run(() => {
        this.missionEventsSubject.next(parsed);
        this.refreshBus.notify('mission');
      });
      // Chuyển tiếp sự kiện bảo trì phát qua kênh vòng đời nhiệm vụ sang luồng bảo trì để màn phiếu tự cập nhật.
      if (parsed.type.startsWith('MAINTENANCE_')) {
        emitMaintenance(maintenanceTypeFromLifecycle(parsed.type), payload);
      }
      return parsed;
    };

    connection.on('MissionLifecycleEvent', (payload: unknown) => {
      const data = asRecord(payload);
      const type = (readString(data, 'type').toUpperCase() as MissionLifecycleEventType) || 'CONFIRMED';
      emitLifecycle(type, payload);
    });

    connection.on('ReceiveMissionLifecycleEvent', (payload: unknown) => {
      const data = asRecord(payload);
      const type = (readString(data, 'type').toUpperCase() as MissionLifecycleEventType) || 'CONFIRMED';
      emitLifecycle(type, payload);
    });

    connection.on('ReceiveMissionLifecycle', (payload: unknown) => {
      const data = asRecord(payload);
      const type = (readString(data, 'type').toUpperCase() as MissionLifecycleEventType) || 'CONFIRMED';
      emitLifecycle(type, payload);
    });

    connection.on('MissionLifecycleChanged', (payload: unknown) => {
      const data = asRecord(payload);
      const type = (readString(data, 'type').toUpperCase() as MissionLifecycleEventType) || 'CONFIRMED';
      emitLifecycle(type, payload);
    });

    connection.on('ReceiveMissionEvent', (payload: unknown) => {
      const data = asRecord(payload);
      const type = (readString(data, 'type').toUpperCase() as MissionLifecycleEventType) || 'CONFIRMED';
      emitLifecycle(type, payload);
    });

    connection.on('MissionConfirmed', (payload: unknown) => emitLifecycle('CONFIRMED', payload));
    connection.on('ReceiveMissionConfirmed', (payload: unknown) => emitLifecycle('CONFIRMED', payload));
    connection.on('MissionAccepted', (payload: unknown) => emitLifecycle('CONFIRMED', payload));
    connection.on('AssignmentAccepted', (payload: unknown) => emitLifecycle('CONFIRMED', payload));
    connection.on('ReceiveAssignmentAccepted', (payload: unknown) => emitLifecycle('CONFIRMED', payload));
    connection.on('MissionDispatched', (payload: unknown) => emitLifecycle('DISPATCHED', payload));
    connection.on('MissionAssigned', (payload: unknown) => emitLifecycle('DISPATCHED', payload));
    connection.on('MissionCreated', (payload: unknown) => emitLifecycle('DISPATCHED', payload));
    connection.on('ReceiveMissionAssigned', (payload: unknown) => emitLifecycle('DISPATCHED', payload));
    connection.on('ReceiveMissionCreated', (payload: unknown) => emitLifecycle('DISPATCHED', payload));
    connection.on('AssignmentCreated', (payload: unknown) => emitLifecycle('DISPATCHED', payload));
    connection.on('MissionSuspended', (payload: unknown) => emitLifecycle('SUSPENDED', payload));
    connection.on('MissionPostponed', (payload: unknown) => emitLifecycle('POSTPONED', payload));
    connection.on('ReceiveMissionPostponed', (payload: unknown) => emitLifecycle('POSTPONED', payload));
    connection.on('AssignmentPostponed', (payload: unknown) => emitLifecycle('POSTPONED', payload));
    connection.on('ReceiveAssignmentPostponed', (payload: unknown) => emitLifecycle('POSTPONED', payload));
    connection.on('MissionReassigned', (payload: unknown) => emitLifecycle('REASSIGNED', payload));
    connection.on('ReceiveMissionReassigned', (payload: unknown) => emitLifecycle('REASSIGNED', payload));
    connection.on('MissionPriorityUpdated', (payload: unknown) => emitLifecycle('PRIORITY_UPDATED', payload));
    connection.on('MissionResumed', (payload: unknown) => emitLifecycle('RESUMED', payload));
    connection.on('MissionCancelled', (payload: unknown) => emitLifecycle('CANCELLED', payload));
    connection.on('MissionCommunicationReceived', (payload: unknown) => emitLifecycle('COMMUNICATION', payload));
    connection.on('MissionReminderSent', (payload: unknown) => {
      const reminder = emitLifecycle('REMINDER', payload);
      const notification = normalizeNotification(payload);
      this.handleIncomingNotification({
        ...notification,
        type: MISSION_REMINDER_NOTIFICATION_TYPE,
        referenceType: MISSION_REFERENCE_TYPE,
        referenceId: notification.referenceId || reminder.missionId || undefined,
      });
    });
    connection.on('MissionConfirmationOverdue', (payload: unknown) => emitLifecycle('OVERDUE', payload));
    connection.on('MissionUpdated', (payload: unknown) => emitLifecycle('CONFIRMED', payload));
    connection.on('ReceiveMissionUpdated', (payload: unknown) => emitLifecycle('CONFIRMED', payload));
    connection.on('DetectionReviewed', (payload: unknown) => emitLifecycle('DETECTION_REVIEWED', payload));
    connection.on('MissionMediaUploaded', (payload: unknown) => emitLifecycle('MEDIA_UPLOADED', payload));
    connection.on('MaintenanceTaskCreated', (payload: unknown) => emitLifecycle('MAINTENANCE_TASK_CREATED', payload));
    connection.on('MaintenanceTaskUpdated', (payload: unknown) => emitLifecycle('MAINTENANCE_TASK_STATUS_CHANGED', payload));
    connection.on('MaintenanceTaskStatusChanged', (payload: unknown) => emitLifecycle('MAINTENANCE_TASK_STATUS_CHANGED', payload));
    connection.on('MaintenanceTaskClosed', (payload: unknown) => emitLifecycle('MAINTENANCE_TASK_CLOSED', payload));
    connection.on('MissionStatusChanged', (payload: unknown) => emitLifecycle('CONFIRMED', payload, true));
    connection.on('MissionCheckedIn', (payload: unknown) => emitLifecycle('CHECKED_IN', payload));
    connection.on('ReceiveMissionCheckedIn', (payload: unknown) => emitLifecycle('CHECKED_IN', payload));
    connection.on('InspectorCheckedIn', (payload: unknown) => emitLifecycle('CHECKED_IN', payload));
    connection.on('MissionReady', (payload: unknown) => emitLifecycle('CHECKED_IN', payload));
    connection.on('ReceiveMissionReady', (payload: unknown) => emitLifecycle('CHECKED_IN', payload));
    connection.on('MissionStarted', (payload: unknown) => emitLifecycle('STARTED', payload));
    connection.on('ReceiveMissionStarted', (payload: unknown) => emitLifecycle('STARTED', payload));
    connection.on('MissionCompleted', (payload: unknown) => emitLifecycle('COMPLETED', payload));
    connection.on('ReceiveMissionCompleted', (payload: unknown) => emitLifecycle('COMPLETED', payload));

    connection.on('MaintenanceRealtimeEvent', (payload: unknown) => emitMaintenance('UPDATED', payload));
    connection.on('ReceiveMaintenanceRealtimeEvent', (payload: unknown) => emitMaintenance('UPDATED', payload));
    connection.on('ReceiveMaintenanceEvent', (payload: unknown) => emitMaintenance('UPDATED', payload));
    connection.on('MaintenanceTicketCreated', (payload: unknown) => emitMaintenance('CREATED', payload));
    connection.on('MaintenanceTicketAssigned', (payload: unknown) => emitMaintenance('ASSIGNED', payload));
    connection.on('MaintenanceTicketUpdated', (payload: unknown) => emitMaintenance('UPDATED', payload));
    connection.on('MaintenanceTicketDueDateExtended', (payload: unknown) => emitMaintenance('UPDATED', payload));
    connection.on('MaintenanceTicketStatusChanged', (payload: unknown) => emitMaintenance('STATUS_CHANGED', payload));
    connection.on('MaintenanceProofUploaded', (payload: unknown) => emitMaintenance('PROOF_UPLOADED', payload));
    connection.on('ReceiveMaintenanceProofUploaded', (payload: unknown) => emitMaintenance('PROOF_UPLOADED', payload));
    connection.on('MaintenanceReportSubmitted', (payload: unknown) => emitMaintenance('REPORT_SUBMITTED', payload));
    connection.on('ReceiveMaintenanceReportSubmitted', (payload: unknown) => emitMaintenance('REPORT_SUBMITTED', payload));
    connection.on('MaintenanceTicketClosed', (payload: unknown) => emitMaintenance('CLOSED', payload));
    connection.on('MaintenanceTicketCancelled', (payload: unknown) => emitMaintenance('CANCELLED', payload));
    connection.on('MaintenanceTicketDeleted', (payload: unknown) => emitMaintenance('CLOSED', payload));
    connection.on('EmergencyAlert', (payload: unknown) => emitLifecycle('EMERGENCY_ALERT', payload));
    connection.on('EmergencyAlertTriggered', (payload: unknown) => emitLifecycle('EMERGENCY_ALERT', payload));

    // MF01 Pre-Mission Assessment Real-time handlers
    const emitAssessment = (defaultType: AssessmentRealtimeEventType, payload: unknown) => {
      const parsed = normalizeAssessmentRealtimeEvent(defaultType, payload);
      this.zone.run(() => {
        this.assessmentEventsSubject.next(parsed);
        this.refreshBus.notify('assessment');
      });
    };

    connection.on('AssessmentRealtimeEvent', (payload: unknown) => {
      const data = asRecord(payload);
      const type = readFirstString(data, ['type', 'Type'], 'AssessmentStatusChanged');
      emitAssessment(type, payload);
    });
    connection.on('AssessmentStatusChanged', (payload: unknown) => emitAssessment('AssessmentStatusChanged', payload));
    connection.on('DroneInspectionCompleted', (payload: unknown) => emitAssessment('DroneInspectionCompleted', payload));
    connection.on('AssessmentCompleted', (payload: unknown) => emitAssessment('AssessmentCompleted', payload));
    connection.on('MeteoAlertTriggered', (payload: unknown) => emitAssessment('MeteoAlertTriggered', payload));

    connection.onreconnecting(() => this.zone.run(() => this.statusSubject.next('reconnecting')));
    connection.onreconnected(() => this.onHubConnected());
    connection.onclose(() => this.zone.run(() => this.statusSubject.next('disconnected')));
  }
}

const normalizeGroupId = (rawId: string, prefix: string): string => {
  const trimmed = rawId.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith(prefix)) {
    return trimmed.slice(prefix.length);
  }
  return trimmed;
};

const extractRawEntityRef = (payload: unknown): string => {
  const raw = asRecord(payload);
  if (!raw) return '';
  const nested = asRecord(raw['notification']) ?? asRecord(raw['data']) ?? raw;
  return readFirstString(nested, ['missionId', 'MissionId', 'ticketId', 'TicketId', 'anomalyId', 'AnomalyId']);
};

const optionalFirstString = (source: Record<string, unknown> | null, keys: readonly string[]): string | undefined =>
  readFirstString(source, keys) || undefined;

const optionalFirstNumber = (source: Record<string, unknown> | null, keys: readonly string[]): number | undefined => {
  for (const key of keys) {
    const val = readOptionalNumber(source, key);
    if (val !== null) return val;
  }
  return undefined;
};

const normalizeAiAnalysisStatus = (payload: unknown): AiAnalysisStatusChangedEvent => {
  const source = asRecord(payload);
  return {
    requestId: readFirstString(source, ['requestId', 'RequestId']),
    batchId: readFirstString(source, ['batchId', 'BatchId']),
    missionId: readFirstString(source, ['missionId', 'MissionId']),
    mediaId: readFirstString(source, ['mediaId', 'MediaId']),
    mediaType: readFirstString(source, ['mediaType', 'MediaType']),
    status: readFirstString(source, ['status', 'Status']),
    savedDetections: readFirstNumber(source, ['savedDetections', 'SavedDetections']),
    createdAlerts: readFirstNumber(source, ['createdAlerts', 'CreatedAlerts']),
    errorCode: readFirstString(source, ['errorCode', 'ErrorCode']),
    errorMessage: readFirstString(source, ['errorMessage', 'ErrorMessage']),
    createdAt: readFirstString(source, ['createdAt', 'CreatedAt']),
    completedAt: readFirstString(source, ['completedAt', 'CompletedAt']),
  };
};

/** Nhận diện loại sự kiện vòng đời nhiệm vụ từ `type` / `eventType` hoặc `status` (không phân biệt hoa thường). */
const lifecycleTypeFromText = (text: string): MissionLifecycleEventType | null => {
  const key = text.toLowerCase().replace(/[^a-z]/g, '').replace(/^mission/, '');
  if (key === 'checkedin' || key === 'ready') return 'CHECKED_IN';
  if (key === 'started' || key === 'inprogress') return 'STARTED';
  if (key === 'completed') return 'COMPLETED';
  if (key === 'confirmed' || key === 'accepted' || key === 'assignmentaccepted') return 'CONFIRMED';
  if (key === 'dispatched' || key === 'created' || key === 'assigned') return 'DISPATCHED';
  if (key === 'reminder' || key === 'remindersent') return 'REMINDER';
  if (key === 'overdue' || key === 'confirmationoverdue') return 'OVERDUE';
  return null;
};

function normalizeMissionLifecycleEvent(
  defaultType: MissionLifecycleEventType,
  payload: unknown,
  inferFromStatus = false,
): MissionLifecycleRealtimeEvent {
  const raw = asRecord(payload);
  const source = asRecord(raw?.['data']) ?? raw;
  const rawType = readFirstString(source, ['type', 'Type', 'eventType', 'EventType']).toUpperCase();
  let type: MissionLifecycleEventType = defaultType;
  if (rawType === 'ASSIGNED' || rawType === 'CREATED' || rawType === 'DISPATCHED' || rawType === 'MISSIONDISPATCHED' || rawType === 'MISSIONASSIGNED' || rawType === 'MISSIONCREATED') {
    type = 'DISPATCHED';
  } else if (rawType) {
    type = lifecycleTypeFromText(rawType) ?? (rawType as MissionLifecycleEventType);
  } else if (inferFromStatus) {
    // Sự kiện đổi trạng thái chung (MissionStatusChanged) chỉ mang `status`: Confirmed / Ready / InProgress / Completed.
    type = lifecycleTypeFromText(readFirstString(source, ['status', 'Status'])) ?? defaultType;
  }
  const missionId = readFirstString(source, ['missionId', 'MissionId', 'id', 'Id', 'entityId', 'EntityId']);
  const actorRole = (readFirstString(source, ['actorRole', 'ActorRole', 'senderRole', 'SenderRole']).toUpperCase() as 'MANAGER' | 'INSPECTOR' | 'SYSTEM') || undefined;
  const actorName = optionalFirstString(source, ['actorName', 'ActorName', 'senderName', 'SenderName']);
  const reason = optionalFirstString(source, ['reason', 'Reason']);
  const message = optionalFirstString(source, ['message', 'Message', 'content', 'Content']);
  const timestamp = readFirstString(source, ['timestamp', 'Timestamp', 'createdAt', 'CreatedAt']);

  let log: MissionCommunicationLog | undefined = undefined;
  const logRecord = asRecord(source?.['log']);
  if (logRecord) {
    log = {
      id: readString(logRecord, 'id', `log-${Date.now()}`),
      senderId: readString(logRecord, 'senderId', 'user'),
      senderName: readString(logRecord, 'senderName', actorName || 'Hệ thống'),
      senderRole: (readString(logRecord, 'senderRole').toUpperCase() as 'MANAGER' | 'INSPECTOR' | 'SYSTEM') || 'SYSTEM',
      type: (readString(logRecord, 'type').toUpperCase() as MissionCommunicationLog['type']) || 'DISPATCH',
      content: readString(logRecord, 'content', message || ''),
      timestamp: readString(logRecord, 'timestamp', timestamp),
    };
  } else if (message) {
    log = {
      id: `log-${Date.now()}`,
      senderId: readFirstString(source, ['actorId', 'ActorId'], 'user'),
      senderName: actorName || (actorRole === 'MANAGER' ? 'Quản lý vận hành' : 'Thanh tra viên'),
      senderRole: actorRole || 'SYSTEM',
      type: type === 'CONFIRMED' ? 'CONFIRM' : type === 'REMINDER' ? 'REMINDER' : type === 'SUSPENDED' ? 'SUSPEND' : type === 'POSTPONED' ? 'POSTPONE' : 'DISPATCH',
      content: message,
      timestamp,
    };
  }

  const assignmentId = optionalFirstString(source, ['assignmentId', 'AssignmentId']);
  const allConfirmed = source?.['allConfirmed'] !== undefined ? Boolean(source['allConfirmed']) : (source?.['AllConfirmed'] !== undefined ? Boolean(source['AllConfirmed']) : undefined);
  const confirmedCount = optionalFirstNumber(source, ['confirmedCount', 'ConfirmedCount']);
  const totalRequiredCount = optionalFirstNumber(source, ['totalRequiredCount', 'TotalRequiredCount']);
  const rawPending = source?.['pendingRoles'] ?? source?.['PendingRoles'];
  const pendingRoles = Array.isArray(rawPending) ? readArray(rawPending).map(String) : undefined;
  const detectionId = optionalFirstString(source, ['detectionId', 'DetectionId', 'anomalyId', 'AnomalyId']);
  const taskId = optionalFirstString(source, ['taskId', 'TaskId', 'maintenanceTaskId', 'MaintenanceTaskId']);

  return {
    missionId,
    type,
    status: optionalFirstString(source, ['status', 'Status']),
    assignmentId,
    confirmationDeadline: optionalFirstString(source, ['confirmationDeadline', 'ConfirmationDeadline']),
    managerInstructions: optionalFirstString(source, ['managerInstructions', 'ManagerInstructions']),
    actorId: optionalFirstString(source, ['actorId', 'ActorId']),
    actorName,
    actorRole,
    allConfirmed,
    confirmedCount,
    totalRequiredCount,
    pendingRoles,
    reason,
    message,
    log,
    detectionId,
    taskId,
    timestamp,
    mission: asRecord(source?.['mission']) ? (source?.['mission'] as Partial<Mission>) : undefined,
  };
}

function normalizeAssessmentRealtimeEvent(
  defaultType: AssessmentRealtimeEventType,
  payload: unknown
): AssessmentRealtimeEvent {
  const raw = asRecord(payload);
  const source = asRecord(raw?.['data']) ?? raw;
  const type = readFirstString(source, ['type', 'Type'], defaultType);
  const assessmentId = readFirstString(source, ['assessmentId', 'AssessmentId', 'id', 'Id']);
  return {
    assessmentId,
    type,
    status: optionalFirstString(source, ['status', 'Status']),
    droneId: optionalFirstString(source, ['droneId', 'DroneId']),
    droneCode: optionalFirstString(source, ['droneCode', 'DroneCode']),
    technicalHealth: optionalFirstString(source, ['technicalHealth', 'TechnicalHealth']),
    technicalStatus: optionalFirstString(source, ['technicalStatus', 'TechnicalStatus']),
    consumedMissionId: optionalFirstString(source, ['completedMissionId', 'CompletedMissionId', 'consumedMissionId', 'ConsumedMissionId']),
    consumedMissionCode: optionalFirstString(source, ['completedMissionCode', 'CompletedMissionCode', 'consumedMissionCode', 'ConsumedMissionCode']),
    completedMissionId: optionalFirstString(source, ['completedMissionId', 'CompletedMissionId', 'consumedMissionId', 'ConsumedMissionId']),
    completedMissionCode: optionalFirstString(source, ['completedMissionCode', 'CompletedMissionCode', 'consumedMissionCode', 'ConsumedMissionCode']),
    windSpeed: optionalFirstNumber(source, ['windSpeed', 'WindSpeed']),
    windGust: optionalFirstNumber(source, ['windGust', 'WindGust']),
    isMeteoSafe: source?.['isMeteoSafe'] !== undefined ? Boolean(source['isMeteoSafe']) : (source?.['IsMeteoSafe'] !== undefined ? Boolean(source['IsMeteoSafe']) : undefined),
    message: optionalFirstString(source, ['message', 'Message']),
    actorId: optionalFirstString(source, ['actorId', 'ActorId']),
    actorName: optionalFirstString(source, ['actorName', 'ActorName']),
    actorRole: optionalFirstString(source, ['actorRole', 'ActorRole']),
    timestamp: readFirstString(source, ['timestamp', 'Timestamp', 'createdAt', 'CreatedAt']),
  };
}

function maintenanceTypeFromLifecycle(type: string): MaintenanceRealtimeEventType {
  if (type.includes('CREATED')) return 'CREATED';
  if (type.includes('ASSIGNED')) return 'ASSIGNED';
  if (type.includes('CANCEL')) return 'CANCELLED';
  if (type.includes('CLOSED')) return 'CLOSED';
  if (type.includes('REPORT') || type.includes('SUBMIT')) return 'REPORT_SUBMITTED';
  if (type.includes('PROOF')) return 'PROOF_UPLOADED';
  if (type.includes('STATUS')) return 'STATUS_CHANGED';
  return 'UPDATED';
}

function resolveMaintenanceEventType(
  rawType: string,
  fallback: MaintenanceRealtimeEventType,
): MaintenanceRealtimeEventType {
  const upper = rawType.trim().toUpperCase();
  if (!upper) return fallback;
  if (
    upper === 'CREATED' ||
    upper === 'ASSIGNED' ||
    upper === 'UPDATED' ||
    upper === 'STATUS_CHANGED' ||
    upper === 'PROOF_UPLOADED' ||
    upper === 'REPORT_SUBMITTED' ||
    upper === 'CLOSED' ||
    upper === 'CANCELLED'
  ) {
    return upper;
  }
  return maintenanceTypeFromLifecycle(upper);
}

function normalizeMaintenanceRealtimeEvent(
  type: MaintenanceRealtimeEventType,
  payload: unknown,
): MaintenanceRealtimeEvent {
  const raw = asRecord(payload);
  const source = asRecord(raw?.['data']) ?? raw;
  const rawType = readFirstString(source, ['type', 'Type', 'eventType', 'EventType']);
  return {
    ticketId: readFirstString(source, ['ticketId', 'TicketId', 'maintenanceTicketId', 'MaintenanceTicketId', 'taskId', 'TaskId', 'id', 'Id']),
    missionId: optionalFirstString(source, ['missionId', 'MissionId']),
    type: resolveMaintenanceEventType(rawType, type),
    status: optionalFirstString(source, ['status', 'Status']),
    technicianId: optionalFirstString(source, ['technicianId', 'TechnicianId']),
    message: optionalFirstString(source, ['message', 'Message']),
    timestamp: readFirstString(source, ['timestamp', 'Timestamp', 'createdAt', 'CreatedAt']),
  };
}
