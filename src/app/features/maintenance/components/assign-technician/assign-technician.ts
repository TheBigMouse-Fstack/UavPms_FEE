import { DatePipe } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  AbstractControl,
  FormBuilder,
  ReactiveFormsModule,
  ValidationErrors,
  Validators,
} from '@angular/forms';
import { finalize } from 'rxjs';
import { ToastService } from '../../../../core/toast/toast.service';
import { MaintenanceTicket, TechnicianSummary } from '../../../../models/maintenance.models';
import { asRecord, readArray, readOptionalString } from '../../../../shared/utils';
import { parseVietnameseDateToIso } from '../../../../shared/utils/date-utils';
import { ConfirmDialog } from '../../../../shared/components/confirm-dialog/confirm-dialog';
import { DateInput } from '../../../../shared/components/date-input/date-input';
import { MaintenanceApi, maintenanceErrorMessage } from '../../data-access/maintenance-api';
import { cleanPersonName } from '../../data-access/maintenance-labels';

/** Local calendar day as yyyy-MM-dd. */
export const localDay = (date: Date): string =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;

const dueDateValidator = (control: AbstractControl<string>): ValidationErrors | null => {
  const raw = (control.value ?? '').trim();
  if (!raw) return null;
  const iso = parseVietnameseDateToIso(raw);
  if (!iso) return { invalidDate: true };
  return iso < localDay(new Date()) ? { past: true } : null;
};

const normalizeScopeId = (value: string | null | undefined): string => {
  const normalized = (value ?? '').trim();
  if (!normalized || normalized.toLowerCase() === 'all') return '';
  return normalized;
};

/** Trích xuất danh sách mã khu vực / đơn vị quản lý gắn với kỹ thuật viên (nếu BE trả về). */
const extractTechnicianRegionIds = (technician: TechnicianSummary): readonly string[] => {
  const record = asRecord(technician);
  if (!record) return [];

  const result = new Set<string>();
  for (const key of ['regionId', 'facilityId', 'managementUnitId']) {
    const id = normalizeScopeId(readOptionalString(record, key));
    if (id) result.add(id.toLowerCase());
  }

  for (const key of ['regionIds', 'facilityIds']) {
    for (const item of readArray(record[key])) {
      if (typeof item === 'string') {
        const id = normalizeScopeId(item);
        if (id) result.add(id.toLowerCase());
      }
    }
  }

  for (const region of readArray(record['regions'])) {
    const regionRecord = asRecord(region);
    const id = normalizeScopeId(
      readOptionalString(regionRecord, 'regionId') ?? readOptionalString(regionRecord, 'id'),
    );
    if (id) result.add(id.toLowerCase());
  }

  return Array.from(result);
};

/** Thay đổi đang chờ người dùng xác nhận trong hộp thoại. */
interface PendingChange {
  readonly kind: 'technician' | 'dueDate';
  readonly technicianId: string;
  readonly dueDate: string;
  readonly title: string;
  readonly message: string;
}

/**
 * Manager/Admin (re)assign a technician or change the due date: PUT /maintenance/tickets/{id}/assign.
 * Không có nút submit: mỗi thay đổi trên dropdown / ô ngày đều hỏi xác nhận rồi gọi API ngay.
 */
