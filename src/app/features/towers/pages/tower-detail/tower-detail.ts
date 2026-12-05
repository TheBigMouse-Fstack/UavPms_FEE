import { parseVietnameseDateToIso } from '../../../../shared/utils/date-utils';
import { FeedbackToast } from '../../../../shared/ui/feedback-toast.directive';
import { DatePipe, DecimalPipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, DestroyRef, effect, inject, input, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormBuilder, ReactiveFormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { catchError, finalize, map, of, Subject, switchMap, tap } from 'rxjs';
import { Auth } from '../../../../core/auth/auth';
import { ToastService } from '../../../../core/toast/toast.service';
import { AnomalyValidationStatus, RegionLookup, TowerAnomaly, TowerHistory, TowerHistoryFilters, TowerHistoryStats, TowerUpsertRequest } from '../../../../models/assets.models';
import { AnomalyHistoryService } from '../../../analyst-review/data-access/anomaly-history.service';
import { ConfirmDialog } from '../../../../shared/components/confirm-dialog/confirm-dialog';
import { DataState } from '../../../../shared/components/data-state/data-state';
import { DateInput } from '../../../../shared/components/date-input/date-input';
import { Pagination } from '../../../../shared/components/pagination/pagination';
import { priorityColorClass, statusColorClass } from '../../../../shared/status/status';
import { TowerFormDialog } from '../../components/tower-form-dialog/tower-form-dialog';
import { RegionsApi } from '../../data-access/regions-api';
import {
  ANOMALY_STATUSES,
  anomalyStatusLabel,
  canManageInfrastructure,
  canOpenMaintenance,
  canReviewAnomalies,
  ticketPriorityLabel,
  ticketStatusLabel,
} from '../../data-access/tower-labels';
import {
  apiErrorMessage,
  apiErrorStatus,
  resolveTowerAnomalySeverity,
  TowerAnomalyWithSeverity,
  TowersApi,
} from '../../data-access/towers-api';

export type TowerHistoryTab = 'anomalies' | 'maintenance';

interface HistoryRequest {
  readonly id: string;
  readonly filters: TowerHistoryFilters;
}

@Component({
  selector: 'app-tower-detail',
  imports: [FeedbackToast, DatePipe, DecimalPipe, ReactiveFormsModule, RouterLink, DataState, Pagination, TowerFormDialog, ConfirmDialog, DateInput],
  templateUrl: './tower-detail.html',
  styleUrl: './tower-detail.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class TowerDetail {
  private readonly api = inject(TowersApi);
  private readonly regionsApi = inject(RegionsApi, { optional: true });
  private readonly auth = inject(Auth);
  private readonly toast = inject(ToastService);
  private readonly fb = inject(FormBuilder);
  private readonly destroyRef = inject(DestroyRef);
  private readonly anomalyHistory = inject(AnomalyHistoryService);
  private readonly request$ = new Subject<HistoryRequest>();

  /** Route parameter (bound through withComponentInputBinding). */
  readonly id = input.required<string>();

  /** Optional query parameter (bound through withComponentInputBinding) indicating originating page (e.g. 'gis'). */
  readonly from = input<string>();

  protected readonly statuses = ANOMALY_STATUSES;
  protected readonly anomalyStatusLabel = anomalyStatusLabel;
  protected readonly ticketStatusLabel = ticketStatusLabel;
  protected readonly ticketPriorityLabel = ticketPriorityLabel;
  protected readonly statusColorClass = statusColorClass;
  protected readonly priorityColorClass = priorityColorClass;
  protected readonly anomalySeverity = resolveTowerAnomalySeverity;
  protected readonly canManage = computed(() => canManageInfrastructure(this.auth.user()?.role));
  protected readonly canReview = computed(() => canReviewAnomalies(this.auth.user()?.role));
  protected readonly canOpenTicket = computed(() => canOpenMaintenance(this.auth.user()?.role));

  protected readonly regions = signal<readonly RegionLookup[]>([]);
  protected readonly formOpen = signal(false);
  protected readonly saving = signal(false);
  protected readonly formError = signal('');
  protected readonly statusConfirmOpen = signal(false);
  protected readonly statusBusy = signal(false);
  protected readonly statusError = signal('');
  protected readonly isTowerActive = computed(() => this.tower()?.isActive !== false);

  protected anomalyReviewerName(anomaly: TowerAnomaly): string {
    if (anomaly.validationStatus === 'Pending' || anomaly.validationStatus === 'InReview') {
      return '—';
    }
    return anomaly.validatedByName?.trim() || '—';
  }

  protected cleanTicketDescription(description?: string | null): string {
    const cleaned = (description ?? '').replace(/\[AI\s*Review\]\s*[-:–]?\s*/gi, '').trim();
    return cleaned || '—';
  }

  protected readonly history = signal<TowerHistory | null>(null);
  protected readonly loading = signal(true);
  protected readonly error = signal('');
  protected readonly notFound = signal(false);
  protected readonly activeTab = signal<TowerHistoryTab>('anomalies');
  protected readonly anomalyPage = signal(1);
  protected readonly maintenancePage = signal(1);
  protected readonly pageSize = signal(20);

  protected readonly filters = this.fb.nonNullable.group({
    validationStatus: '' as AnomalyValidationStatus | '',
    from: '',
    to: '',
  });
  private lastValidationStatus: AnomalyValidationStatus | '' = '';

  protected readonly fromDateInput = signal('');
  protected readonly toDateInput = signal('');
  protected readonly dateRangeInvalid = signal(false);
  protected readonly historySearch = signal('');

  protected readonly hasActiveFilters = computed(() =>
    Boolean(
      this.historySearch().trim() ||
        this.filters.controls.validationStatus.value ||
        this.fromDateInput().trim() ||
        this.toDateInput().trim(),
    ),
  );

  protected readonly tower = computed(() => this.history()?.tower ?? null);
  protected readonly maintenance = computed(() => this.history()?.maintenanceHistory ?? []);

  protected readonly anomalies = computed<readonly TowerAnomaly[]>(() => {
    const serverAnomalies = this.history()?.anomalies ?? [];
    const tower = this.tower();
    const towerId = this.id();
    const towerCode = tower?.towerCode;

    const norm = (s?: string | null) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const targetNormCode = norm(towerCode);
    const targetNormId = norm(towerId);

    const reviewedItems = this.anomalyHistory.getReviewedItems();
    const matchingReviewed = reviewedItems.filter((item) => {
      if (item.towerId && (item.towerId === towerId || norm(item.towerId) === targetNormId)) return true;
      if (item.towerCode && targetNormCode && norm(item.towerCode) === targetNormCode) return true;
      return false;
    });

    const map = new Map<string, TowerAnomaly>();

    for (const anom of serverAnomalies) {
      map.set(anom.id, anom);
    }

    for (const it of matchingReviewed) {
      if (!map.has(it.id)) {
        const reviewedAnomaly: TowerAnomalyWithSeverity = {
          id: it.id,
          mediaId: '',
          missionId: it.missionCode ?? '',
          categoryCode: it.categoryCode ?? undefined,
          categoryName: it.categoryName,
          validationStatus: it.validationStatus,
          aiSource: it.aiSource,
          imageUrl: it.mediaUrl,
          detectedAt: it.createdAt,
          validatedAt: it.validationStatus !== 'Pending' && it.validationStatus !== 'InReview' ? it.createdAt : undefined,
          ...(it.severity !== null && it.severity !== undefined ? { severity: it.severity } : {}),
          ...(it.isEmergency ? { isEmergency: true } : {}),
        };
        map.set(it.id, reviewedAnomaly);
      }
    }

    const statusVal = this.filters.controls.validationStatus.value;
    const dateFrom = this.filters.controls.from.value;
    const dateTo = this.filters.controls.to.value;

    let result = Array.from(map.values());
    if (statusVal) {
      result = result.filter((a) => a.validationStatus.toLowerCase() === statusVal.toLowerCase());
    }
    if (dateFrom) {
      result = result.filter((a) => a.detectedAt >= dateFrom);
    }
    if (dateTo) {
      const toEnd = dateTo + 'T23:59:59.999Z';
      result = result.filter((a) => a.detectedAt <= toEnd);
    }

    return result.sort((a, b) => new Date(b.detectedAt).getTime() - new Date(a.detectedAt).getTime());
  });

  protected readonly stats = computed<TowerHistoryStats | null>(() => {
    const base = this.history()?.stats;
    const anomalyList = this.anomalies();
    if (!base && !anomalyList.length) return null;

    const openCount = anomalyList.filter(
      (a) => a.validationStatus === 'Pending' || a.validationStatus === 'InReview' || a.validationStatus === 'Confirmed',
    ).length;
    const pendingCount = anomalyList.filter(
      (a) => a.validationStatus === 'Pending' || a.validationStatus === 'InReview',
    ).length;
    const confirmedCount = anomalyList.filter((a) => a.validationStatus === 'Confirmed').length;

    return {
      totalAnomalies: Math.max(base?.totalAnomalies ?? 0, anomalyList.length),
      openAnomalies: Math.max(base?.openAnomalies ?? 0, openCount),
      pendingAnomalies: Math.max(base?.pendingAnomalies ?? 0, pendingCount),
      confirmedAnomalies: Math.max(base?.confirmedAnomalies ?? 0, confirmedCount),
      totalTickets: base?.totalTickets ?? 0,
      openTickets: base?.openTickets ?? 0,
      inProgressTickets: base?.inProgressTickets ?? 0,
      activeTickets: base?.activeTickets ?? 0,
      lastInspectedAt: base?.lastInspectedAt ?? (anomalyList[0]?.detectedAt || undefined),
    };
  });

  protected readonly anomalyTotalCount = computed(() => this.filteredAnomalies().length);

  protected readonly anomalyTotalPages = computed(() =>
    Math.max(1, Math.ceil(this.anomalyTotalCount() / this.pageSize())),
  );

  protected readonly filteredAnomalies = computed(() => {
    const list = this.anomalies();
    const q = this.historySearch().trim().toLowerCase();
    if (!q) return list;
    return list.filter((a) =>
      (a.categoryName && a.categoryName.toLowerCase().includes(q)) ||
      (a.categoryCode && a.categoryCode.toLowerCase().includes(q)) ||
      (a.validatedByName && a.validatedByName.toLowerCase().includes(q)),
    );
  });

  protected readonly pagedAnomalies = computed(() => {
    const list = this.filteredAnomalies();
    const page = this.anomalyPage();
    const size = this.pageSize();
    return list.slice((page - 1) * size, page * size);
  });

  protected readonly filteredMaintenance = computed(() => {
    const list = this.maintenance();
    const q = this.historySearch().trim().toLowerCase();
    if (!q) return list;
    return list.filter((m) =>
      (m.ticketCode && m.ticketCode.toLowerCase().includes(q)) ||
      (m.description && m.description.toLowerCase().includes(q)) ||
      (m.status && m.status.toLowerCase().includes(q)),
    );
  });

  constructor() {
    this.request$
      .pipe(
        tap(() => { this.loading.set(true); this.error.set(''); this.notFound.set(false); }),
        switchMap(({ id, filters }) =>
          this.api.history(id, filters).pipe(
            map((history) => ({ history, status: 0, error: '' })),
            catchError((error: unknown) => of({ history: null, status: apiErrorStatus(error), error: apiErrorMessage(error, 'Không thể tải lịch sử cột điện.') })),
          ),
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe(({ history, status, error }) => {
        this.loading.set(false);
        if (history) {
          this.history.set(history);
          return;
        }
        this.history.set(null);
        this.notFound.set(status === 404);
        this.error.set(status === 403 ? 'Bạn không có quyền xem cột điện này (ngoài phạm vi khu vực được phân công).' : error);
      });

    this.filters.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((val) => {
        const nextStatus = val.validationStatus ?? '';
        if (nextStatus === this.lastValidationStatus) return;
        this.lastValidationStatus = nextStatus;
        this.applyFilters();
      });

    effect(() => {
      const id = this.id();
      untracked(() => {
        this.anomalyPage.set(1);
        this.maintenancePage.set(1);
        this.load(id);
      });
    });
  }

  protected onSearchEvent(event: Event): void {
    const target = event.target as HTMLInputElement | null;
    this.historySearch.set(target?.value ?? '');
    this.anomalyPage.set(1);
  }

  protected onFromDateChange(value: string): void {
    this.fromDateInput.set(value);
    const iso = parseVietnameseDateToIso(value);
    if (!value || iso) {
      this.filters.controls.from.setValue(iso, { emitEvent: false });
      this.applyFilters();
    }
  }

  protected onToDateChange(value: string): void {
    this.toDateInput.set(value);
    const iso = parseVietnameseDateToIso(value);
    if (!value || iso) {
      this.filters.controls.to.setValue(iso, { emitEvent: false });
      this.applyFilters();
    }
  }

  protected load(id = this.id()): void {
    const value = this.filters.getRawValue();
    const invalidRange = Boolean(value.from && value.to && value.from > value.to);
    this.dateRangeInvalid.set(invalidRange);
    if (invalidRange) return;
    const page = this.activeTab() === 'anomalies' ? this.anomalyPage() : this.maintenancePage();
    this.request$.next({
      id,
      filters: {
        page,
        pageSize: this.pageSize(),
        validationStatus: value.validationStatus || undefined,
        from: value.from || undefined,
        to: value.to || undefined,
      },
    });
  }

  protected applyFilters(): void {
    this.anomalyPage.set(1);
    this.maintenancePage.set(1);
    this.load();
  }

  protected resetFilters(): void {
    this.historySearch.set('');
    this.fromDateInput.set('');
    this.toDateInput.set('');
    this.lastValidationStatus = '';
    this.filters.reset({ validationStatus: '', from: '', to: '' }, { emitEvent: false });
    this.applyFilters();
  }

  protected selectTab(tab: TowerHistoryTab): void {
    if (this.activeTab() === tab) return;
    this.activeTab.set(tab);
    const loadedPage = tab === 'anomalies' ? this.history()?.anomaliesPagination.page : this.history()?.maintenancePagination.page;
    const wantedPage = tab === 'anomalies' ? this.anomalyPage() : this.maintenancePage();
    if (loadedPage !== wantedPage) this.load();
  }

  protected onTabKeydown(event: KeyboardEvent, anomaliesTab: HTMLElement, maintenanceTab: HTMLElement): void {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    event.preventDefault();
    const next: TowerHistoryTab = this.activeTab() === 'anomalies' ? 'maintenance' : 'anomalies';
    this.selectTab(next);
    (next === 'anomalies' ? anomaliesTab : maintenanceTab).focus();
  }

  protected goToAnomalyPage(page: number): void {
    this.anomalyPage.set(page);
    this.load();
  }

  protected goToMaintenancePage(page: number): void {
    this.maintenancePage.set(page);
    this.load();
  }

  protected openEdit(): void {
    const current = this.tower();
    if (!current || !this.canManage()) return;
    if (!this.regions().length) {
      if (current.regionId) {
        this.regions.set([{ id: current.regionId, name: current.regionName || current.regionId }]);
      }
      this.regionsApi?.getAll().pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
        next: (list) => {
          if (list.length) this.regions.set(list);
        },
        error: () => undefined,
      });
    }
    this.formError.set('');
    this.formOpen.set(true);
  }

  protected closeForm(): void {
    this.formOpen.set(false);
  }

  protected save(request: TowerUpsertRequest): void {
    const current = this.tower();
    if (!current || !this.canManage()) return;
    this.saving.set(true);
    this.formError.set('');
    this.api
      .update(current.id, request)
      .pipe(takeUntilDestroyed(this.destroyRef), finalize(() => this.saving.set(false)))
      .subscribe({
        next: () => {
          this.formOpen.set(false);
          this.toast.success('Đã cập nhật cột điện thành công.');
          this.load();
        },
        error: (error: unknown) => this.formError.set(apiErrorMessage(error, 'Không thể cập nhật cột điện.')),
      });
  }

  protected askToggleStatus(): void {
    if (!this.tower() || !this.canManage()) return;
    this.statusError.set('');
    this.statusConfirmOpen.set(true);
  }

  protected confirmToggleStatus(): void {
    const current = this.tower();
    if (!current || !this.canManage()) return;
    const nextActive = current.isActive === false;
    this.statusBusy.set(true);
    this.statusError.set('');
    this.api
      .setStatus(current.id, nextActive)
      .pipe(takeUntilDestroyed(this.destroyRef), finalize(() => this.statusBusy.set(false)))
      .subscribe({
        next: () => {
          this.statusConfirmOpen.set(false);
          this.toast.success(nextActive ? 'Đã kích hoạt lại cột điện thành công.' : 'Đã ngừng hoạt động cột điện thành công.');
          this.load();
        },
        error: (error: unknown) =>
          this.statusError.set(
            apiErrorMessage(error, nextActive ? 'Không thể kích hoạt lại cột điện.' : 'Không thể ngừng hoạt động cột điện.'),
          ),
      });
  }
}
