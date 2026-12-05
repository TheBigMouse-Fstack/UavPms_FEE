import { ChangeDetectionStrategy, Component, computed, DestroyRef, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';
import { auditTime } from 'rxjs';
import { Auth } from '../../../../core/auth/auth';
import { isFieldRole, roleFamily } from '../../../../core/auth/roles';
import { RealtimeRefreshService } from '../../../../core/services/realtime-refresh.service';
import { ToastService } from '../../../../core/toast/toast.service';
import { DataState } from '../../../../shared/components/data-state/data-state';
import { describeHttpError } from '../../../../shared/errors/business-error-messages';
import { FeedbackToast } from '../../../../shared/ui/feedback-toast.directive';
import { AnomalyApi } from '../../../analyst-review/data-access/anomaly-api';
import { DroneManagementApi } from '../../../drones/data-access/drone-management-api';
import { MaintenanceApi } from '../../../maintenance/data-access/maintenance-api';
import { PreMissionApi } from '../../../pre-mission/data-access/pre-mission-api';
import { AnalystHome } from '../../components/analyst-home/analyst-home';
import { DefectStatisticsChart } from '../../components/defect-statistics-chart/defect-statistics-chart';
import { InspectorHome } from '../../components/inspector-home/inspector-home';
import { MissionStatusOverview } from '../../components/mission-status-overview/mission-status-overview';
import { RecentDefectsTable } from '../../components/recent-defects-table/recent-defects-table';
import { TechnicianHome } from '../../components/technician-home/technician-home';
import { sortRecentDefectsByPriority } from '../../data-access/monitor-api';
import { MonitorStore } from '../../data-access/monitor-store';

/**
 * `/dashboard`. SystemAdmin / Manager get an operational overview with 6 live-API KPIs, mission & defect
 * charts, recent defects and notifications; Inspector, Analyst and Technician get their "Việc của tôi" home.
 */
@Component({
  selector: 'app-dashboard',
  imports: [
    FeedbackToast,
    RouterLink,
    DataState,
    RecentDefectsTable,
    DefectStatisticsChart,
    MissionStatusOverview,
    InspectorHome,
    AnalystHome,
    TechnicianHome,
  ],
  providers: [MonitorStore],
  templateUrl: './dashboard.html',
  styleUrl: './dashboard.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Dashboard {
  protected readonly store = inject(MonitorStore);
  private readonly preMissionApi = inject(PreMissionApi);
  private readonly droneApi = inject(DroneManagementApi);
  private readonly anomalyApi = inject(AnomalyApi);
  private readonly maintenanceApi = inject(MaintenanceApi);
  private readonly destroyRef = inject(DestroyRef);
  private readonly toast = inject(ToastService);
  private readonly refreshBus = inject(RealtimeRefreshService);
  private readonly role = inject(Auth).user()?.role;

  /** Field role family, or null for the manager dashboard. Fixed for the lifetime of the page. */
  protected readonly fieldFamily = isFieldRole(this.role) ? roleFamily(this.role) : null;
  protected readonly loadedAt = signal<number | null>(Date.now());

  protected readonly readyAssessmentsCount = signal<number | null>(null);
  protected readonly totalAssessmentsCount = signal<number | null>(null);
  protected readonly availableDronesCount = signal<number | null>(null);
  protected readonly totalDronesCount = signal<number | null>(null);
  protected readonly openMaintenanceCount = signal<number | null>(null);
  protected readonly totalMaintenanceCount = signal<number | null>(null);
  protected readonly pendingReviewCount = signal<number | null>(null);
  private readonly confirmedSeverityMap = signal<
    ReadonlyMap<string, { readonly isEmergency: boolean; readonly severity: number | null }>
  >(new Map());

  protected readonly recentDefectsView = computed(() => {
    const page = this.store.recentDefects();
    if (!page) return page;
    const severityMap = this.confirmedSeverityMap();
    const enriched = page.items.map((item) => {
      if (item.isEmergency !== undefined || item.severity !== undefined || item.priority !== undefined) {
        return item;
      }
      const confirmed = severityMap.get(item.id);
      if (!confirmed) return item;
      return {
        ...item,
        isEmergency: confirmed.isEmergency,
        severity: confirmed.severity,
      };
    });
    return {
      ...page,
      items: sortRecentDefectsByPriority(enriched),
    };
  });

  constructor() {
    if (!this.fieldFamily) {
      this.store.startDashboardPolling();
      this.loadOperationalKpis();
      this.refreshBus.events$
        .pipe(auditTime(300), takeUntilDestroyed(this.destroyRef))
        .subscribe(() => {
          this.loadedAt.set(Date.now());
          this.loadOperationalKpis();
        });
    }
  }

  protected refreshManagerDashboard(): void {
    this.loadedAt.set(Date.now());
    this.store.loadDashboard();
    this.loadOperationalKpis();
  }

  private loadOperationalKpis(): void {
    this.preMissionApi
      .list({ page: 1, pageSize: 50 })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (assessments) => {
          this.totalAssessmentsCount.set(assessments.totalCount || assessments.items.length);
          this.readyAssessmentsCount.set(
            assessments.items.filter((a) => (a.status || '').toUpperCase() === 'READY').length,
          );
        },
        error: (err: unknown) => {
          // Xóa KPI tiền bay để tránh hiển thị số cũ hoặc số 0 giả khi API lỗi.
          this.totalAssessmentsCount.set(null);
          this.readyAssessmentsCount.set(null);
          this.toast.error(describeHttpError(err, 'Không thể tải chỉ số tiền bay từ máy chủ.'));
        },
      });

    this.droneApi
      .getDrones()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (drones) => {
          this.totalDronesCount.set(drones.length);
          this.availableDronesCount.set(
            drones.filter((d) => (d.operationalStatus || '').toUpperCase() === 'AVAILABLE').length,
          );
        },
        error: (err: unknown) => {
          this.totalDronesCount.set(null);
          this.availableDronesCount.set(null);
          this.toast.error(describeHttpError(err, 'Không thể tải chỉ số đội bay UAV từ máy chủ.'));
        },
      });

    this.maintenanceApi
      .list({ pageIndex: 0, pageSize: 50 })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (maintenance) => {
          this.totalMaintenanceCount.set(maintenance.totalCount || maintenance.items.length);
          this.openMaintenanceCount.set(
            maintenance.items.filter((t) => {
              const s = (t.status || '').toUpperCase();
              return s !== 'CLOSED' && s !== 'RESOLVED' && s !== 'CANCELLED' && s !== 'CANCELED';
            }).length,
          );
        },
        error: (err: unknown) => {
          this.totalMaintenanceCount.set(null);
          this.openMaintenanceCount.set(null);
          this.toast.error(describeHttpError(err, 'Không thể tải chỉ số phiếu bảo trì từ máy chủ.'));
        },
      });

    this.anomalyApi
      .listPending({ pageIndex: 1, pageSize: 15 })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (pending) => {
          this.pendingReviewCount.set(pending.totalCount);
        },
        error: (err: unknown) => {
          this.pendingReviewCount.set(null);
          this.toast.error(describeHttpError(err, 'Không thể tải chỉ số khuyết tật chờ thẩm định từ máy chủ.'));
        },
      });

    this.anomalyApi
      .listReviewed('Confirmed', { pageIndex: 1, pageSize: 100 })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (confirmed) => {
          const map = new Map<string, { readonly isEmergency: boolean; readonly severity: number | null }>();
          for (const item of confirmed.items) {
            map.set(item.id, { isEmergency: item.isEmergency, severity: item.severity });
          }
          this.confirmedSeverityMap.set(map);
        },
        error: (err: unknown) => {
          this.toast.error(describeHttpError(err, 'Không thể tải mức độ ưu tiên của sự cố đã xác nhận.'));
        },
      });
  }

  protected onAlertRead(id: string): void {
    this.store.markAlertRead(id);
  }

  protected onAllAlertsRead(): void {
    this.store.markAllAlertsRead();
  }
}
