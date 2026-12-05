import { FeedbackToast } from '../../../../shared/ui/feedback-toast.directive';
import { ConfirmDialog } from '../../../../shared/components/confirm-dialog/confirm-dialog';
import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { concatMap, finalize, Observable, of } from 'rxjs';
import { Auth } from '../../../../core/auth/auth';
import { BetaflightSerialService } from '../../../../core/services/betaflight-serial.service';
import {
  ActiveFlightControllerDto,
  UavInspectionRecord,
  UAV_OPERATIONAL_STATUSES,
  UavRecord,
  UavOperationalStatus,
  UpdateUavRequest,
} from '../../../../models/drone-management.models';
import { RegionLookup } from '../../../../models/assets.models';
import { describeHttpError, readBackendError } from '../../../../shared/errors/business-error-messages';
import { statusLabel } from '../../../../shared/status/status';
import {
  canPerformDroneBist,
  canEditDroneFleet,
  canManageDroneFleet,
  canViewDroneTechnicalHistory,
  formatVietnamDateTime,
  MultiRolePrincipal,
} from '../../../../shared/utils';
import { DroneManagementApi, UavInspectionWithMetrics } from '../../data-access/drone-management-api';
import {
  BIST_CHECK_FIELDS, BIST_NUMERIC_FIELDS, droneTechnicalState, watchBistFailures, flightControllerForm,
  flightControllerPayload, inspectionForm, inspectionPayload, isSameActiveController,
} from '../../data-access/drone-technical-check';

const SOURCE_LABELS: Readonly<Record<string, string>> = {
  manual: 'Nhập thủ công',
  fc: 'Đọc từ Flight Controller',
  bist: 'Kiểm định BIST',
};

const METRIC_LABELS = new Map<string, string>([
  ...[...BIST_NUMERIC_FIELDS, ...BIST_CHECK_FIELDS].map(({ code, label }) => [code, label] as const),
  ['BATTERY_HEALTH', 'Tình trạng pin'],
  ['GPS_RTK_FIX', 'Định vị GNSS'],
  ['RF_LINK_TELEMETRY', 'Liên kết vô tuyến'],
  ['FLIGHT_CONTROLLER', 'Flight Controller'],
  ['FRAME_BODY', 'Khung thân'],
  ['PROP_INTEGRITY', 'Cánh quạt'],
  ['MOTORS', 'Động cơ'],
  ['CAMERA_PAYLOAD', 'Camera / Gimbal'],
]);

function timestampOf(iso?: string | null): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

function sortHistoryDesc(records: readonly UavInspectionRecord[]): readonly UavInspectionRecord[] {
  return [...records].sort((a, b) => timestampOf(b.completedAt) - timestampOf(a.completedAt));
}

