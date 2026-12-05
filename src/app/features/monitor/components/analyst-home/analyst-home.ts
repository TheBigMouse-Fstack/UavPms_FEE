import { DatePipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { Mission, missionStatusLabel, normalizeMissionStatus } from '../../../../models/missions.models';
import { DataState } from '../../../../shared/components/data-state/data-state';
import { statusColorClass } from '../../../../shared/status/status';
import { AnomalyApi } from '../../../analyst-review/data-access/anomaly-api';
import { MonitorApi } from '../../data-access/monitor-api';
import { fieldMissionLink, pollFieldMissions } from '../../data-access/field-dashboard';
import { pollResource } from '../../data-access/polled-resource';
import { FieldHomeHeader } from '../field-home-header/field-home-header';
import { RecentDefectsTable } from '../recent-defects-table/recent-defects-table';
import { FieldAcceptancePanel } from '../field-acceptance-panel/field-acceptance-panel';

export const ANALYST_PENDING_PREVIEW = 5;
export const ANALYST_MISSION_PREVIEW = 5;

const ACTIVE_MISSION_STATUSES = new Set([
  'PendingAcceptance',
  'Confirmed',
  'Assigned',
  'Preparing',
  'Ready',
  'InProgress',
]);

const missionSortTime = (mission: Mission): number => {
  const raw = mission.plannedStart ?? mission.scheduledStartAt ?? mission.createdAt ?? '';
  const parsed = raw ? Date.parse(raw) : NaN;
  return Number.isNaN(parsed) ? 0 : parsed;
};

/** "Việc của tôi" for Analyst: AI detections waiting for review, my missions, and recent system defects. */
@Component({
  selector: 'app-analyst-home',
  imports: [DatePipe, RouterLink, DataState, FieldHomeHeader, RecentDefectsTable, FieldAcceptancePanel],
  templateUrl: './analyst-home.html',
  styleUrl: './analyst-home.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AnalystHome {
  private readonly anomalyApi = inject(AnomalyApi);
  private readonly monitorApi = inject(MonitorApi);
  private readonly defectsPage = signal(1);
  protected readonly missions = pollFieldMissions();

  protected readonly pending = pollResource(() => this.anomalyApi.listPending({ pageIndex: 1, pageSize: ANALYST_PENDING_PREVIEW }), {
    errorMessage: 'Không thể tải danh sách phát hiện AI chờ duyệt.',
  });
  protected readonly defects = pollResource(() => this.monitorApi.getRecentDefects(this.defectsPage(), 5), {
    errorMessage: 'Không thể tải sự cố gần đây.',
  });

  protected readonly loading = computed(() => this.pending.loading() || this.defects.loading() || this.missions.loading());
  protected readonly loadedAt = computed(() => {
    const times = [this.pending.loadedAt(), this.defects.loadedAt(), this.missions.loadedAt()].filter((t): t is number => t !== null);
    return times.length ? Math.max(...times) : null;
  });

  protected readonly pendingTotal = computed(() => this.pending.value()?.totalCount ?? 0);
  protected readonly myMissionsTotal = computed(() => (this.missions.value() ?? []).length);
  protected readonly activeMissionsCount = computed(
    () => (this.missions.value() ?? []).filter((m) => ACTIVE_MISSION_STATUSES.has(normalizeMissionStatus(m.status))).length,
  );
  protected readonly recentDefectsTotal = computed(() => this.defects.value()?.totalCount ?? 0);

  // Chờ duyệt: khẩn cấp trước, rồi mức nghiêm trọng cao hơn, rồi phát hiện gần nhất.
  protected readonly pendingItems = computed(() =>
    [...(this.pending.value()?.items ?? [])]
      .sort((a, b) => {
        if (a.isEmergency !== b.isEmergency) return a.isEmergency ? -1 : 1;
        if (a.severity !== b.severity) return (b.severity ?? 0) - (a.severity ?? 0);
        return (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0);
      })
      .slice(0, ANALYST_PENDING_PREVIEW),
  );

  // Nhiệm vụ của tôi: sắp xếp theo kế hoạch bay hoặc thời điểm tạo gần nhất.
  protected readonly myMissionsPreview = computed(() =>
    [...(this.missions.value() ?? [])]
      .sort((a, b) => missionSortTime(b) - missionSortTime(a))
      .slice(0, ANALYST_MISSION_PREVIEW),
  );

  protected readonly missionLink = fieldMissionLink;

  protected statusLabel(status: string): string {
    const normalized = normalizeMissionStatus(status);
    if (normalized === 'Completed') return 'Hoàn thành';
    return missionStatusLabel(normalized);
  }

  protected statusClass(status: string): string {
    return statusColorClass(normalizeMissionStatus(status));
  }

  protected missionPlannedAt(mission: Mission): string | null {
    return mission.plannedStart ?? mission.scheduledStartAt ?? null;
  }

  protected changeDefectsPage(page: number): void {
    this.defectsPage.set(page);
    this.defects.refresh();
  }

  protected refresh(): void {
    this.pending.refresh();
    this.defects.refresh();
    this.missions.refresh();
  }
}
