import { FeedbackToast } from '../../../../shared/ui/feedback-toast.directive';
import { DatePipe } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, computed, DestroyRef, inject, OnInit, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { finalize, Subscription } from 'rxjs';
import { ToastService } from '../../../../core/toast/toast.service';
import { DateInput } from '../../../../shared/components/date-input/date-input';
import { Pagination } from '../../../../shared/components/pagination/pagination';
import { parseDateInputToIso } from '../../../../shared/utils';
import { formatAsiaDate, parseVietnameseDateToIso } from '../../../../shared/utils/date-utils';
import {
  RegionOption,
  ReportCreateRequest,
  ReportFileFormat,
  ReportItem,
  ReportMissionOption,
} from '../../../../models/reports.models';
import { ReportsApi } from '../../data-access/reports-api';
import { saveReportFile } from '../../data-access/save-report-file';

const FORMAT_LABELS: Record<ReportFileFormat, string> = { pdf: 'PDF', excel: 'Excel' };
const FORMAT_EXTENSIONS: Record<ReportFileFormat, string> = { pdf: 'pdf', excel: 'xlsx' };

function missionCalendarDate(value: string | null | undefined): string {
  if (!value) return '';
  const displayDate = formatAsiaDate(value, { dateOnly: true });
  return parseVietnameseDateToIso(displayDate);
}

