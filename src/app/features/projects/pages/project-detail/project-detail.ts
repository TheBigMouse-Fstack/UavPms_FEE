import { DecimalPipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, DestroyRef, effect, inject, input, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Router, RouterLink } from '@angular/router';
import { finalize, Observable } from 'rxjs';
import { ToastService } from '../../../../core/toast/toast.service';
import {
  InspectionProjectDetail,
  InspectionProjectSummary,
  ProjectMissionSummary,
  ProjectTower,
} from '../../../../models/projects.models';
import { DataState } from '../../../../shared/components/data-state/data-state';
import { Pagination } from '../../../../shared/components/pagination/pagination';
import { describeHttpError, readBackendError } from '../../../../shared/errors/business-error-messages';
import { statusColorClass, statusLabel } from '../../../../shared/status/status';
import { DEFAULT_PAGE_SIZE, formatVietnamDate, formatVietnamDateTime } from '../../../../shared/utils';
import { ProjectReasonDialog } from '../../components/project-reason-dialog/project-reason-dialog';
import {
  canCancelProject,
  canCompleteProject,
  canEditProject,
  projectStatusLabel,
  projectStatusToneClass,
} from '../../data-access/project-labels';
import { ProjectsApi } from '../../data-access/projects-api';

const PAGE_SIZE = DEFAULT_PAGE_SIZE;
const HTTP_NOT_FOUND = 404;
const FULL_PROGRESS_PERCENT = 100;

type PendingAction = 'complete' | 'cancel' | null;
type DetailTab = 'towers' | 'missions';
type TowerSortKey = 'line-asc' | 'line-desc' | 'seq-asc' | 'seq-desc';

const TAB_ORDER: readonly DetailTab[] = ['towers', 'missions'];
const TAB_LABEL_IDS: Readonly<Record<DetailTab, string>> = {
  towers: 'project-towers-title',
  missions: 'project-missions-title',
};

interface LineSortable {
  readonly transmissionLineCode: string | null;
  readonly sequenceOrder: number | null;
}

const paginateSlice = <T>(items: readonly T[], page: number, pageSize: number): readonly T[] => {
  const start = (Math.max(1, page) - 1) * pageSize;
  return items.slice(start, start + pageSize);
};

const matchesQueryFields = (fields: readonly (string | null | undefined)[], query: string): boolean => {
  if (!query) return true;
  return fields.some((field) => (field ?? '').toLowerCase().includes(query));
};

const compareOptionalSeq = (a: number | null, b: number | null, descending = false): number => {
  const fallback = descending ? Number.MIN_SAFE_INTEGER : Number.MAX_SAFE_INTEGER;
  const left = a ?? fallback;
  const right = b ?? fallback;
  return descending ? right - left : left - right;
};

const compareLineAndSequence = (a: LineSortable, b: LineSortable, sort: TowerSortKey): number => {
  const lineA = a.transmissionLineCode ?? '';
  const lineB = b.transmissionLineCode ?? '';
  if (sort === 'line-asc') return lineA.localeCompare(lineB, 'vi') || compareOptionalSeq(a.sequenceOrder, b.sequenceOrder);
  if (sort === 'line-desc') return lineB.localeCompare(lineA, 'vi') || compareOptionalSeq(a.sequenceOrder, b.sequenceOrder);
  if (sort === 'seq-asc') return compareOptionalSeq(a.sequenceOrder, b.sequenceOrder) || lineA.localeCompare(lineB, 'vi');
  return compareOptionalSeq(a.sequenceOrder, b.sequenceOrder, true) || lineA.localeCompare(lineB, 'vi');
};