@Component({
  selector: 'app-assign-technician',
  imports: [DatePipe, ReactiveFormsModule, ConfirmDialog, DateInput],
  templateUrl: './assign-technician.html',
  styleUrl: './assign-technician.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AssignTechnician {
  private readonly api = inject(MaintenanceApi);
  private readonly fb = inject(FormBuilder);
  private readonly destroyRef = inject(DestroyRef);
  private readonly toast = inject(ToastService, { optional: true });

  readonly ticket = input.required<MaintenanceTicket>();
  /** Khu vực / đơn vị quản lý của cột điện (ưu tiên input truyền trực tiếp, fallback về ticket.tower.regionId). */
  readonly regionId = input<string | null | undefined>(undefined);
  readonly facilityId = input<string | null | undefined>(undefined);
  /** Danh sách ID kỹ thuật viên đã tham gia chuyến bay khảo sát của nhiệm vụ liên quan. */
  readonly missionTechnicianIds = input<readonly string[]>([]);
  /** Bảng chênh lệch số phiếu đang mở cập nhật tức thời (-1 / +1) theo ID kỹ thuật viên chữ thường. */
  readonly ticketCountDeltas = input<ReadonlyMap<string, number>>(new Map());
  readonly assigned = output<MaintenanceTicket>();

  protected readonly technicians = signal<readonly TechnicianSummary[]>([]);
  protected readonly loadingTechnicians = signal(true);
  protected readonly loadError = signal('');
  protected readonly busy = signal(false);
  protected readonly error = signal('');
  protected readonly minDate = localDay(new Date());
  protected readonly pendingChange = signal<PendingChange | null>(null);
  /** Hạn xử lý đã được xác nhận gần nhất; dùng để hoàn lại ô ngày khi bấm Hủy. */
  private committedDueDate = '';

  protected readonly form = this.fb.nonNullable.group({
    technicianId: ['', Validators.required],
    dueDate: ['', dueDateValidator],
  });

  protected readonly isReassign = computed(() => Boolean(this.ticket().technicianId));

  /** Mã khu vực / đơn vị quản lý cần lọc kỹ thuật viên cho phiếu bảo trì hiện tại. */
  protected readonly ticketRegionId = computed(() => {
    const explicit = normalizeScopeId(this.regionId()) || normalizeScopeId(this.facilityId());
    if (explicit) return explicit;

    const currentTicket = this.ticket();
    const towerRegion = normalizeScopeId(currentTicket.tower?.regionId);
    if (towerRegion) return towerRegion;

    const ticketRecord = asRecord(currentTicket);
    const towerRecord = asRecord(currentTicket.tower);
    return (
      normalizeScopeId(readOptionalString(towerRecord, 'facilityId')) ||
      normalizeScopeId(readOptionalString(ticketRecord, 'regionId')) ||
      normalizeScopeId(readOptionalString(ticketRecord, 'facilityId'))
    );
  });

  /** Tập ID kỹ thuật viên đã tham gia chuyến bay khảo sát (đã chuẩn hóa chữ thường để so khớp GUID). */
  protected readonly missionTechnicianIdSet = computed<ReadonlySet<string>>(() => {
    const ids = new Set<string>();
    for (const id of this.missionTechnicianIds()) {
      const normalized = id.trim().toLowerCase();
      if (normalized) ids.add(normalized);
    }

    const ticketRecord = asRecord(this.ticket());
    const anomalyRecord = asRecord(this.ticket().anomaly);
    for (const raw of [
      ...readArray(ticketRecord?.['missionTechnicianIds']),
      ...readArray(anomalyRecord?.['missionTechnicianIds']),
    ]) {
      if (typeof raw === 'string' && raw.trim()) {
        ids.add(raw.trim().toLowerCase());
      }
    }
    return ids;
  });

  /** Đánh dấu đã áp dụng bộ lọc theo khu vực vì danh sách kỹ thuật viên có metadata khu vực. */
  protected readonly isRegionFilterActive = computed(() => {
    const targetRegion = this.ticketRegionId();
    if (!targetRegion) return false;
    return this.technicians().some((tech) => extractTechnicianRegionIds(tech).length > 0);
  });

  /**
   * Danh sách kỹ thuật viên khả dụng:
   * 1. Lọc đúng khu vực / đơn vị quản lý của cột điện (khi bản ghi kỹ thuật viên có thông tin khu vực).
   * 2. Đưa kỹ thuật viên đã tham gia chuyến bay khảo sát lên đầu để Manager dễ ưu tiên.
   */
  protected readonly filteredTechnicians = computed<readonly TechnicianSummary[]>(() => {
    const all = this.technicians();
    const targetRegion = this.ticketRegionId().toLowerCase();
    const currentTechnicianId = (this.ticket().technicianId ?? '').trim().toLowerCase();

    let matching = all;
    if (targetRegion && this.isRegionFilterActive()) {
      matching = all.filter((tech) => {
        const techRegions = extractTechnicianRegionIds(tech);
        const inSameRegion = techRegions.includes(targetRegion);
        const isCurrentAssignee =
          Boolean(currentTechnicianId) && tech.id.toLowerCase() === currentTechnicianId;
        return inSameRegion || isCurrentAssignee;
      });
    }

    const missionIds = this.missionTechnicianIdSet();
    if (missionIds.size === 0) return matching;

    return [...matching].sort((a, b) => {
      const aInMission = missionIds.has(a.id.toLowerCase()) ? 0 : 1;
      const bInMission = missionIds.has(b.id.toLowerCase()) ? 0 : 1;
      if (aInMission !== bInMission) return aInMission - bInMission;
      return this.effectiveTicketCount(a) - this.effectiveTicketCount(b);
    });
  });

  constructor() {
    effect(() => {
      const ticket = this.ticket();
      untracked(() => {
        this.form.reset({ technicianId: ticket.technicianId ?? '', dueDate: '' });
        this.committedDueDate = '';
        this.pendingChange.set(null);
        this.error.set('');
      });
    });
    this.loadTechnicians();
  }

  protected loadTechnicians(): void {
    this.loadingTechnicians.set(true);
    this.loadError.set('');
    this.api
      .technicians()
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.loadingTechnicians.set(false)),
      )
      .subscribe({
        next: (technicians) => this.technicians.set(technicians),
        error: (error: unknown) => {
          const message = maintenanceErrorMessage(error, 'Không thể tải danh sách kỹ thuật viên.');
          this.loadError.set(message);
          this.toast?.error(message);
        },
      });
  }

  protected technicianDisplayName(technician: TechnicianSummary): string {
    return cleanPersonName(technician.fullName) || technician.email;
  }

  protected isSurveyFlightParticipant(technicianId: string): boolean {
    return this.missionTechnicianIdSet().has(technicianId.trim().toLowerCase());
  }

  protected effectiveTicketCount(technician: TechnicianSummary): number {
    const delta = this.ticketCountDeltas().get(technician.id.trim().toLowerCase()) ?? 0;
    return Math.max(0, technician.activeTicketCount + delta);
  }

  protected technicianLabel(technician: TechnicianSummary): string {
    const name = this.technicianDisplayName(technician);
    const count = this.effectiveTicketCount(technician);
    const base = `${name} — ${count} phiếu chưa đóng`;
    if (this.isSurveyFlightParticipant(technician.id)) {
      return `${base} [Trong nhiệm vụ]`;
    }
    return base;
  }

  protected onTechnicianChange(): void {
    const technicianId = this.form.controls.technicianId.value;
    const currentId = this.ticket().technicianId ?? '';
    if (!technicianId || technicianId === currentId) return;

    const technician =
      this.filteredTechnicians().find((item) => item.id === technicianId) ??
      this.technicians().find((item) => item.id === technicianId);
    const name =
      cleanPersonName(technician?.fullName) || technician?.email || 'kỹ thuật viên đã chọn';
    const dueDate = this.form.controls.dueDate.valid ? this.form.controls.dueDate.value : '';
    this.pendingChange.set({
      kind: 'technician',
      technicianId,
      dueDate,
      title: this.isReassign() ? 'Đổi kỹ thuật viên' : 'Giao phiếu bảo trì',
      message: this.isReassign()
        ? `Đổi kỹ thuật viên phụ trách sang ${name}?`
        : `Giao phiếu bảo trì cho ${name}?`,
    });
  }

  protected onDueDateChange(): void {
    const control = this.form.controls.dueDate;
    control.markAsTouched();
    const currentId = this.ticket().technicianId ?? '';
    // Chưa có kỹ thuật viên: ngày chỉ được gửi cùng lúc với lần giao phiếu.
    if (!currentId || !control.value || control.invalid) return;

    this.pendingChange.set({
      kind: 'dueDate',
      technicianId: currentId,
      dueDate: control.value,
      title: 'Cập nhật hạn xử lý',
      message: `Cập nhật hạn xử lý thành ${this.displayDate(control.value)}?`,
    });
  }

  protected confirmChange(): void {
    const change = this.pendingChange();
    if (!change || this.busy()) return;

    this.busy.set(true);
    this.error.set('');
    this.api
      .assign(this.ticket().id, {
        technicianId: change.technicianId,
        dueDate: change.dueDate || undefined,
      })
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.busy.set(false)),
      )
      .subscribe({
        next: (ticket) => {
          this.committedDueDate = change.dueDate;
          this.pendingChange.set(null);
          this.assigned.emit(ticket);
        },
        error: (error: unknown) => {
          const message = maintenanceErrorMessage(error, 'Không thể cập nhật phiếu bảo trì.');
          this.error.set(message);
          this.toast?.error(message);
        },
      });
  }

  /** Hủy: hoàn lại dropdown và ô ngày về giá trị đang áp dụng. */
  protected cancelChange(): void {
    if (this.busy()) return;
    this.pendingChange.set(null);
    this.error.set('');
    this.form.patchValue({
      technicianId: this.ticket().technicianId ?? '',
      dueDate: this.committedDueDate,
    });
  }

  private displayDate(isoDay: string): string {
    const [year, month, day] = isoDay.split('-');
    return `${day}/${month}/${year}`;
  }
}