@Component({
  selector: 'app-reports-page',
  imports: [FeedbackToast, ReactiveFormsModule, RouterLink, DatePipe, Pagination, DateInput],
  templateUrl: './reports-page.html',
  styleUrl: './reports-page.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ReportsPage implements OnInit {
  private readonly reportsApi = inject(ReportsApi);
  private readonly fb = inject(FormBuilder);
  private readonly destroyRef = inject(DestroyRef);
  private readonly toast = inject(ToastService);

  // State signals
  private activeLoadSub: Subscription | null = null;
  private readonly pageCache = new Map<string, { items: readonly ReportItem[]; totalItems: number; totalPages: number; page: number; cachedAt: number }>();

  protected readonly skeletonRows = Array.from({ length: 10 }, (_, i) => i + 1);
  protected readonly reports = signal<readonly ReportItem[]>([]);
  protected readonly initialLoading = signal(true);
  protected readonly fetching = signal(false);
  protected readonly isLoading = computed(() => this.initialLoading() || this.fetching());
  protected readonly isDownloading = signal<string | null>(null);
  protected readonly activeDownloadMenuId = signal<string | null>(null);
  protected readonly selectedReportId = signal<string | null>(null);
  protected readonly loadError = signal('');

  protected selectReport(item: ReportItem): void {
    this.selectedReportId.update((curr) => (curr === item.id ? null : item.id));
  }

  protected downloadSelected(format: ReportFileFormat): void {
    const id = this.selectedReportId();
    if (!id) return;
    const report = this.reports().find((r) => r.id === id);
    if (report) {
      this.downloadReport(report, format);
    }
  }
  protected readonly isSubmitting = signal(false);
  protected readonly isDeleting = signal(false);
  protected readonly isDeleteConfirmOpen = signal(false);
  protected readonly selectedReportTitle = computed(
    () => this.reports().find((r) => r.id === this.selectedReportId())?.title ?? '',
  );
  protected readonly toastMessage = signal<string | null>(null);
  protected readonly toastType = signal<'success' | 'error' | 'info'>('success');

  // Filter signals
  protected readonly searchQuery = signal('');
  protected readonly selectedRegionId = signal('');
  protected readonly currentPage = signal(1);
  protected readonly pageSize = signal(10);
  protected readonly totalItems = signal(0);
  protected readonly totalPages = signal(1);

  protected readonly regions = signal<readonly RegionOption[]>([]);

  // Create modal
  protected readonly isCreateModalOpen = signal(false);
  protected readonly createType = signal<'defect' | 'mission'>('defect');
  protected readonly missionOptions = signal<readonly ReportMissionOption[]>([]);
  protected readonly missionSearch = signal('');
  protected readonly missionOptionsPage = signal(1);
  protected readonly missionOptionsTotalPages = signal(1);
  protected readonly missionOptionsLoading = signal(false);
  protected readonly missionOptionsError = signal('');
  private readonly selectedMissionId = signal('');
  protected readonly selectedMission = computed(() =>
    this.missionOptions().find((mission) => mission.id === this.selectedMissionId()) ?? null,
  );
  protected readonly missionStartDate = computed(() => missionCalendarDate(this.selectedMission()?.plannedStart));
  protected readonly missionEndDate = computed(() => missionCalendarDate(this.selectedMission()?.plannedEnd));
  private missionSearchTimer?: ReturnType<typeof setTimeout>;
  private missionOptionsSub: Subscription | null = null;
  protected readonly createForm = this.fb.nonNullable.group({
    title: ['', [Validators.required, Validators.maxLength(255)]],
    missionId: [''],
    regionId: [''],
    dateFrom: [''],
    dateTo: [''],
    description: [''],
  });

  private searchDebounceTimer?: ReturnType<typeof setTimeout>;

  protected readonly hasActiveFilters = computed(() =>
    Boolean(
      this.searchQuery().trim() ||
        this.selectedRegionId(),
    ),
  );

  ngOnInit(): void {
    this.loadReports(1);
    this.reportsApi
      .getRegions()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (regions) => this.regions.set(regions),
        error: () => this.showToast('Không thể tải danh sách khu vực.', 'error'),
      });
  }

  private getCacheKey(targetPage: number): string {
    return [
      this.searchQuery().trim().toLowerCase(),
      this.selectedRegionId(),
      targetPage,
      this.pageSize(),
    ].join('|');
  }

  protected loadReports(targetPage = this.currentPage(), options: { forceRefresh?: boolean } = {}): void {
    const cacheKey = this.getCacheKey(targetPage);
    if (!options.forceRefresh) {
      const cached = this.pageCache.get(cacheKey);
      if (cached && Date.now() - cached.cachedAt < 60_000) {
        this.activeLoadSub?.unsubscribe();
        this.fetching.set(false);
        this.loadError.set('');
        this.reports.set(cached.items);
        this.totalItems.set(cached.totalItems);
        this.totalPages.set(cached.totalPages);
        this.currentPage.set(cached.page);
        return;
      }
    }

    this.activeLoadSub?.unsubscribe();
    this.fetching.set(true);
    this.loadError.set('');
    this.activeLoadSub = this.reportsApi
      .listReports({
        search: this.searchQuery().trim(),
        regionId: this.selectedRegionId() || undefined,
        page: targetPage,
        pageSize: this.pageSize(),
        sortBy: 'createdAt',
        sortOrder: 'desc',
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          this.pageCache.set(cacheKey, {
            items: result.items,
            totalItems: result.pagination.totalItems,
            totalPages: result.pagination.totalPages,
            page: result.pagination.page,
            cachedAt: Date.now(),
          });
          this.reports.set(result.items);
          this.totalItems.set(result.pagination.totalItems);
          this.totalPages.set(result.pagination.totalPages);
          this.currentPage.set(result.pagination.page);
          this.initialLoading.set(false);
          this.fetching.set(false);
        },
        error: (err: unknown) => {
          this.initialLoading.set(false);
          this.fetching.set(false);
          if (err instanceof HttpErrorResponse && err.status === 403) {
            this.pageCache.clear();
            this.reports.set([]);
            this.selectedReportId.set(null);
            this.totalItems.set(0);
            this.totalPages.set(1);
            const message = 'Bạn không có quyền xem danh sách báo cáo.';
            this.loadError.set(message);
            this.showToast(message, 'error');
            return;
          }
          this.loadError.set('Không thể tải danh sách báo cáo. Vui lòng thử lại.');
          this.showToast('Không thể tải danh sách báo cáo. Vui lòng thử lại.', 'error');
        },
      });
  }

  protected onSearchEvent(event: Event): void {
    const target = event.target as HTMLInputElement | null;
    this.onSearchInput(target?.value ?? '');
  }

  protected onRegionEvent(event: Event): void {
    const target = event.target as HTMLSelectElement | null;
    this.onRegionChange(target?.value ?? '');
  }

  protected resetFilters(): void {
    clearTimeout(this.searchDebounceTimer);
    this.searchQuery.set('');
    this.selectedRegionId.set('');
    this.loadReports(1);
  }

  protected onSearchInput(val: string): void {
    this.searchQuery.set(val);
    clearTimeout(this.searchDebounceTimer);
    this.searchDebounceTimer = setTimeout(() => {
      this.loadReports(1);
    }, 300);
  }

  protected onRegionChange(regionId: string): void {
    this.selectedRegionId.set(regionId);
    this.loadReports(1);
  }

  protected goToPage(page: number): void {
    if (page < 1 || page > this.totalPages() || page === this.currentPage()) return;
    this.loadReports(page);
  }

  protected refreshReports(): void {
    this.pageCache.clear();
    this.loadReports(this.currentPage(), { forceRefresh: true });
  }

  protected toggleDownloadMenu(id: string, event?: Event): void {
    if (event) event.stopPropagation();
    this.activeDownloadMenuId.update((current) => (current === id ? null : id));
  }

  protected downloadReport(report: ReportItem, format: ReportFileFormat): void {
    const downloadKey = `${report.id}-${format}`;
    if (this.isDownloading()) return;

    this.isDownloading.set(downloadKey);
    this.reportsApi
      .downloadReportFile(report.id, format)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.isDownloading.set(null)),
      )
      .subscribe({
        next: ({ blob, fileName }) => {
          const name = fileName || `${report.code || report.id}.${FORMAT_EXTENSIONS[format]}`;
          saveReportFile(blob, name);
          this.showToast(`Đã tải tệp ${FORMAT_LABELS[format]} thành công.`, 'success');
        },
        error: (err: unknown) => {
          if (err instanceof HttpErrorResponse && err.status === 403) {
            this.showToast('Bạn không có quyền tải báo cáo này.', 'error');
            return;
          }
          this.showToast(`Không thể tải tệp ${FORMAT_LABELS[format]}. Vui lòng thử lại.`, 'error');
        },
      });
  }

  protected openCreateModal(): void {
    clearTimeout(this.missionSearchTimer);
    this.missionOptionsSub?.unsubscribe();
    this.missionSearch.set('');
    this.missionOptions.set([]);
    this.missionOptionsError.set('');
    this.createForm.reset({
      missionId: '',
      regionId: this.selectedRegionId(),
      title: '',
      dateFrom: '',
      dateTo: '',
      description: '',
    });
    this.createType.set('defect');
    this.createForm.controls.title.setValidators([Validators.required, Validators.maxLength(255)]);
    this.createForm.controls.title.updateValueAndValidity();
    this.selectedMissionId.set('');
    this.isCreateModalOpen.set(true);
  }

  protected onCreateTypeChange(event: Event): void {
    const value = (event.target as HTMLSelectElement).value;
    if (value !== 'defect' && value !== 'mission') return;
    this.createType.set(value);
    this.selectedMissionId.set('');
    this.createForm.reset({ title: '', missionId: '', regionId: '', dateFrom: '', dateTo: '', description: '' });
    this.createForm.controls.title.setValidators(value === 'defect' ? [Validators.required, Validators.maxLength(255)] : []);
    this.createForm.controls.title.updateValueAndValidity();
    if (value === 'mission') this.loadMissionOptions(1);
  }

  protected onMissionSearch(event: Event): void {
    const value = (event.target as HTMLInputElement).value;
    this.missionSearch.set(value);
    this.selectedMissionId.set('');
    this.createForm.controls.missionId.setValue('');
    this.createForm.controls.dateFrom.setValue('');
    this.createForm.controls.dateTo.setValue('');
    clearTimeout(this.missionSearchTimer);
    this.missionSearchTimer = setTimeout(() => this.loadMissionOptions(1), 300);
  }

  protected loadMissionOptions(page: number): void {
    this.missionOptionsSub?.unsubscribe();
    this.missionOptionsLoading.set(true);
    this.missionOptionsError.set('');
    this.missionOptionsSub = this.reportsApi.listMissionOptions(this.missionSearch(), page)
      .pipe(takeUntilDestroyed(this.destroyRef), finalize(() => this.missionOptionsLoading.set(false)))
      .subscribe({
        next: (result) => {
          this.missionOptions.set(page === 1 ? result.items : [...this.missionOptions(), ...result.items]);
          this.missionOptionsPage.set(result.page);
          this.missionOptionsTotalPages.set(result.totalPages);
        },
        error: (error: unknown) => {
          this.missionOptions.set([]);
          this.missionOptionsError.set(this.describeBackendError(error, 'Không thể tải danh sách nhiệm vụ.'));
        },
      });
  }

  protected onMissionChange(event: Event): void {
    const id = (event.target as HTMLSelectElement).value;
    this.selectedMissionId.set(id);
    this.createForm.controls.missionId.setValue(id);
    this.createForm.controls.dateFrom.setValue(this.missionStartDate());
    this.createForm.controls.dateTo.setValue(this.missionEndDate());
  }

  protected closeCreateModal(): void {
    if (this.isSubmitting()) return;
    clearTimeout(this.missionSearchTimer);
    this.missionOptionsSub?.unsubscribe();
    this.isCreateModalOpen.set(false);
  }

  protected createReport(): void {
    if (this.createType() === 'mission') {
      this.createFromMission();
      return;
    }
    const rawTitle = this.createForm.controls.title.value.trim();
    if (this.createForm.invalid || !rawTitle) {
      if (!rawTitle) {
        this.createForm.controls.title.setValue('');
      }
      this.createForm.markAllAsTouched();
      this.showToast('Vui lòng nhập tiêu đề báo cáo.', 'error');
      return;
    }
    const value = this.createForm.getRawValue();
    const fromIso = parseDateInputToIso(value.dateFrom, 'start');
    const toIso = parseDateInputToIso(value.dateTo, 'end');
    if ((value.dateFrom.trim() && !fromIso) || (value.dateTo.trim() && !toIso)) {
      this.showToast('Định dạng ngày không hợp lệ. Vui lòng chọn lại ngày.', 'error');
      return;
    }
    if (fromIso && toIso && fromIso > toIso) {
      this.showToast('Ngày bắt đầu phải trước ngày kết thúc.', 'error');
      return;
    }

    const request: ReportCreateRequest = {
      title: value.title.trim(),
      // BE chỉ nhận type chữ thường 'defect' (api_spec mục 11.4), không nhận 'DefectReport'.
      type: 'defect',
      regionId: value.regionId || undefined,
      dateFrom: fromIso ?? undefined,
      dateTo: toIso ?? undefined,
      description: value.description.trim() || undefined,
    };

    this.isSubmitting.set(true);
    this.reportsApi
      .createReport(request)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.isSubmitting.set(false)),
      )
      .subscribe({
        next: () => {
          this.isCreateModalOpen.set(false);
          this.showToast('Đã tạo báo cáo thành công.', 'success');
          this.pageCache.clear();
          this.loadReports(1, { forceRefresh: true });
        },
        error: (err: unknown) => {
          this.showToast(this.describeBackendError(err, 'Có lỗi xảy ra khi tạo báo cáo. Vui lòng thử lại.'), 'error');
        },
      });
  }

  private createFromMission(): void {
    if (this.isSubmitting()) return;
    const mission = this.selectedMission();
    const value = this.createForm.getRawValue();
    const start = this.missionStartDate();
    const end = this.missionEndDate();
    if (!mission) {
      this.showToast('Vui lòng chọn nhiệm vụ.', 'error');
      return;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end) || start > end) {
      this.showToast('Nhiệm vụ chưa có thời gian hợp lệ từ máy chủ.', 'error');
      return;
    }
    const fromDateIsValid = Boolean(parseDateInputToIso(value.dateFrom, 'start'));
    const toDateIsValid = Boolean(parseDateInputToIso(value.dateTo, 'end'));
    if (!fromDateIsValid || !toDateIsValid || value.dateFrom < start || value.dateTo > end || value.dateFrom > value.dateTo) {
      this.showToast('Khoảng ngày báo cáo phải nằm trong thời gian nhiệm vụ.', 'error');
      return;
    }
    this.isSubmitting.set(true);
    this.reportsApi.createMissionReport({
      missionId: mission.id,
      dateFrom: value.dateFrom,
      dateTo: value.dateTo,
      description: value.description.trim() || undefined,
    }).pipe(
      takeUntilDestroyed(this.destroyRef),
      finalize(() => this.isSubmitting.set(false)),
    ).subscribe({
      next: () => {
        this.isCreateModalOpen.set(false);
        this.showToast('Đã tạo báo cáo nhiệm vụ.', 'success');
        this.pageCache.clear();
        this.loadReports(1, { forceRefresh: true });
      },
      error: (error: unknown) => this.showToast(this.describeBackendError(error, 'Không thể tạo báo cáo nhiệm vụ. Backend chưa hỗ trợ hoặc đã từ chối yêu cầu.'), 'error'),
    });
  }

  protected openDeleteConfirm(): void {
    if (this.selectedReportId()) this.isDeleteConfirmOpen.set(true);
  }

  // Không đóng khi bấm backdrop: chỉ nút Hủy / Esc mới đóng, tránh mất ngữ cảnh khi đang xóa.
  protected closeDeleteConfirm(): void {
    if (!this.isDeleting()) this.isDeleteConfirmOpen.set(false);
  }

  protected confirmDelete(): void {
    const id = this.selectedReportId();
    if (!id) return;

    this.isDeleting.set(true);
    this.reportsApi
      .deleteReport(id)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.isDeleting.set(false)),
      )
      .subscribe({
        next: () => {
          this.isDeleteConfirmOpen.set(false);
          this.selectedReportId.set(null);
          this.showToast('Đã xóa báo cáo.', 'success');
          this.pageCache.clear();
          this.loadReports(this.currentPage(), { forceRefresh: true });
        },
        error: (err: unknown) => {
          this.isDeleteConfirmOpen.set(false);
          this.showToast(this.describeBackendError(err, 'Không thể xóa báo cáo. Vui lòng thử lại.'), 'error');
        },
      });
  }

  /**
   * Đọc lỗi thật từ BE: ASP.NET ValidationProblemDetails (`errors` dạng object hoặc mảng), `message`, `detail`.
   * Chỉ dùng `fallback` khi BE không trả nội dung nào đọc được.
   */
  private describeBackendError(err: unknown, fallback: string): string {
    if (err instanceof Error && !(err instanceof HttpErrorResponse)) return err.message;
    if (!(err instanceof HttpErrorResponse)) return fallback;
    let statusMessage = fallback;
    if (err.status === 403) statusMessage = 'Bạn không có quyền thực hiện thao tác báo cáo này.';
    if (err.status === 404) statusMessage = 'Backend chưa có endpoint này hoặc không tìm thấy dữ liệu.';
    if (err.status === 501) statusMessage = 'Backend chưa triển khai chức năng báo cáo này.';
    if (!err.error || typeof err.error !== 'object') return statusMessage;
    const body = err.error as Record<string, unknown>;
    const parts: string[] = [];

    const errors = body['errors'];
    if (Array.isArray(errors)) {
      for (const entry of errors) {
        if (typeof entry === 'string') parts.push(entry);
      }
    } else if (errors && typeof errors === 'object') {
      for (const [field, messages] of Object.entries(errors as Record<string, unknown>)) {
        const list = Array.isArray(messages) ? messages.filter((m): m is string => typeof m === 'string') : [];
        if (list.length) parts.push(`${field}: ${list.join(', ')}`);
      }
    }

    if (typeof body['message'] === 'string' && body['message']) parts.push(body['message']);
    if (typeof body['detail'] === 'string' && body['detail']) parts.push(body['detail']);

    return parts.length ? parts.join(' | ') : statusMessage;
  }

  protected showToast(msg: string, type: 'success' | 'error' | 'info' = 'success'): void {
    if (type === 'error') {
      this.toast.error(msg);
    } else if (type === 'info') {
      this.toast.info(msg);
    } else {
      this.toast.success(msg);
    }
  }
}