/** `/projects/:id`: thông tin, tiến độ, phạm vi cột, nhiệm vụ và danh sách bay bù của dự án (BE-REQ-202). */
@Component({
  selector: 'app-project-detail',
  imports: [DecimalPipe, RouterLink, DataState, Pagination, ProjectReasonDialog],
  templateUrl: './project-detail.html',
  styleUrl: './project-detail.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ProjectDetail {
  private readonly api = inject(ProjectsApi);
  private readonly toast = inject(ToastService);
  private readonly router = inject(Router);
  private readonly destroyRef = inject(DestroyRef);

  /** Route parameter (withComponentInputBinding). */
  readonly id = input.required<string>();

  protected readonly statusLabel = projectStatusLabel;
  protected readonly statusClass = projectStatusToneClass;
  protected readonly missionStatusLabel = statusLabel;
  protected readonly missionStatusClass = statusColorClass;
  protected readonly formatDate = (value: string | null): string => formatVietnamDate(value, '—');
  protected readonly formatDateTime = (value: string | null): string => formatVietnamDateTime(value, '—');
  protected readonly pageSize = PAGE_SIZE;

  protected readonly detail = signal<InspectionProjectDetail | null>(null);
  protected readonly loading = signal(true);
  protected readonly notFound = signal(false);
  protected readonly error = signal('');

  protected readonly pendingAction = signal<PendingAction>(null);
  protected readonly actionBusy = signal(false);
  protected readonly actionError = signal('');

  protected readonly activeTab = signal<DetailTab>('towers');
  protected readonly activeTabLabelId = computed(() => TAB_LABEL_IDS[this.activeTab()]);

  protected readonly towerSearch = signal('');
  protected readonly towerSort = signal<TowerSortKey>('line-asc');
  protected readonly towerPage = signal(1);

  protected readonly missionSearch = signal('');
  protected readonly missionPage = signal(1);

  protected readonly status = computed(() => this.detail()?.project.status ?? '');
  protected readonly canEdit = computed(() => canEditProject(this.status()));
  protected readonly canComplete = computed(() => canCompleteProject(this.status()));
  protected readonly canCancel = computed(() => canCancelProject(this.status()));
  protected readonly assignedLines = computed(() => {
    const detail = this.detail();
    if (!detail) return [] as readonly { id: string; label: string }[];
    if (detail.project.transmissionLines?.length) {
      return detail.project.transmissionLines.map((line) => ({
        id: line.id,
        label: line.name ? `${line.lineCode} — ${line.name}` : line.lineCode,
      }));
    }
    const seen = new Set<string>();
    const fallback: { id: string; label: string }[] = [];
    for (const tower of detail.towers) {
      if (!tower.transmissionLineId || seen.has(tower.transmissionLineId)) continue;
      seen.add(tower.transmissionLineId);
      fallback.push({
        id: tower.transmissionLineId,
        label: tower.transmissionLineCode ?? tower.transmissionLineId,
      });
    }
    return fallback;
  });
  protected readonly needsLegacyLineAssignment = computed(() => {
    const detail = this.detail();
    if (!detail || !canEditProject(detail.project.status)) return false;
    return this.assignedLines().length === 0;
  });
  /** Chưa hoàn thành 100% nhiệm vụ hợp lệ hoặc cần giải trình phạm vi → bắt buộc lý do đóng sớm. */
  protected readonly needsEarlyCloseReason = computed(() => {
    const project = this.detail()?.project;
    if (!project) return true;
    return project.requiresScopeReductionReason === true
      || (project.missionProgressPercent ?? 0) < FULL_PROGRESS_PERCENT;
  });

  /**
   * Tiến độ tính theo nhiệm vụ (D-32): dưới 100% là đóng sớm. Đủ 100% mà BE vẫn đòi lý do
   * nghĩa là có nhiệm vụ đã điều phối bị hủy, phạm vi thực tế nhỏ hơn kế hoạch.
   */
  private readonly progressComplete = computed(
    () => (this.detail()?.project.missionProgressPercent ?? 0) >= FULL_PROGRESS_PERCENT,
  );
  protected readonly closeDialogMessage = computed(() => {
    if (!this.needsEarlyCloseReason()) return 'Đợt kiểm tra đã hoàn thành đủ nhiệm vụ. Xác nhận đóng đợt.';
    if (this.progressComplete()) {
      return 'Các nhiệm vụ hợp lệ đã hoàn thành 100%, nhưng đợt có nhiệm vụ đã điều phối bị hủy nên phạm vi thực tế ít hơn kế hoạch. Vui lòng nhập lý do thu hẹp phạm vi.';
    }
    return 'Đợt kiểm tra chưa hoàn thành 100% nhiệm vụ hợp lệ. Vui lòng nhập lý do đóng sớm.';
  });
  protected readonly closeReasonLabel = computed(() =>
    this.progressComplete() ? 'Lý do thu hẹp phạm vi' : 'Lý do đóng sớm',
  );
  protected readonly filteredTowers = computed<readonly ProjectTower[]>(() => {
    const towers = this.detail()?.towers ?? [];
    const query = this.towerSearch().trim().toLowerCase();
    const sortKey = this.towerSort();
    return towers
      .filter((tower) => matchesQueryFields([tower.towerCode, tower.transmissionLineCode], query))
      .sort((a, b) => compareLineAndSequence(a, b, sortKey));
  });

  protected readonly towerTotalPages = computed(() => Math.max(1, Math.ceil(this.filteredTowers().length / PAGE_SIZE)));
  protected readonly effectiveTowerPage = computed(() => Math.min(this.towerPage(), this.towerTotalPages()));
  protected readonly pagedTowers = computed(() => paginateSlice(this.filteredTowers(), this.effectiveTowerPage(), PAGE_SIZE));

  protected readonly filteredMissions = computed<readonly ProjectMissionSummary[]>(() => {
    const missions = this.detail()?.missions ?? [];
    const query = this.missionSearch().trim().toLowerCase();
    return missions.filter((mission) => matchesQueryFields([mission.missionCode, mission.title], query));
  });

  protected readonly missionTotalPages = computed(() => Math.max(1, Math.ceil(this.filteredMissions().length / PAGE_SIZE)));
  protected readonly effectiveMissionPage = computed(() => Math.min(this.missionPage(), this.missionTotalPages()));
  protected readonly pagedMissions = computed(() => paginateSlice(this.filteredMissions(), this.effectiveMissionPage(), PAGE_SIZE));

  constructor() {
    effect(() => {
      const id = this.id();
      untracked(() => {
        this.resetTabFilters();
        this.load(id);
      });
    });
  }

  protected load(id = this.id()): void {
    this.loading.set(true);
    this.error.set('');
    this.notFound.set(false);
    this.api
      .get(id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (detail) => {
          this.detail.set(detail);
          this.loading.set(false);
        },
        error: (error: unknown) => {
          this.loading.set(false);
          this.detail.set(null);
          // Ngoài vùng hoặc đã xóa: BE trả 404.
          if (readBackendError(error).status === HTTP_NOT_FOUND) {
            this.notFound.set(true);
            return;
          }
          this.error.set(describeHttpError(error, 'Không thể tải chi tiết đợt kiểm tra.'));
        },
      });
  }

  protected selectTab(tab: DetailTab): void {
    this.activeTab.set(tab);
  }

  protected onTabKeydown(event: KeyboardEvent): void {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    event.preventDefault();
    const currentIdx = TAB_ORDER.indexOf(this.activeTab());
    const delta = event.key === 'ArrowRight' ? 1 : -1;
    const nextIdx = (currentIdx + delta + TAB_ORDER.length) % TAB_ORDER.length;
    this.activeTab.set(TAB_ORDER[nextIdx]);
    const tablist = (event.currentTarget as HTMLElement | null)?.closest('[role="tablist"]');
    tablist?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[nextIdx]?.focus();
  }

  protected onTowerSearch(event: Event): void {
    this.towerSearch.set((event.target as HTMLInputElement | null)?.value ?? '');
    this.towerPage.set(1);
  }

  protected onTowerSortChange(event: Event): void {
    this.towerSort.set(((event.target as HTMLSelectElement | null)?.value ?? 'line-asc') as TowerSortKey);
    this.towerPage.set(1);
  }

  protected onTowerPageChange(page: number): void {
    this.towerPage.set(page);
  }

  protected onMissionSearch(event: Event): void {
    this.missionSearch.set((event.target as HTMLInputElement | null)?.value ?? '');
    this.missionPage.set(1);
  }

  protected onMissionPageChange(page: number): void {
    this.missionPage.set(page);
  }

  protected openEdit(): void {
    void this.router.navigate(['/projects', this.id(), 'edit']);
  }

  protected askAction(action: PendingAction): void {
    this.actionError.set('');
    this.pendingAction.set(action);
  }

  protected closeAction(): void {
    this.pendingAction.set(null);
  }

  protected confirmComplete(reason: string): void {
    const earlyCloseReason = this.needsEarlyCloseReason() ? reason : undefined;
    this.runAction(this.api.complete(this.id(), earlyCloseReason), 'Đã đóng đợt kiểm tra.', 'Không thể đóng đợt kiểm tra.');
  }

  protected confirmCancel(reason: string): void {
    this.runAction(this.api.cancel(this.id(), reason), 'Đã hủy đợt kiểm tra.', 'Không thể hủy đợt kiểm tra.');
  }

  private resetTabFilters(): void {
    this.activeTab.set('towers');
    this.towerSearch.set('');
    this.towerSort.set('line-asc');
    this.towerPage.set(1);
    this.missionSearch.set('');
    this.missionPage.set(1);
  }

  private runAction(request$: Observable<InspectionProjectSummary>, success: string, fallback: string): void {
    this.actionBusy.set(true);
    this.actionError.set('');
    request$.pipe(takeUntilDestroyed(this.destroyRef), finalize(() => this.actionBusy.set(false))).subscribe({
      next: () => {
        this.pendingAction.set(null);
        this.toast.success(success);
        this.load();
      },
      // PROJECT_HAS_ACTIVE_MISSIONS / PROJECT_SCOPE_REQUIRED / EARLY_CLOSE_REASON_REQUIRED… hiện trong hộp thoại.
      error: (error: unknown) => this.actionError.set(describeHttpError(error, fallback)),
    });
  }
}
