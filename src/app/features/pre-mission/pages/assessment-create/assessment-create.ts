import { ToastService, toastActionKey } from '../../../../core/toast/toast.service';
import { FeedbackToast } from '../../../../shared/ui/feedback-toast.directive';
import {
  AfterViewInit,
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  OnDestroy,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { AbstractControl, FormBuilder, ReactiveFormsModule, ValidationErrors, Validators } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { Map as MapLibreMap, Marker } from 'maplibre-gl';
import { finalize, Subscription } from 'rxjs';
import { AssessmentTowerOption, PreMissionAssessment, RegionOption } from '../../../../models/pre-mission.models';
import { MissionTargetSelection } from '../../../missions/data-access/mission-target-selection';
import { isValidGuid, PreMissionApi } from '../../data-access/pre-mission-api';
import { DateInput } from '../../../../shared/components/date-input/date-input';
import { describeHttpError } from '../../../../shared/errors/business-error-messages';
import {
  buildLocalGisStyle,
  createLocalGisMap,
  DEFAULT_LOCAL_MAP_CENTER,
  DEFAULT_LOCAL_MAP_ZOOM,
  filterValidCoordinates,
  fitLocalGisBounds,
  LocalMapMode,
  resolveLocalMapMode,
  setLocalGisRouteLine,
} from '../../../../shared/gis/local-gis';
import { IdempotencyKeyTracker } from '../../../../shared/idempotency/idempotency-key';
import { formatVietnamDate } from '../../../../shared/utils/date-format.util';
import { parseVietnameseDateToIso } from '../../../../shared/utils/date-utils';

const QUOTA_FIELDS = ['inspectorCount', 'analystCount', 'technicianCount', 'maxDronesLimit'] as const;
type QuotaField = typeof QUOTA_FIELDS[number];
const positiveQuota = (value: number | null | undefined): number =>
  value != null && Number.isFinite(value) && value > 0 ? value : 1;

// Mốc giờ Việt Nam (UTC+7) quy đổi sang UTC để giữ đúng ngày dương lịch ở cả UTC+7 lẫn UTC.
const VIETNAM_START_OF_WORKDAY_UTC_SUFFIX = 'T00:00:00.000Z';
const VIETNAM_LAST_START_UTC_SUFFIX = 'T16:59:00.000Z';
const VIETNAM_END_OF_DAY_UTC_SUFFIX = 'T16:59:59.000Z';
const VIETNAM_DEFAULT_DATE_CUTOFF_UTC_SUFFIX = 'T16:55:00.000Z';
const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const START_LEAD_MS = 5 * 60 * 1000;
const START_SLOT_MS = 15 * 60 * 1000;
const MAX_ASSESSMENT_WINDOW_DAYS = 7;

/** Cộng/trừ số ngày lịch trên ngày `YYYY-MM-DD` hoặc `dd/MM/yyyy` theo UTC để không bị lệch múi giờ. */
export function addCalendarDays(dateValue: string, days: number): string {
  const iso = parseVietnameseDateToIso(dateValue);
  if (!iso) return '';
  const [yearText, monthText, dayText] = iso.split('-');
  const next = new Date(Date.UTC(Number(yearText), Number(monthText) - 1, Number(dayText) + days));
  const year = String(next.getUTCFullYear()).padStart(4, '0');
  const month = String(next.getUTCMonth() + 1).padStart(2, '0');
  const day = String(next.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** Đổi mốc thời gian bất kỳ sang ngày lịch `YYYY-MM-DD` theo múi giờ Việt Nam (UTC+7). */
export function toVietnamIsoDate(value: string | Date): string {
  const formatted = formatVietnamDate(value, '');
  return formatted ? parseVietnameseDateToIso(formatted) : '';
}

function defaultAssessmentDate(nowMs = Date.now()): string {
  const today = toVietnamIsoDate(new Date(nowMs));
  if (!today) return '';
  const cutoffMs = Date.parse(`${today}${VIETNAM_DEFAULT_DATE_CUTOFF_UTC_SUFFIX}`);
  if (nowMs >= cutoffMs) {
    return toVietnamIsoDate(new Date(nowMs + ONE_DAY_MS));
  }
  return today;
}

/**
 * Chuyển ngày bắt đầu (`YYYY-MM-DD` hoặc `dd/MM/yyyy`) thành ISO UTC gửi backend.
 * Ngày tương lai dùng 07:00 UTC+7 (`00:00Z`); ngày hôm nay sau 07:00 đẩy lên mốc 15 phút kế tiếp.
 */
export function buildPlannedStartIso(dateValue: string, nowMs = Date.now()): string {
  const isoDay = parseVietnameseDateToIso(dateValue);
  if (!isoDay) return dateValue;

  const defaultStartMs = Date.parse(`${isoDay}${VIETNAM_START_OF_WORKDAY_UTC_SUFFIX}`);
  if (defaultStartMs > nowMs) {
    return new Date(defaultStartMs).toISOString();
  }

  const leadMs = nowMs + START_LEAD_MS;
  const slotMs = Math.ceil(leadMs / START_SLOT_MS) * START_SLOT_MS;
  const lastStartMs = Date.parse(`${isoDay}${VIETNAM_LAST_START_UTC_SUFFIX}`);
  const clampedMs = Math.min(slotMs, lastStartMs);
  if (clampedMs > nowMs) {
    return new Date(clampedMs).toISOString();
  }

  const endOfDayMs = Date.parse(`${isoDay}${VIETNAM_END_OF_DAY_UTC_SUFFIX}`);
  if (nowMs + 1000 < endOfDayMs) {
    return new Date(nowMs + 1000).toISOString();
  }
  return new Date(defaultStartMs).toISOString();
}

/** Chuyển ngày kết thúc (`YYYY-MM-DD` hoặc `dd/MM/yyyy`) thành 23:59:59 UTC+7 (`16:59:59Z`). */
export function buildPlannedEndIso(dateValue: string): string {
  const isoDay = parseVietnameseDateToIso(dateValue);
  if (!isoDay) return dateValue;
  return `${isoDay}${VIETNAM_END_OF_DAY_UTC_SUFFIX}`;
}

function validDateValidator(control: AbstractControl<string>): ValidationErrors | null {
  const raw = (control.value ?? '').trim();
  if (!raw) return null;
  return parseVietnameseDateToIso(raw) ? null : { invalidDate: true };
}

function dateWindowValidator(control: AbstractControl): ValidationErrors | null {
  const start = parseVietnameseDateToIso(String(control.get('plannedStart')?.value ?? ''));
  const end = parseVietnameseDateToIso(String(control.get('plannedEnd')?.value ?? ''));
  if (!start || !end) return null;
  if (end < start) return { endBeforeStart: true };
  const maxEnd = addCalendarDays(start, MAX_ASSESSMENT_WINDOW_DAYS);
  if (maxEnd && end > maxEnd) return { endExceedsMaxRange: true };
  return null;
}

function notInPastValidator(control: AbstractControl): ValidationErrors | null {
  const start = parseVietnameseDateToIso(String(control.get('plannedStart')?.value ?? ''));
  if (!start) return null;
  return start < toVietnamIsoDate(new Date()) ? { startInPast: true } : null;
}

function startDateWithin7DaysValidator(
  getEditAssessment?: () => PreMissionAssessment | null,
): (control: AbstractControl) => ValidationErrors | null {
  return (control: AbstractControl): ValidationErrors | null => {
    const raw = (control.value ?? '').trim();
    if (!raw) return null;
    const start = parseVietnameseDateToIso(raw);
    if (!start) return null;
    const today = toVietnamIsoDate(new Date());
    const defaultMax = addCalendarDays(today, MAX_ASSESSMENT_WINDOW_DAYS);
    const edit = getEditAssessment?.();
    const editOrigStart = edit ? toVietnamIsoDate(edit.plannedStart) : '';
    const effectiveMax =
      editOrigStart && defaultMax && editOrigStart > defaultMax
        ? addCalendarDays(editOrigStart, MAX_ASSESSMENT_WINDOW_DAYS)
        : defaultMax;
    if (start < today || (effectiveMax && start > effectiveMax)) {
      return { startDateOutOfRange: true };
    }
    return null;
  };
}

/**
 * Lập hoặc chỉnh sửa hồ sơ đánh giá tiền khả thi (MF01): chọn khu vực, cột điện và ngày bay dự kiến.
 * Tạo mới gửi `POST /pre-mission-assessments`; chỉnh sửa gửi `POST /pre-mission-assessments/{id}/re-evaluate`.
 */
@Component({
  selector: 'app-assessment-create',
  imports: [FeedbackToast, ReactiveFormsModule, RouterLink, DateInput],
  templateUrl: './assessment-create.html',
  styleUrl: './assessment-create.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AssessmentCreate implements AfterViewInit, OnDestroy {
  private readonly api = inject(PreMissionApi);
  private readonly targetSelection = inject(MissionTargetSelection);
  private readonly fb = inject(FormBuilder);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly destroyRef = inject(DestroyRef);
  private readonly toast = inject(ToastService);

  private readonly mapContainer = viewChild<ElementRef<HTMLDivElement>>('createMapContainer');
  private map: MapLibreMap | null = null;
  private markers: Marker[] = [];
  private routeCoords: [number, number][] = [];
  private appliedMapMode: LocalMapMode = 'pmtiles';
  private resizeObserver: ResizeObserver | null = null;
  private mapTimers: ReturnType<typeof setTimeout>[] = [];
  private towersSub: Subscription | null = null;

  protected readonly currentMapType = signal<LocalMapMode>('pmtiles');
  protected readonly draggedIndex = signal<number | null>(null);

  protected readonly busy = signal(false);
  protected readonly loadingTowers = signal(false);
  protected readonly error = signal('');
  protected readonly editId = this.route.snapshot.queryParamMap.get('editId');
  protected readonly editAssessment = signal<PreMissionAssessment | null>(null);

  protected readonly regions = signal<readonly RegionOption[]>([]);
  protected readonly towers = signal<readonly AssessmentTowerOption[]>([]);
  protected readonly selectedTowerIds = signal<readonly string[]>([]);
  protected readonly towerSearch = signal('');
  protected readonly minDate = toVietnamIsoDate(new Date());
  protected readonly maxDate = addCalendarDays(this.minDate, MAX_ASSESSMENT_WINDOW_DAYS);

  /**
   * Khóa idempotency: giữ nguyên khi gửi lại cùng nội dung (tránh tạo trùng hồ sơ), đổi khóa mới khi vùng, khung giờ
   * hoặc danh sách cột thay đổi (backend trả `409 IDEMPOTENCY_KEY_REUSED` nếu dùng lại khóa cho nội dung khác).
   */
  private readonly idempotency = new IdempotencyKeyTracker();

  private readonly defaultDate = defaultAssessmentDate();

  protected readonly form = this.fb.nonNullable.group(
    {
      regionId: ['', [Validators.required]],
      plannedStart: [
        this.defaultDate,
        [
          Validators.required,
          validDateValidator,
          startDateWithin7DaysValidator(() => this.editAssessment()),
        ],
      ],
      plannedEnd: [this.defaultDate, [Validators.required, validDateValidator]],
      inspectorCount: [1, Validators.pattern(/^\d+$/)],
      analystCount: [1, Validators.pattern(/^\d+$/)],
      technicianCount: [1, Validators.pattern(/^\d+$/)],
      maxDronesLimit: [1, Validators.pattern(/^\d+$/)],
    },
    { validators: [dateWindowValidator, notInPastValidator] },
  );

  private readonly formValue = toSignal(this.form.valueChanges, { initialValue: this.form.getRawValue() });

  protected readonly cleanInspectors = computed(() => positiveQuota(this.formValue().inspectorCount));
  protected readonly cleanAnalysts = computed(() => positiveQuota(this.formValue().analystCount));
  protected readonly cleanTechnicians = computed(() => positiveQuota(this.formValue().technicianCount));
  protected readonly cleanMaxDrones = computed(() => positiveQuota(this.formValue().maxDronesLimit));

  protected readonly totalRequiredPersonnel = computed(() => {
    return this.cleanInspectors() + this.cleanAnalysts() + this.cleanTechnicians();
  });

  protected readonly selectedRegion = computed(() => {
    const id = this.formValue().regionId || this.editAssessment()?.regionId || '';
    return this.regions().find((r) => r.id === id) ?? null;
  });

  protected readonly plannedStartValue = computed(() => this.formValue().plannedStart ?? '');
  protected readonly plannedEndValue = computed(() => this.formValue().plannedEnd ?? '');
  protected readonly minEndDate = computed(() => {
    const start = parseVietnameseDateToIso(this.plannedStartValue());
    return start && start > this.minDate ? start : this.minDate;
  });
  protected readonly maxEndDate = computed(() => {
    const base = this.minEndDate();
    return base ? addCalendarDays(base, MAX_ASSESSMENT_WINDOW_DAYS) : '';
  });

  protected readonly filteredTowers = computed(() => {
    const q = this.towerSearch().trim().toLowerCase();
    const list = this.towers();
    if (!q) return list;
    return list.filter((t) => t.towerCode.toLowerCase().includes(q) || (t.address ?? '').toLowerCase().includes(q));
  });

  protected readonly selectedTowers = computed(() => {
    const byId = new Map(this.towers().map((t) => [t.id, t]));
    return this.selectedTowerIds()
      .map((id) => byId.get(id))
      .filter((t): t is AssessmentTowerOption => !!t);
  });

  constructor() {
    // Khi thay đổi ngày bắt đầu, tự động co ngày kết thúc vào trong khoảng [ngày bắt đầu, +7 ngày].
    this.form.controls.plannedStart.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((rawStart) => {
        const start = parseVietnameseDateToIso(rawStart);
        const end = parseVietnameseDateToIso(this.form.controls.plannedEnd.value);
        if (!start || !end) return;
        const maxEnd = addCalendarDays(start, MAX_ASSESSMENT_WINDOW_DAYS);
        if (end < start) {
          this.form.controls.plannedEnd.setValue(start);
        } else if (maxEnd && end > maxEnd) {
          this.form.controls.plannedEnd.setValue(maxEnd);
        }
      });

    this.api
      .getRegions()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (list) => this.regions.set(list),
        error: () => this.error.set('Không thể tải danh sách khu vực.'),
      });

    if (this.editId) {
      if (isValidGuid(this.editId)) this.prefillFromAssessment(this.editId);
      else this.error.set('Mã hồ sơ đánh giá không hợp lệ.');
      return;
    }
    const sourceId = this.route.snapshot.queryParamMap.get('assessmentId');
    if (sourceId && isValidGuid(sourceId)) {
      this.prefillFromAssessment(sourceId);
    } else {
      // Cột đã chọn trên bản đồ GIS: tự chọn khu vực của cột đầu tiên.
      const gisRegionId = this.targetSelection.selected().find((t) => t.regionId)?.regionId;
      if (gisRegionId) {
        this.form.controls.regionId.setValue(gisRegionId);
        this.loadTowers(gisRegionId);
      }
    }
  }

  ngAfterViewInit(): void {
    this.initMap();
  }

  ngOnDestroy(): void {
    this.towersSub?.unsubscribe();
    this.cleanupMap();
  }

  protected onRegionSelect(event: Event): void {
    const regionId = (event.target as HTMLSelectElement).value;
    this.form.controls.regionId.setValue(regionId);
    this.form.controls.regionId.markAsTouched();
    this.towerSearch.set('');
    this.selectedTowerIds.set([]);
    this.loadTowers(regionId);
  }

  protected onTowerSearch(event: Event): void {
    this.towerSearch.set((event.target as HTMLInputElement).value);
  }

  protected isTowerSelected(id: string): boolean {
    return this.selectedTowerIds().includes(id);
  }

  protected getTowerSequence(id: string): number | null {
    const idx = this.selectedTowerIds().indexOf(id);
    return idx >= 0 ? idx + 1 : null;
  }

  protected toggleTower(id: string): void {
    this.selectedTowerIds.update((ids) => (ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]));
    this.renderMap(false);
  }

  protected selectAllFiltered(): void {
    const current = new Set(this.selectedTowerIds());
    const added = this.filteredTowers()
      .map((t) => t.id)
      .filter((id) => !current.has(id));
    this.selectedTowerIds.set([...this.selectedTowerIds(), ...added]);
    this.renderMap(true);
  }

  protected clearSelection(): void {
    this.selectedTowerIds.set([]);
    this.renderMap(false);
  }

  protected moveTower(index: number, direction: 'up' | 'down'): void {
    const current = [...this.selectedTowerIds()];
    const targetIndex = direction === 'up' ? index - 1 : index + 1;
    if (targetIndex < 0 || targetIndex >= current.length) return;
    const temp = current[index];
    current[index] = current[targetIndex];
    current[targetIndex] = temp;
    this.selectedTowerIds.set(current);
    this.renderMap(false);
  }

  protected removeSelectedTower(id: string): void {
    this.selectedTowerIds.update((ids) => ids.filter((x) => x !== id));
    this.renderMap(false);
  }

  protected reverseSequence(): void {
    const current = [...this.selectedTowerIds()];
    current.reverse();
    this.selectedTowerIds.set(current);
    this.renderMap(false);
  }

  protected onDragStart(index: number, event: DragEvent): void {
    this.draggedIndex.set(index);
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', String(index));
    }
  }

  protected onDragOver(event: DragEvent): void {
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'move';
    }
  }

  protected onDrop(targetIndex: number, event: DragEvent): void {
    event.preventDefault();
    const sourceIndex = this.draggedIndex();
    this.draggedIndex.set(null);
    if (sourceIndex === null || sourceIndex === targetIndex) return;
    const current = [...this.selectedTowerIds()];
    const [removed] = current.splice(sourceIndex, 1);
    current.splice(targetIndex, 0, removed);
    this.selectedTowerIds.set(current);
    this.renderMap(false);
  }

  protected normalizeQuota(name: QuotaField): void {
    const control = this.form.controls[name];
    if (control.disabled) return;
    const value = positiveQuota(control.value);
    if (control.value !== value) control.setValue(value);
  }

  protected incrementQuota(name: QuotaField): void {
    const control = this.form.controls[name];
    control.setValue(positiveQuota(control.value) + 1);
    control.markAsDirty();
  }

  protected decrementQuota(name: QuotaField): void {
    const control = this.form.controls[name];
    control.setValue(Math.max(1, positiveQuota(control.value) - 1));
    control.markAsDirty();
  }

  /** Chặn nhấn Enter trên input/select tự submit form lớn; vẫn cho Enter xuống dòng trong textarea. */
  protected onFormEnter(event: Event): void {
    const target = event.target as HTMLElement | null;
    const tagName = target?.tagName.toUpperCase();
    if (tagName === 'INPUT' || tagName === 'SELECT') {
      event.preventDefault();
    }
  }

  protected submit(): void {
    if (this.busy() || (this.editId && !this.editAssessment())) return;
    this.error.set('');
    for (const field of QUOTA_FIELDS) this.normalizeQuota(field);
    if (this.form.invalid) {
      this.form.markAllAsTouched();
      this.showSubmitError('Vui lòng kiểm tra lại khu vực, ngày bay dự kiến và định mức nhân sự, UAV.');
      return;
    }
    const towerIds = [...this.selectedTowerIds()];
    if (!towerIds.length) {
      this.showSubmitError('Vui lòng chọn ít nhất một cột điện trong phạm vi đánh giá.');
      return;
    }
    const raw = this.form.getRawValue();
    const scope = {
      regionId: raw.regionId,
      plannedStart: buildPlannedStartIso(raw.plannedStart),
      plannedEnd: buildPlannedEndIso(raw.plannedEnd),
      towerIds,
      inspectorCount: raw.inspectorCount,
      analystCount: raw.analystCount,
      technicianCount: raw.technicianCount,
      maxDronesLimit: raw.maxDronesLimit,
    };
    this.busy.set(true);
    const toastAction = this.editId ? 'assessment-reeval' : 'assessment-create';
    this.toast.suppressTag(toastActionKey(toastAction, this.editId), 30_000);
    const request = this.editId
      ? this.api.reEvaluate(this.editId, scope)
      : this.api.create({ ...scope, idempotencyKey: this.idempotency.keyFor(scope) });
    request
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.busy.set(false)),
      )
      .subscribe({
        next: (created) => {
          this.toast.suppressTag(toastActionKey(toastAction, created.id));
          this.toast.action(toastAction, created.id);
          this.targetSelection.clear();
          void this.router.navigate(['/pre-mission', created.id], { state: { assessment: created } });
        },
        error: (err: unknown) =>
          this.showSubmitError(
            describeHttpError(err, 'Không thể lưu đánh giá tiền nhiệm vụ.'),
          ),
      });
  }

  private showSubmitError(message: string): void {
    this.error.set(message);
    this.toast.error(message);
  }

  protected setMapType(mode: LocalMapMode): void {
    this.currentMapType.set(mode);
    this.applyMapMode(mode);
  }

  protected refreshMap(): void {
    if (!this.map) {
      this.initMap();
      return;
    }
    this.scheduleMapTask(() => {
      this.map?.resize();
      this.fitMapToBounds();
    }, 50);
  }

  private fitMapToBounds(): void {
    if (!this.map) return;
    const validTowers = this.getValidTowers();
    if (!validTowers.length) {
      fitLocalGisBounds(this.map, [], 36, 16);
      return;
    }

    const selectedIds = this.selectedTowerIds();
    const byId = new Map(validTowers.map((t) => [t.id, t]));
    const targetTowers = selectedIds.length
      ? selectedIds.map((id) => byId.get(id)).filter((t): t is AssessmentTowerOption => !!t)
      : validTowers;
    const coords: [number, number][] = targetTowers.map((t) => [t.longitude, t.latitude]);
    fitLocalGisBounds(this.map, coords, 36, 16);
  }

  private loadTowers(regionId: string, preselect: readonly string[] = []): void {
    this.towersSub?.unsubscribe();
    this.towersSub = null;
    this.towers.set([]);
    if (!regionId) {
      this.loadingTowers.set(false);
      this.renderMap(true);
      return;
    }
    this.loadingTowers.set(true);
    this.towersSub = this.api
      .getRegionTowers(regionId)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.loadingTowers.set(false)),
      )
      .subscribe({
        next: (list) => {
          this.towers.set(list);
          const available = new Set(list.map((t) => t.id));
          // Cột đã chọn trên bản đồ GIS (nếu có) được chọn sẵn.
          const fromGis = this.editId ? [] : this.targetSelection.selected().map((t) => t.towerId);
          const wanted = [...preselect, ...fromGis].filter((id, i, all) => available.has(id) && all.indexOf(id) === i);
          if (wanted.length) this.selectedTowerIds.set(wanted);
          this.scheduleMapTask(() => {
            this.map?.resize();
            this.renderMap(true);
          }, 100);
        },
        error: () => this.error.set('Không thể tải danh sách cột điện của khu vực.'),
      });
  }

  /** Nạp lại dữ liệu từ hồ sơ cũ khi chỉnh sửa hoặc sao chép phạm vi. */
  private prefillFromAssessment(id: string): void {
    this.api
      .get(id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (a) => {
          if (this.editId) {
            const status = a.status.toUpperCase();
            if (a.completedMissionId || ['CANCELLED', 'COMPLETED', 'EXPIRED', 'EVALUATING'].includes(status)) {
              this.error.set('Hồ sơ ở trạng thái hiện tại không thể chỉnh sửa.');
              return;
            }
            this.editAssessment.set(a);
            this.form.patchValue({
              plannedStart: toVietnamIsoDate(a.plannedStart),
              plannedEnd: toVietnamIsoDate(a.plannedEnd),
              maxDronesLimit: positiveQuota(a.maxDronesLimit),
            });
          }
          this.form.controls.regionId.setValue(a.regionId);
          if (typeof a.inspectorCount === 'number' && a.inspectorCount >= 1) {
            this.form.controls.inspectorCount.setValue(a.inspectorCount);
          }
          if (typeof a.analystCount === 'number' && a.analystCount >= 1) {
            this.form.controls.analystCount.setValue(a.analystCount);
          }
          if (typeof a.technicianCount === 'number' && a.technicianCount >= 1) {
            this.form.controls.technicianCount.setValue(a.technicianCount);
          }
          const orderedTowerIds = [...a.towers]
            .sort((left, right) => left.sequence - right.sequence)
            .map((t) => t.towerId);
          this.loadTowers(a.regionId, orderedTowerIds);
        },
        error: (err: unknown) => this.error.set(describeHttpError(err, 'Không thể tải hồ sơ đánh giá.')),
      });
  }

  private initMap(): void {
    const container =
      this.mapContainer()?.nativeElement ??
      (document.getElementById('createScopeMapContainer') as HTMLDivElement | null);
    if (!container) return;

    this.cleanupMap();

    const validTowers = this.getValidTowers();
    const initialMode = resolveLocalMapMode(
      validTowers.map((t) => ({ latitude: t.latitude, longitude: t.longitude })),
      this.currentMapType(),
    );
    this.currentMapType.set(initialMode);
    this.appliedMapMode = initialMode;

    const map = createLocalGisMap(container, {
      mode: initialMode,
      center: DEFAULT_LOCAL_MAP_CENTER,
      zoom: DEFAULT_LOCAL_MAP_ZOOM,
      onFallbackToSchematic: () => this.handleSchematicFallback(),
    });
    if (!map) return;

    this.map = map;
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.map?.resize());
      this.resizeObserver.observe(container);
    }

    this.scheduleMapTask(() => {
      this.map?.resize();
      this.renderMap(true);
    }, 100);
    this.scheduleMapTask(() => this.map?.resize(), 300);
  }

  private renderMap(fit = false): void {
    const validTowers = this.getValidTowers();
    const resolvedMode = resolveLocalMapMode(
      validTowers.map((t) => ({ latitude: t.latitude, longitude: t.longitude })),
      this.currentMapType(),
    );
    if (resolvedMode !== this.currentMapType()) {
      this.currentMapType.set(resolvedMode);
    }

    const selectedIds = this.selectedTowerIds();
    const towerCoords = new Map<string, [number, number]>(
      validTowers.map((t) => [t.id, [t.longitude, t.latitude]]),
    );
    const orderedCoords: [number, number][] = [];
    for (const id of selectedIds) {
      const coords = towerCoords.get(id);
      if (coords) orderedCoords.push(coords);
    }
    this.routeCoords = orderedCoords;

    if (!this.map) return;

    this.applyMapMode(resolvedMode);
    this.clearMarkers();
    setLocalGisRouteLine(this.map, orderedCoords, { color: '#0052cc', width: 3.5 });

    const selectedSet = new Set(selectedIds);
    for (const tower of validTowers) {
      const coords = towerCoords.get(tower.id);
      if (!coords) continue;
      const seq = selectedSet.has(tower.id) ? selectedIds.indexOf(tower.id) + 1 : null;
      const isStart = seq === 1;
      const isEnd = seq !== null && selectedIds.length > 1 && seq === selectedIds.length;
      const element = this.createTowerMarkerElement(tower, seq, isStart, isEnd);
      const marker = new Marker({ element }).setLngLat(coords).addTo(this.map);
      this.markers.push(marker);
    }

    if (fit) {
      this.fitMapToBounds();
    }
  }

  /** Lọc bỏ an toàn bản ghi tọa độ hỏng (NaN, null, ngoài biên WGS84) để không làm mất các cột hợp lệ. */
  private getValidTowers(): AssessmentTowerOption[] {
    return filterValidCoordinates(this.towers(), (t) => ({
      latitude: t.latitude,
      longitude: t.longitude,
    }));
  }

  private applyMapMode(mode: LocalMapMode): void {
    if (!this.map || this.appliedMapMode === mode) return;
    this.appliedMapMode = mode;
    this.map.setStyle(buildLocalGisStyle(mode));
    // setStyle xóa các layer GeoJSON cũ nên cần gắn lại tuyến bay sau khi style mới nạp xong.
    setLocalGisRouteLine(this.map, this.routeCoords, { color: '#0052cc', width: 3.5 });
  }

  private handleSchematicFallback(): void {
    this.appliedMapMode = 'schematic';
    this.currentMapType.set('schematic');
    if (this.map && this.routeCoords.length > 1) {
      setLocalGisRouteLine(this.map, this.routeCoords, { color: '#0052cc', width: 3.5 });
    }
  }

  private createTowerMarkerElement(
    tower: AssessmentTowerOption,
    seq: number | null,
    isStart = false,
    isEnd = false,
  ): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    const meta = tower.poleType ? ` · ${tower.poleType}` : '';
    const label = seq !== null ? `Thứ tự #${seq}: ${tower.towerCode}${meta}` : `${tower.towerCode}${meta}`;
    btn.title = label;
    btn.setAttribute('aria-label', label);
    btn.addEventListener('click', () => this.toggleTower(tower.id));

    if (seq !== null) {
      btn.className = 'tower-pin-wrapper';
      const pin = document.createElement('span');
      pin.className = 'evn-tower-pin';
      if (isStart) pin.classList.add('is-start');
      else if (isEnd) pin.classList.add('is-end');
      const numberSpan = document.createElement('span');
      numberSpan.className = 'pin-number';
      numberSpan.textContent = String(seq);
      pin.appendChild(numberSpan);
      btn.appendChild(pin);
      return btn;
    }

    btn.className = 'evn-tower-dot';
    return btn;
  }

  private clearMarkers(): void {
    for (const marker of this.markers) marker.remove();
    this.markers = [];
  }

  private scheduleMapTask(task: () => void, delayMs: number): void {
    const timer = setTimeout(() => {
      this.mapTimers = this.mapTimers.filter((id) => id !== timer);
      task();
    }, delayMs);
    this.mapTimers.push(timer);
  }

  private cleanupMap(): void {
    for (const timer of this.mapTimers) clearTimeout(timer);
    this.mapTimers = [];
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.clearMarkers();
    if (!this.map) return;
    try {
      this.map.remove();
    } catch {
      // Bỏ qua nếu instance bản đồ đã bị hủy trước đó
    }
    this.map = null;
  }
}