@Component({
  selector: 'app-drone-detail',
  imports: [FeedbackToast, ReactiveFormsModule, RouterLink, ConfirmDialog],
  templateUrl: './drone-detail.html',
  styleUrl: './drone-detail.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DroneDetail {
  private readonly api = inject(DroneManagementApi);
  private readonly fcSerial = inject(BetaflightSerialService);
  private readonly auth = inject(Auth);
  private readonly route = inject(ActivatedRoute);
  private readonly fb = inject(FormBuilder);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly droneId = this.route.snapshot.paramMap.get('id') ?? '';
  protected readonly drone = signal<UavRecord | null>(null);
  protected readonly history = signal<readonly UavInspectionRecord[]>([]);
  protected readonly latestInspection = signal<UavInspectionWithMetrics | null>(null);
  protected readonly latestInspectionLoaded = signal(false);
  protected readonly loading = signal(true);
  protected readonly historyLoading = signal(false);
  protected readonly submittingBist = signal(false);
  protected readonly fcBusy = signal(false);
  protected readonly editModalOpen = signal(false);
  protected readonly actionBusy = signal(false);
  protected readonly regions = signal<readonly RegionLookup[]>([]);
  protected readonly regionsLoading = signal(false);

  protected readonly pageError = signal('');
  protected readonly historyError = signal('');
  protected readonly latestInspectionError = signal('');
  protected readonly bistError = signal('');
  protected readonly bistSuccess = signal('');
  protected readonly fcError = signal('');
  protected readonly fcSuccess = signal('');
  protected readonly actionError = signal('');
  protected readonly actionSuccess = signal('');
  protected readonly regionsError = signal('');
  private readonly reportedMissingMetrics = signal<readonly string[] | null>(null);
  protected readonly missingMetricLabels = computed(() => {
    const codes = this.reportedMissingMetrics() ?? this.latestInspection()?.missingMetricCodes ?? [];
    return [...new Set(codes.map((code) => METRIC_LABELS.get(code) ?? 'Chỉ số kỹ thuật chưa xác định'))];
  });
  protected readonly bistCheckFields = BIST_CHECK_FIELDS;

  protected readonly serialState = this.fcSerial.connectionState;
  protected readonly serialSupported = typeof this.fcSerial.isWebSerialSupported === 'function'
    ? this.fcSerial.isWebSerialSupported()
    : true;

  // Hỗ trợ multi-role union theo C-02: chỉ Technician và SystemAdmin được thao tác BIST/FC.
  protected readonly canEditBist = computed(() =>
    canPerformDroneBist(this.auth.user() as MultiRolePrincipal | null),
  );
  protected readonly canViewHistory = computed(() =>
    canViewDroneTechnicalHistory(this.auth.user() as MultiRolePrincipal | null),
  );
  protected readonly canEditDrone = computed(() =>
    canEditDroneFleet(this.auth.user() as MultiRolePrincipal | null),
  );
  protected readonly canDeleteDrone = computed(() =>
    canManageDroneFleet(this.auth.user() as MultiRolePrincipal | null),
  );
  protected readonly isDroneActive = computed(() => this.drone()?.isActive !== false);
  protected readonly statusConfirmOpen = signal(false);
  protected readonly statusDialogError = signal('');
  protected readonly operationalStatuses = UAV_OPERATIONAL_STATUSES;
  protected readonly technicalState = computed(() => {
    const current = this.drone();
    const inspection = this.canViewHistory() ? this.latestInspection() : current?.lastTechnicalInspection;
    return droneTechnicalState(current?.activeFlightController, inspection);
  });
  protected readonly fcForm = flightControllerForm(this.fb);
  protected readonly bistForm = inspectionForm(this.fb);
  protected readonly bistFailures = watchBistFailures(this.bistForm, this.destroyRef);

  protected readonly editForm = this.fb.nonNullable.group({
    name: ['', Validators.required],
    model: ['', Validators.required],
    category: [''],
    serialNumber: [''],
    assignedRegionId: [''],
    flightEnduranceMinutes: [35, [Validators.required, Validators.min(5)]],
    operationalRangeKm: [15, [Validators.required, Validators.min(1)]],
    cameraPayloadInfo: [''],
    operationalStatus: ['Available' as UavOperationalStatus],
  });

  constructor() {
    if (!this.droneId) {
      this.loading.set(false);
      this.pageError.set('Không tìm thấy mã định danh UAV hợp lệ.');
      return;
    }
    this.loadDroneDetail();
  }

  protected loadDroneDetail(): void {
    this.loading.set(true);
    this.pageError.set('');
    this.api
      .getDrone(this.droneId)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.loading.set(false)),
      )
      .subscribe({
        next: (record) => {
          this.drone.set(record);
          if (record.activeFlightController) {
            this.fcForm.patchValue({
              flightControllerUid: record.activeFlightController.flightControllerUid,
              boardIdentifier: record.activeFlightController.boardIdentifier ?? '',
              firmwareName: record.activeFlightController.firmwareName ?? '',
              firmwareVersion: record.activeFlightController.firmwareVersion ?? '',
            });
          }
          this.loadLatestInspection();
        },
        error: (err: unknown) => {
          this.pageError.set(describeHttpError(err, 'Không thể tải thông tin chi tiết UAV.'));
        },
      });
  }

  protected openEditModal(): void {
    const current = this.drone();
    if (!current || !this.canEditDrone()) return;

    this.actionError.set('');
    this.editForm.reset({
      name: current.name,
      model: current.model,
      category: current.category,
      serialNumber: current.serialNumber,
      assignedRegionId: current.assignedRegionId ?? '',
      flightEnduranceMinutes: current.flightEnduranceMinutes,
      operationalRangeKm: current.operationalRangeKm,
      cameraPayloadInfo: current.cameraPayloadInfo ?? '',
      operationalStatus: current.operationalStatus,
    });
    this.editModalOpen.set(true);
    this.loadRegions();
  }

  protected closeEditModal(): void {
    if (this.actionBusy()) return;
    this.editModalOpen.set(false);
  }

  private loadRegions(): void {
    this.regionsLoading.set(true);
    this.regionsError.set('');
    this.api
      .getRegions()
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.regionsLoading.set(false)),
      )
      .subscribe({
        next: (regions) => this.regions.set(regions),
        error: () => {
          this.regions.set([]);
          this.regionsError.set('Không thể tải danh sách khu vực. Vui lòng thử lại trước khi lưu.');
        },
      });
  }

  protected saveDroneChanges(): void {
    if (!this.canEditDrone()) return;
    if (this.editForm.invalid || this.regionsLoading() || Boolean(this.regionsError())) {
      this.editForm.markAllAsTouched();
      return;
    }

    const raw = this.editForm.getRawValue();
    const payload: UpdateUavRequest = {
      name: raw.name.trim(),
      model: raw.model.trim(),
      category: raw.category.trim(),
      serialNumber: raw.serialNumber.trim(),
      assignedRegionId: raw.assignedRegionId || null,
      flightEnduranceMinutes: Number(raw.flightEnduranceMinutes),
      operationalRangeKm: Number(raw.operationalRangeKm),
      cameraPayloadInfo: raw.cameraPayloadInfo.trim(),
      operationalStatus: raw.operationalStatus,
    };

    this.actionBusy.set(true);
    this.actionError.set('');
    this.api
      .updateDrone(this.droneId, payload)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.actionBusy.set(false)),
      )
      .subscribe({
        next: () => {
          this.editModalOpen.set(false);
          this.actionSuccess.set('Đã cập nhật thông tin UAV.');
          this.loadDroneDetail();
        },
        error: (err: unknown) => {
          this.actionError.set(describeHttpError(err, 'Không thể cập nhật UAV.'));
        },
      });
  }

  protected askToggleDroneStatus(): void {
    if (!this.drone() || !this.canDeleteDrone()) return;
    this.statusDialogError.set('');
    this.statusConfirmOpen.set(true);
  }

  protected confirmToggleDroneStatus(): void {
    const current = this.drone();
    if (!current || !this.canDeleteDrone()) return;
    const nextActive = current.isActive === false;

    this.actionBusy.set(true);
    this.actionError.set('');
    this.statusDialogError.set('');
    this.api
      .setDroneStatus(this.droneId, nextActive)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.actionBusy.set(false)),
      )
      .subscribe({
        next: () => {
          this.statusConfirmOpen.set(false);
          this.actionSuccess.set(nextActive ? 'Đã kích hoạt lại UAV.' : 'Đã ngừng hoạt động UAV.');
          this.loadDroneDetail();
        },
        error: (err: unknown) => {
          const msg = describeHttpError(
            err,
            nextActive ? 'Không thể kích hoạt lại UAV.' : 'Không thể ngừng hoạt động UAV.',
          );
          this.statusDialogError.set(msg);
          this.actionError.set(msg);
        },
      });
  }

  private loadLatestInspection(): void {
    this.latestInspection.set(null);
    this.latestInspectionLoaded.set(false);
    this.latestInspectionError.set('');
    if (!this.canViewHistory()) {
      this.history.set([]);
      this.historyError.set('Vai trò hiện tại không có quyền xem lịch sử kiểm định kỹ thuật.');
      return;
    }

    this.api
      .getLatestUavInspection(this.droneId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (latest) => {
          this.latestInspection.set(latest);
          this.latestInspectionLoaded.set(true);
          if (latest && !this.bistForm.dirty) this.patchInspectionForm(latest);
          this.loadInspectionHistory(latest);
        },
        error: (err: unknown) => {
          this.loadInspectionHistory();
          const { status } = readBackendError(err);
          // UAV mới chưa có biên bản kiểm định nào -> BE trả 404 là trạng thái bình thường, không hiện toast lỗi gây hoang mang.
          if (status === 404) {
            this.latestInspectionLoaded.set(true);
            return;
          }
          this.latestInspectionError.set(describeHttpError(err, 'Không thể tải biên bản kiểm định gần nhất.'));
        },
      });
  }

  private patchInspectionForm(latest: UavInspectionWithMetrics): void {
    const metrics = new Map(latest.metrics?.map((metric) => [metric.metricCode, metric]));
    const sourceType = latest.sourceType.toLowerCase();
    const conclusion = latest.conclusion.toLowerCase();
    const values: Partial<ReturnType<typeof this.bistForm.getRawValue>> = {
      sourceType: sourceType === 'manual' || sourceType === 'fc' || sourceType === 'bist' ? sourceType : '',
      notes: latest.notes ?? '',
    };
    if (conclusion === 'passed') values.conclusion = 'Passed';
    else if (conclusion === 'failed') values.conclusion = 'Failed';
    else values.conclusion = '';
    for (const { field, code } of BIST_NUMERIC_FIELDS) values[field] = metrics.get(code)?.numericValue ?? null;
    for (const { field, code } of BIST_CHECK_FIELDS) values[field] = metrics.get(code)?.boolValue ?? null;
    this.bistForm.patchValue(values);
  }

  protected loadInspectionHistory(latest: UavInspectionRecord | null = null): void {
    if (!this.canViewHistory()) return;

    this.historyLoading.set(true);
    this.historyError.set('');
    this.api
      .getTechnicalInspections(this.droneId, 1, 20)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.historyLoading.set(false)),
      )
      .subscribe({
        next: (list) => {
          const records = latest ? [latest, ...list.filter((item) => item.id !== latest.id)] : list;
          this.history.set(sortHistoryDesc(records));
        },
        error: (err: unknown) => {
          const { status } = readBackendError(err);
          if (status === 403) {
            this.historyError.set('Không thể đọc lịch sử kiểm định kỹ thuật vì API từ chối quyền truy cập dữ liệu lịch sử.');
            return;
          }
          this.historyError.set(describeHttpError(err, 'Không thể tải lịch sử kiểm định kỹ thuật.'));
        },
      });
  }

  protected async readFlightControllerSerial(): Promise<void> {
    if (!this.canEditBist() || this.fcBusy() || this.submittingBist()) return;
    this.fcError.set('');
    this.fcSuccess.set('');
    this.fcBusy.set(true);
    try {
      const metadata = await this.fcSerial.connectRealSerial();
      if (!metadata) {
        this.fcError.set('Không đọc được thông tin Flight Controller qua cổng Serial.');
        return;
      }
      this.fcForm.patchValue({
        flightControllerUid: metadata.uid,
        boardIdentifier: metadata.boardIdentifier ?? '',
        firmwareName: metadata.firmwareName ?? '',
        firmwareVersion: metadata.firmwareVersion ?? '',
      });
      this.fcForm.markAsDirty();
      this.bistForm.controls.sourceType.setValue('fc');
      this.fcSuccess.set(`Đã đọc Flight Controller: ${metadata.uid}`);
    } catch (err: unknown) {
      const msg = err instanceof Error && err.message ? err.message : '';
      this.fcError.set(msg || 'Không thể kết nối cổng Serial của Flight Controller.');
    } finally {
      // Serial chỉ cung cấp nhận dạng FC. Các số đo chưa có vẫn cần bổ sung.
      this.reportedMissingMetrics.set(inspectionPayload(this.bistForm)?.missingMetricCodes ?? null);
      this.fcBusy.set(false);
    }
  }

  protected readonly unpairConfirmOpen = signal(false);

  protected askUnpair(): void {
    this.unpairConfirmOpen.set(true);
  }

  protected cancelUnpair(): void {
    this.unpairConfirmOpen.set(false);
  }

  protected confirmUnpair(): void {
    this.unpairConfirmOpen.set(false);
    this.unpairFlightController();
  }

  protected unpairFlightController(): void {
    if (!this.canEditBist() || this.fcBusy() || this.submittingBist()) return;
    this.fcError.set('');
    this.fcSuccess.set('');
    this.fcBusy.set(true);
    this.api
      .unpairFlightController(this.droneId)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.fcBusy.set(false)),
      )
      .subscribe({
        next: () => {
          this.drone.update((current) => (current ? { ...current, activeFlightController: null } : current));
          this.fcForm.reset();
          this.fcSuccess.set('Đã hủy ghép nối Flight Controller.');
        },
        error: (err: unknown) => {
          this.fcError.set(describeHttpError(err, 'Không thể hủy ghép nối Flight Controller.'));
        },
      });
  }

  protected saveTechnicalCheck(): void {
    const current = this.drone();
    if (!current || !this.canEditBist() || this.fcBusy() || this.submittingBist()) return;
    this.fcError.set('');
    this.fcSuccess.set('');
    this.bistError.set('');
    this.bistSuccess.set('');
    const controller = flightControllerPayload(this.fcForm);
    const shouldPair = this.fcForm.dirty && !isSameActiveController(current.activeFlightController, controller);
    const shouldInspect = this.bistForm.dirty;
    if (!shouldPair && !shouldInspect) return;
    if (shouldPair && !controller.flightControllerUid) {
      this.fcForm.markAllAsTouched();
      this.fcError.set('Vui lòng nhập mã định danh (UID) của Flight Controller.');
      return;
    }
    const inspection = shouldInspect ? inspectionPayload(this.bistForm) : null;
    if (shouldInspect && !inspection) {
      this.bistForm.markAllAsTouched();
      this.bistError.set('Vui lòng kiểm tra lại thông số kiểm định BIST trước khi lưu.');
      return;
    }

    this.submittingBist.set(true);
    let savingInspection = false;
    const pairing: Observable<ActiveFlightControllerDto | null> = shouldPair
      ? this.api.pairFlightController(this.droneId, controller)
      : of(null);
    pairing.pipe(
      concatMap((binding): Observable<UavInspectionWithMetrics | null> => {
        if (binding) {
          this.drone.update((current) => current && { ...current, activeFlightController: binding });
          this.fcForm.markAsPristine();
          this.fcSuccess.set('Đã ghép nối Flight Controller.');
        }
        if (!inspection) return of(null);
        savingInspection = true;
        return this.api.submitUavInspection(this.droneId, inspection);
      }),
      takeUntilDestroyed(this.destroyRef),
      finalize(() => this.submittingBist.set(false)),
    ).subscribe({
      next: (saved) => {
        if (!saved) return;
        this.bistForm.markAsPristine();
        const missingMetricCodes = [...(inspection?.missingMetricCodes ?? []), ...(saved.missingMetricCodes ?? [])];
        this.latestInspection.set({ ...saved, missingMetricCodes });
        this.history.update((items) => sortHistoryDesc([saved, ...items.filter((item) => item.id !== saved.id)]));
        this.reportedMissingMetrics.set(missingMetricCodes);
        this.bistSuccess.set('Đã lưu biên bản kiểm định.');
      },
      error: (err: unknown) => {
        if (!savingInspection) {
          this.fcError.set(describeHttpError(err, 'Không thể ghép nối Flight Controller.'));
          return;
        }
        this.reportedMissingMetrics.set(inspection?.missingMetricCodes ?? null);
        this.bistError.set(describeHttpError(err, 'Không thể lưu biên bản kiểm định kỹ thuật.'));
      },
    });
  }

  protected formatDateTime(iso?: string | null): string {
    return formatVietnamDateTime(iso, 'Chưa ghi nhận');
  }

  protected operationalStatusText(status?: string | null): string {
    return status ? statusLabel(status) : 'Chưa cập nhật';
  }

  protected sourceLabel(source?: string | null): string {
    const key = (source ?? '').trim().toLowerCase();
    return SOURCE_LABELS[key] ?? 'Kiểm định kỹ thuật';
  }

  protected readinessLabelFor(record: UavInspectionRecord): string {
    return record.status.toLowerCase() === 'passed' ? 'Đạt' : 'Cần bảo trì';
  }

}
