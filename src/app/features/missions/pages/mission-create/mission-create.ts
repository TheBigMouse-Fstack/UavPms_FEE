import { ToastService, toastActionKey } from '../../../../core/toast/toast.service';
import { FeedbackToast } from '../../../../shared/ui/feedback-toast.directive';
import { DatePipe } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  ElementRef,
  inject,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { finalize, map, switchMap } from 'rxjs';
import {
  CreateMissionFromAssessmentRequest,
  DraftMission,
  InspectionObjective,
  MissionPersonnelAssignment,
  MissionPriority,
  PRIORITY_DEFECT_CATEGORIES,
  UpdateDraftMissionRequest,
} from '../../../../models/missions.models';
import {
  PersonnelCandidate,
  PreMissionAssessment,
  UavCandidate,
} from '../../../../models/pre-mission.models';
import {
  businessErrorMessage,
  describeHttpError,
  readBackendError,
} from '../../../../shared/errors/business-error-messages';
import { IdempotencyKeyTracker } from '../../../../shared/idempotency/idempotency-key';
import { PreMissionApi } from '../../../pre-mission/data-access/pre-mission-api';
import { isValidGuid, MissionsApi } from '../../data-access/missions-api';
import { statusColorClass, statusLabel } from '../../../../shared/status/status';

const ROLE_ORDER: Record<string, number> = { INSPECTOR: 0, ANALYST: 1, TECHNICIAN: 2 };
type PersonnelRoleKey = 'INSPECTOR' | 'ANALYST' | 'TECHNICIAN';

const PERSONNEL_ROLE_DEFS: readonly { readonly role: PersonnelRoleKey; readonly label: string }[] =
  [
    { role: 'INSPECTOR', label: 'Phi công (Inspector)' },
    { role: 'ANALYST', label: 'Chuyên viên phân tích (Analyst)' },
    { role: 'TECHNICIAN', label: 'Kỹ thuật viên (Technician)' },
  ];

/** Backend default when no deadline is sent (`Mission:ConfirmationDeadlineHours`). */
const DEFAULT_DEADLINE_HOURS = 24;
export const MANAGER_INSTRUCTIONS_MAX = 2000;

/**
 * Tạo nhiệm vụ bay (MF02). Backend chỉ cho tạo nhiệm vụ từ hồ sơ đánh giá tiền khả thi ở trạng thái READY
 * (`POST /pre-mission-assessments/{id}/create-mission`). Nhân sự và drone phải chọn trong danh sách ứng viên
 * đủ điều kiện của chính hồ sơ đó.
 *
 * - "Lưu bản nháp": tạo nhiệm vụ `Draft` trên server (`saveAsDraft: true`), chưa khóa lịch và chưa báo ai.
 * - "Gửi xác nhận": tạo thẳng `PendingAcceptance`.
 * - `?editMissionId=`: mở lại nháp (`GET /missions/{id}/draft`), lưu bằng `PUT /draft`, gửi bằng `POST /dispatch`.
 */
@Component({
  selector: 'app-mission-create',
  imports: [FeedbackToast, ReactiveFormsModule, RouterLink, DatePipe],
  templateUrl: './mission-create.html',
  styleUrl: './mission-create.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(document:click)': 'onDocumentClick($event)',
    '(document:keydown.escape)': 'closeRoleDropdowns()',
  },
})
export class MissionCreate {
  private readonly preMissionApi = inject(PreMissionApi);
  private readonly missionsApi = inject(MissionsApi);
  private readonly fb = inject(FormBuilder);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly destroyRef = inject(DestroyRef);
  private readonly toast = inject(ToastService);
  private readonly hostRef = inject<ElementRef<HTMLElement>>(ElementRef);

  protected readonly defectCategories = PRIORITY_DEFECT_CATEGORIES;
  protected readonly instructionsMax = MANAGER_INSTRUCTIONS_MAX;

  /** Id nhiệm vụ nháp đang sửa (`?editMissionId=`); `null` khi tạo mới. */
  protected readonly editingMissionId = signal<string | null>(null);
  /** Nội dung nháp đã lưu trên server, có sau khi tải xong. */
  protected readonly editingDraft = signal<DraftMission | null>(null);
  protected readonly readyAssessments = signal<readonly PreMissionAssessment[]>([]);
  protected readonly loadingList = signal(false);
  protected readonly assessment = signal<PreMissionAssessment | null>(null);
  protected readonly loadingAssessment = signal(false);
  protected readonly refreshingReadiness = signal(false);
  protected readonly busy = signal(false);
  protected readonly error = signal('');

  /** Selection keys include the role only when the same user is returned for more than one role. */
  protected readonly selectedPersonnelIds = signal<readonly string[]>([]);
  /** The UAVs selected for the mission (limited by maxDronesLimit from assessment findings). */
  protected readonly selectedDroneIds = signal<readonly string[]>([]);
  /** Backward-compatible getter for primary drone ID */
  protected readonly selectedDroneId = computed(() => this.selectedDroneIds()[0] ?? '');
  protected readonly selectedPriorityDefects = signal<readonly string[]>([]);
  protected readonly openRoleDropdown = signal<PersonnelRoleKey | null>(null);
  protected readonly openDroneDropdown = signal(false);
  protected readonly roleSearch = signal<Record<PersonnelRoleKey, string>>({
    INSPECTOR: '',
    ANALYST: '',
    TECHNICIAN: '',
  });
  protected readonly droneSearch = signal('');
  private readonly priority = signal<MissionPriority>('NORMAL');

  /** Same key while an unchanged request is retried; a new key once the request changes (`IDEMPOTENCY_KEY_REUSED`). */
  private readonly idempotency = new IdempotencyKeyTracker();

  protected readonly form = this.fb.nonNullable.group({
    assessmentId: [''],
    title: ['', [Validators.required, Validators.minLength(5)]],
    description: [''],
    priority: ['NORMAL' as MissionPriority],
    objective: ['PERIODIC_INSPECTION' as InspectionObjective],
    emergencyReason: [''],
    isImmediate: [false],
    /** `datetime-local` (giờ địa phương), gửi lên dạng ISO UTC. */
    confirmationDeadline: [''],
    managerInstructions: ['', [Validators.maxLength(MANAGER_INSTRUCTIONS_MAX)]],
  });

  protected readonly isAssessmentUsable = computed(() => {
    const a = this.assessment();
    if (!a) return false;
    const isReadyStatus = (a.status ?? '').toUpperCase() === 'READY';
    // Hồ sơ đã có nháp thì BE trả `completedMissionId` = id nháp; đang sửa chính nháp đó thì hồ sơ vẫn dùng được.
    const usedByAnotherMission =
      Boolean(a.completedMissionId) && a.completedMissionId !== this.editingMissionId();
    return isReadyStatus && !usedByAnotherMission && !isExpired(a);
  });

  /** Cấu hình định mức nhân sự và giới hạn UAV được thiết lập từ hồ sơ (FindingsJson). */
  protected readonly assessmentConfig = computed(() => {
    const assessment = this.assessment();
    const raw = this.assessment()?.findings;
    let reqInspectors = 1;
    let reqAnalysts = 1;
    let reqTechnicians = 1;
    let maxDronesLimit = 1;
    if (raw) {
      try {
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (typeof parsed?.inspectorCount === 'number')
          reqInspectors = Math.max(1, parsed.inspectorCount);
        else if (typeof parsed?.requiredInspectors === 'number')
          reqInspectors = Math.max(1, parsed.requiredInspectors);
        if (typeof parsed?.analystCount === 'number')
          reqAnalysts = Math.max(1, parsed.analystCount);
        else if (typeof parsed?.requiredAnalysts === 'number')
          reqAnalysts = Math.max(1, parsed.requiredAnalysts);
        if (typeof parsed?.technicianCount === 'number')
          reqTechnicians = Math.max(1, parsed.technicianCount);
        else if (typeof parsed?.requiredTechnicians === 'number')
          reqTechnicians = Math.max(1, parsed.requiredTechnicians);
        if (typeof parsed?.maxDronesLimit === 'number')
          maxDronesLimit = Math.max(1, parsed.maxDronesLimit);
      } catch {
        // Giữ định mức mặc định nếu findings không phải JSON hợp lệ
      }
    }
    if (typeof assessment?.inspectorCount === 'number')
      reqInspectors = Math.max(1, assessment.inspectorCount);
    if (typeof assessment?.analystCount === 'number')
      reqAnalysts = Math.max(1, assessment.analystCount);
    if (typeof assessment?.technicianCount === 'number')
      reqTechnicians = Math.max(1, assessment.technicianCount);
    if (typeof assessment?.maxDronesLimit === 'number')
      maxDronesLimit = Math.max(1, assessment.maxDronesLimit);
    return { reqInspectors, reqAnalysts, reqTechnicians, maxDronesLimit };
  });

  protected readonly maxDronesLimit = computed(() => this.assessmentConfig().maxDronesLimit);

  protected readonly eligiblePersonnel = computed<readonly PersonnelCandidate[]>(() =>
    [...(this.assessment()?.personnelCandidates ?? [])]
      .filter((p) => p.isEligible)
      .sort(
        (a, b) =>
          (ROLE_ORDER[a.role] ?? 9) - (ROLE_ORDER[b.role] ?? 9) || a.name.localeCompare(b.name),
      ),
  );

  protected readonly ineligiblePersonnelCount = computed(
    () => (this.assessment()?.personnelCandidates ?? []).filter((p) => !p.isEligible).length,
  );

  protected readonly eligibleDrones = computed<readonly UavCandidate[]>(() =>
    (this.assessment()?.uavCandidates ?? []).filter((d) => d.isEligible),
  );

  protected readonly ineligibleDroneCount = computed(
    () => (this.assessment()?.uavCandidates ?? []).filter((d) => !d.isEligible).length,
  );

  protected readonly selectedPersonnel = computed(() => {
    const keys = new Set(this.selectedPersonnelIds());
    return this.eligiblePersonnel().filter((p) => keys.has(this.personnelSelectionKey(p)));
  });

  protected readonly selectedInspectorCount = computed(
    () => this.selectedPersonnel().filter((p) => p.role === 'INSPECTOR').length,
  );
  protected readonly selectedAnalystCount = computed(
    () => this.selectedPersonnel().filter((p) => p.role === 'ANALYST').length,
  );
  protected readonly selectedTechnicianCount = computed(
    () => this.selectedPersonnel().filter((p) => p.role === 'TECHNICIAN').length,
  );

  protected readonly selectedDrones = computed<readonly UavCandidate[]>(() => {
    const ids = new Set(this.selectedDroneIds());
    return this.eligibleDrones().filter((d) => ids.has(d.id));
  });

  protected readonly filteredEligibleDrones = computed<readonly UavCandidate[]>(() => {
    const keyword = this.droneSearch().trim().toLowerCase();
    const list = this.eligibleDrones();
    if (!keyword) return list;
    return list.filter((d) => this.formatDroneOption(d).toLowerCase().includes(keyword));
  });

  protected readonly roleDropdownGroups = computed(() => {
    const cfg = this.assessmentConfig();
    const requiredByRole: Record<PersonnelRoleKey, number> = {
      INSPECTOR: cfg.reqInspectors,
      ANALYST: cfg.reqAnalysts,
      TECHNICIAN: cfg.reqTechnicians,
    };
    const searchMap = this.roleSearch();
    const eligible = this.eligiblePersonnel();
    const selected = this.selectedPersonnel();

    return PERSONNEL_ROLE_DEFS.map((def) => {
      const candidates = eligible.filter((p) => p.role === def.role);
      const searchQuery = searchMap[def.role];
      const keyword = searchQuery.trim().toLowerCase();
      const filteredCandidates = keyword
        ? candidates.filter((p) => p.name.toLowerCase().includes(keyword))
        : candidates;
      const selectedMembers = selected.filter((p) => p.role === def.role);
      return {
        role: def.role,
        label: def.label,
        requiredCount: requiredByRole[def.role],
        selectedMembers,
        selectedCount: selectedMembers.length,
        searchQuery,
        candidates,
        filteredCandidates,
      };
    });
  });

  protected readonly primaryDrone = computed(() => this.selectedDrones()[0] ?? null);

  protected readonly isEmergency = computed(() => this.priority() === 'EMERGENCY');

  /** Luôn gộp hồ sơ hiện tại vào danh sách sẵn sàng (khử trùng theo id) để dropdown luôn có option khớp. */
  protected readonly selectableAssessments = computed<readonly PreMissionAssessment[]>(() => {
    const current = this.assessment();
    const list = this.readyAssessments();
    if (!current) return list;
    return [current, ...list.filter((item) => item.id !== current.id)];
  });

  /** Latest allowed deadline: the planned start of the assessment (local `datetime-local` value). */
  protected readonly deadlineMax = computed(() => {
    const a = this.assessment();
    const start = a ? new Date(a.plannedStart) : null;
    return start && !Number.isNaN(start.getTime()) ? toDatetimeLocal(start) : '';
  });

  constructor() {
    this.form.controls.priority.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((value) => this.onPriorityChange(value));

    const editMissionId = this.route.snapshot.queryParamMap.get('editMissionId');
    if (editMissionId && isValidGuid(editMissionId)) {
      this.editingMissionId.set(editMissionId);
      this.loadDraftForEdit(editMissionId);
      return;
    }

    this.loadReadyAssessments();

    const assessmentId = this.route.snapshot.queryParamMap.get('assessmentId')?.trim();
    if (assessmentId && isValidGuid(assessmentId)) {
      this.selectAssessment(assessmentId);
    }

    this.route.queryParamMap?.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((params) => {
      const nextId = params.get('assessmentId')?.trim() ?? '';
      if (!nextId || !isValidGuid(nextId)) return;
      if (nextId === this.assessment()?.id || nextId === this.form.controls.assessmentId.value)
        return;
      this.selectAssessment(nextId);
    });
  }

  protected onAssessmentSelect(event: Event): void {
    const id = (event.target as HTMLSelectElement).value.trim();
    if (!id) {
      this.assessment.set(null);
      this.form.controls.assessmentId.setValue('', { emitEvent: false });
      this.resetSelections();
      return;
    }
    if (id !== this.assessment()?.id) {
      this.selectAssessment(id);
    }
  }

  /** Chặn nhấn Enter trên input/select tự submit form lớn; vẫn cho Enter xuống dòng trong textarea. */
  protected onFormEnter(event: Event): void {
    const target = event.target as HTMLElement | null;
    const tagName = target?.tagName.toUpperCase();
    if (tagName === 'INPUT' || tagName === 'SELECT') {
      event.preventDefault();
    }
  }

  protected onDocumentClick(event: Event): void {
    if (!this.openRoleDropdown() && !this.openDroneDropdown()) return;
    const target = event.target as Node | null;
    if (!target || !this.hostRef.nativeElement.contains(target)) {
      this.closeRoleDropdowns();
      return;
    }
    const element = target instanceof Element ? target : target.parentElement;
    if (!element?.closest('.role-dropdown-container')) {
      this.closeRoleDropdowns();
    }
  }

  protected toggleRoleDropdown(role: PersonnelRoleKey): void {
    this.openDroneDropdown.set(false);
    this.openRoleDropdown.update((current) => (current === role ? null : role));
  }

  protected toggleDroneDropdown(): void {
    this.openRoleDropdown.set(null);
    this.openDroneDropdown.update((open) => !open);
  }

  protected closeRoleDropdowns(): void {
    this.openRoleDropdown.set(null);
    this.openDroneDropdown.set(false);
  }

  protected onRoleSearchInput(role: PersonnelRoleKey, event: Event): void {
    const query = (event.target as HTMLInputElement).value;
    this.roleSearch.update((prev) => ({ ...prev, [role]: query }));
  }

  protected onDroneSearchInput(event: Event): void {
    this.droneSearch.set((event.target as HTMLInputElement).value);
  }

  protected removePersonnel(person: PersonnelCandidate): void {
    const key = this.personnelSelectionKey(person);
    this.selectedPersonnelIds.update((keys) => keys.filter((selectedKey) => selectedKey !== key));
    this.error.set('');
  }

  protected togglePersonnel(person: PersonnelCandidate): void {
    const key = this.personnelSelectionKey(person);
    if (this.selectedPersonnelIds().includes(key)) {
      this.selectedPersonnelIds.update((keys) => keys.filter((selectedKey) => selectedKey !== key));
      return;
    }

    const alreadySelectedForAnotherRole = this.selectedPersonnel().some(
      (selected) => selected.id === person.id,
    );
    if (alreadySelectedForAnotherRole) {
      this.showSubmitError('Mỗi nhân sự chỉ được chọn cho một vai trò trong cùng nhiệm vụ.');
      return;
    }
    this.error.set('');
    this.selectedPersonnelIds.update((keys) => [...keys, key]);
  }

  protected removeDrone(id: string): void {
    this.selectedDroneIds.update((ids) => ids.filter((item) => item !== id));
  }

  protected formatDroneOption(drone: UavCandidate): string {
    const parts = [drone.code, drone.model, statusLabel(drone.technicalHealth)];
    if (drone.suitability === 'SUITABLE_WITH_SPLIT') {
      parts.push(`Chia ${drone.estimatedFlightsNeeded ?? 2} chuyến`);
    }
    return parts.filter(Boolean).join(' · ');
  }

  protected selectDrone(id: string): void {
    const limit = this.maxDronesLimit();
    const current = this.selectedDroneIds();
    if (limit <= 1) {
      const alreadySelected = current.includes(id);
      this.selectedDroneIds.set(alreadySelected ? [] : [id]);
      if (!alreadySelected) this.openDroneDropdown.set(false);
      return;
    }
    if (current.includes(id)) {
      this.selectedDroneIds.set(current.filter((x) => x !== id));
    } else if (current.length < limit) {
      this.selectedDroneIds.set([...current, id]);
    }
  }

  protected toggleDrone(id: string): void {
    this.selectDrone(id);
  }

  protected toggleDefect(key: string): void {
    this.selectedPriorityDefects.update((keys) =>
      keys.includes(key) ? keys.filter((k) => k !== key) : [...keys, key],
    );
  }

  protected isPersonnelSelected(person: PersonnelCandidate): boolean {
    return this.selectedPersonnelIds().includes(this.personnelSelectionKey(person));
  }

  protected isPersonnelDisabled(person: PersonnelCandidate): boolean {
    if (this.isPersonnelSelected(person)) return false;
    return this.selectedPersonnel().some((selected) => selected.id === person.id);
  }

  protected isDroneSelected(id: string): boolean {
    return this.selectedDroneIds().includes(id);
  }

  protected isDroneDisabled(id: string): boolean {
    if (this.isDroneSelected(id)) return false;
    return this.maxDronesLimit() > 1 && this.selectedDroneIds().length >= this.maxDronesLimit();
  }

  protected isDefectSelected(key: string): boolean {
    return this.selectedPriorityDefects().includes(key);
  }

  protected readonly statusLabel = statusLabel;
  protected readonly statusColorClass = statusColorClass;

  /**
   * Đánh giá lại hồ sơ (`POST /re-evaluate`) để lấy danh sách ứng viên mới nhất. `GET /resource-readiness` nay chỉ
   * đọc kết quả cũ nên không dùng để làm mới. Phản hồi là hồ sơ đầy đủ sau khi đánh giá, thay thế hồ sơ đang hiển thị.
   */
  protected refreshReadiness(): void {
    const a = this.assessment();
    if (!a || this.refreshingReadiness()) return;
    this.refreshingReadiness.set(true);
    this.error.set('');
    this.preMissionApi
      .reEvaluate(a.id)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.refreshingReadiness.set(false)),
      )
      .subscribe({
        next: (updated) => {
          this.assessment.set(updated);
          this.pruneSelections();
          if ((updated.status ?? '').toUpperCase() !== 'READY') {
            this.error.set(
              'Sau khi đánh giá lại, hồ sơ không còn ở trạng thái READY. Vui lòng xử lý tại không gian đánh giá.',
            );
          }
        },
        error: (err: unknown) =>
          this.error.set(describeHttpError(err, 'Không thể đánh giá lại mức sẵn sàng nguồn lực.')),
      });
  }

  /**
   * Lưu bản nháp xuống server. BE cho lưu khi chưa chọn đủ người/UAV, nên ở đây chỉ kiểm tra tên, chỉ thị
   * và hạn xác nhận; đủ định mức được kiểm tra khi bấm "Gửi xác nhận".
   */
  protected saveDraft(): void {
    this.error.set('');
    const a = this.assessment();
    if (!a || !this.isAssessmentUsable()) {
      this.showSubmitError('Vui lòng chọn hồ sơ đánh giá tiền khả thi ở trạng thái Sẵn sàng.');
      return;
    }
    if (this.form.controls.title.invalid) {
      this.form.controls.title.markAsTouched();
      this.showSubmitError('Tên nhiệm vụ phải có ít nhất 5 ký tự để lưu bản nháp.');
      return;
    }
    if (this.form.controls.managerInstructions.invalid) {
      this.form.controls.managerInstructions.markAsTouched();
      this.showSubmitError('Chỉ thị của quản lý tối đa 2.000 ký tự.');
      return;
    }
    const deadline = this.resolveDeadline(this.form.controls.confirmationDeadline.value, a);
    if (deadline === false) return;
    const fields = this.buildMissionFields(deadline);

    const draftId = this.editingMissionId();
    if (draftId) {
      this.setBusy(true);
      this.missionsApi
        .updateDraft(draftId, fields)
        .pipe(
          takeUntilDestroyed(this.destroyRef),
          finalize(() => this.setBusy(false)),
        )
        .subscribe({
          next: (draft) => {
            this.editingDraft.set(draft);
            this.toast.success('Đã lưu bản nháp nhiệm vụ.');
          },
          error: (err: unknown) =>
            this.showMissionSaveError(err, 'Không thể lưu bản nháp nhiệm vụ.'),
        });
      return;
    }

    const body: Omit<CreateMissionFromAssessmentRequest, 'idempotencyKey'> = {
      assessmentId: a.id,
      ...fields,
      saveAsDraft: true,
    };
    const request: CreateMissionFromAssessmentRequest = {
      ...body,
      idempotencyKey: this.idempotency.keyFor(body),
    };
    this.setBusy(true);
    this.preMissionApi
      .createMission(request)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.setBusy(false)),
      )
      .subscribe({
        next: (mission) => {
          this.toast.success('Đã lưu bản nháp nhiệm vụ.');
          // Trang chi tiết nhiệm vụ nháp có nút "Chỉnh sửa" và "Xác nhận bản nháp".
          if (mission.id) {
            void this.router.navigate(['/missions', mission.id]);
          } else {
            void this.router.navigate(['/missions']);
          }
        },
        error: (err: unknown) => this.showMissionSaveError(err, 'Không thể lưu bản nháp nhiệm vụ.'),
      });
  }

  protected submit(): void {
    this.error.set('');
    const f = this.form.getRawValue();

    const a = this.assessment();
    const selectedAssessmentId = this.form.controls.assessmentId.value.trim();
    if (!a || (selectedAssessmentId && a.id !== selectedAssessmentId)) {
      this.showSubmitError('Vui lòng chọn một hồ sơ đánh giá tiền khả thi ở trạng thái READY.');
      return;
    }
    this.form.controls.assessmentId.setValue(a.id, { emitEvent: false });
    if (!this.isAssessmentUsable()) {
      this.showSubmitError(
        'Hồ sơ đánh giá đã hết hạn, đã tạo nhiệm vụ hoặc chưa ở trạng thái READY.',
      );
      return;
    }
    if (f.priority === 'EMERGENCY' && f.emergencyReason.trim().length < 10) {
      this.form.controls.emergencyReason.markAsTouched();
      this.showSubmitError(
        'Lý do khẩn cấp bắt buộc nhập tối thiểu 10 ký tự khi chọn mức ưu tiên Khẩn cấp.',
      );
      return;
    }
    if (f.managerInstructions.length > MANAGER_INSTRUCTIONS_MAX) {
      this.form.controls.managerInstructions.markAsTouched();
      this.showSubmitError('Chỉ thị của quản lý tối đa 2.000 ký tự.');
      return;
    }
    if (this.form.invalid) {
      this.form.markAllAsTouched();
      this.showSubmitError(
        'Tên nhiệm vụ phải có ít nhất 5 ký tự. Vui lòng điền đủ các trường bắt buộc.',
      );
      return;
    }
    const personnel = this.selectedPersonnel();
    const cfg = this.assessmentConfig();
    const exactHeadcountSelected =
      this.selectedInspectorCount() === cfg.reqInspectors &&
      this.selectedAnalystCount() === cfg.reqAnalysts &&
      this.selectedTechnicianCount() === cfg.reqTechnicians;
    if (!exactHeadcountSelected) {
      this.showSubmitError(
        `Phải chọn đúng định mức: Inspector ${this.selectedInspectorCount()}/${cfg.reqInspectors}, ` +
          `Analyst ${this.selectedAnalystCount()}/${cfg.reqAnalysts}, ` +
          `Technician ${this.selectedTechnicianCount()}/${cfg.reqTechnicians}.`,
      );
      return;
    }
    const uniqueUserIds = new Set(personnel.map((person) => person.id));
    if (uniqueUserIds.size !== personnel.length) {
      this.showSubmitError('Mỗi nhân sự chỉ được giữ một vai trò trong cùng nhiệm vụ.');
      return;
    }
    const droneIds = [...this.selectedDroneIds()];
    if (!droneIds.length) {
      this.showSubmitError('Vui lòng chọn ít nhất một UAV từ danh sách ứng viên của hồ sơ.');
      return;
    }
    if (droneIds.length !== cfg.maxDronesLimit) {
      this.showSubmitError(
        `Phải chọn đúng số lượng UAV theo hồ sơ đánh giá: đã chọn ${droneIds.length}/${cfg.maxDronesLimit} UAV.`,
      );
      return;
    }
    const deadline = this.resolveDeadline(f.confirmationDeadline, a);
    if (deadline === false) return;
    const fields = this.buildMissionFields(deadline);

    const draftId = this.editingMissionId();
    if (draftId) {
      this.saveAndDispatchDraft(draftId, fields);
      return;
    }

    const body: Omit<CreateMissionFromAssessmentRequest, 'idempotencyKey'> = {
      assessmentId: a.id,
      ...fields,
    };
    const request: CreateMissionFromAssessmentRequest = {
      ...body,
      idempotencyKey: this.idempotency.keyFor(body),
    };

    this.setBusy(true);
    this.toast.suppressTag('mission-create', 30_000);
    this.toast.suppressTag(toastActionKey('mission-create', request.assessmentId), 30_000);
    this.preMissionApi
      .createMission(request)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.setBusy(false)),
      )
      .subscribe({
        next: (mission) => {
          if (mission.id) this.toast.suppressTag(toastActionKey('mission-create', mission.id));
          this.toast.action('mission-create', mission.id);
          if (mission.id) {
            void this.router.navigate(['/missions', mission.id], {
              queryParams: { created: 'true' },
            });
          } else {
            void this.router.navigate(['/missions']);
          }
        },
        error: (err: unknown) =>
          this.showMissionSaveError(
            err,
            'Không thể tạo nhiệm vụ từ hồ sơ đánh giá. Vui lòng thử lại.',
          ),
      });
  }

  /**
   * Gửi xác nhận nháp đang sửa: lưu lựa chọn hiện tại (`PUT /draft`) rồi `POST /dispatch`. BE kiểm tra lại đủ
   * định mức và khóa lịch; nếu trượt thì nháp vẫn giữ phần vừa lưu để sửa tiếp.
   */
  private saveAndDispatchDraft(draftId: string, fields: UpdateDraftMissionRequest): void {
    this.setBusy(true);
    this.missionsApi
      .updateDraft(draftId, fields)
      .pipe(
        switchMap(() => this.missionsApi.dispatchDraft(draftId, fields.confirmationDeadline)),
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.setBusy(false)),
      )
      .subscribe({
        next: () => {
          this.toast.success('Đã gửi xác nhận nhiệm vụ tới các thành viên.');
          void this.router.navigate(['/missions', draftId]);
        },
        error: (err: unknown) =>
          this.showMissionSaveError(
            err,
            'Không thể gửi xác nhận nhiệm vụ bản nháp. Vui lòng thử lại.',
          ),
      });
  }

  /** Trường nhiệm vụ dùng chung cho tạo mới, lưu nháp và gửi xác nhận nháp. */
  private buildMissionFields(deadline: string | null): UpdateDraftMissionRequest {
    const f = this.form.getRawValue();
    // Người đầu tiên là Inspector chính (backend lấy Personnel[0] làm người phụ trách).
    const orderedPersonnel: MissionPersonnelAssignment[] = [...this.selectedPersonnel()]
      .sort((x, y) => (ROLE_ORDER[x.role] ?? 9) - (ROLE_ORDER[y.role] ?? 9))
      .map((p) => ({ userId: p.id, role: p.role, isRequired: true }));
    const priorityDefects = this.selectedPriorityDefects();
    return {
      title: f.title.trim(),
      description: f.description.trim() || null,
      personnel: orderedPersonnel,
      droneIds: [...this.selectedDroneIds()],
      priority: f.priority,
      objective: f.objective || 'PERIODIC_INSPECTION',
      priorityDefects: priorityDefects.length ? [...priorityDefects] : null,
      emergencyReason: f.priority === 'EMERGENCY' ? f.emergencyReason.trim() : null,
      isImmediate: false,
      confirmationDeadline: deadline,
      managerInstructions: f.managerInstructions.trim() || null,
    };
  }

  private setBusy(value: boolean): void {
    this.busy.set(value);
    this.syncAssessmentSelectDisabled();
  }

  private showSubmitError(message: string): void {
    this.error.set(message);
    this.toast.error(message);
  }

  /** Lỗi khi tạo/lưu/gửi nhiệm vụ. 409 không kèm mã nghiệp vụ đã biết là trùng lịch nhân sự/UAV lúc khóa lịch. */
  private showMissionSaveError(err: unknown, fallback: string): void {
    const { status, code } = readBackendError(err);
    if (status === 409 && !businessErrorMessage(code)) {
      this.showSubmitError(
        'Nhân sự hoặc UAV bị trùng khung giờ. Vui lòng chọn nguồn lực khác hoặc đánh giá lại hồ sơ.',
      );
      return;
    }
    this.showSubmitError(describeHttpError(err, fallback));
  }

  /**
   * Validates the confirmation deadline: empty → `null` (backend default), otherwise ISO UTC. It must be in the
   * future and not after the planned start (`INVALID_CONFIRMATION_DEADLINE`). Returns `false` when invalid.
   */
  private resolveDeadline(value: string, a: PreMissionAssessment): string | null | false {
    if (!value) return null;
    const deadline = new Date(value);
    if (Number.isNaN(deadline.getTime())) {
      this.error.set('Hạn xác nhận không hợp lệ.');
      return false;
    }
    if (deadline.getTime() <= Date.now()) {
      this.form.controls.confirmationDeadline.markAsTouched();
      this.error.set('Hạn xác nhận phải ở tương lai.');
      return false;
    }
    const start = new Date(a.plannedStart);
    if (!Number.isNaN(start.getTime()) && deadline.getTime() > start.getTime()) {
      this.form.controls.confirmationDeadline.markAsTouched();
      this.error.set('Hạn xác nhận không được sau thời điểm bắt đầu bay dự kiến.');
      return false;
    }
    return deadline.toISOString();
  }

  private selectAssessment(id: string): void {
    this.loadingAssessment.set(true);
    this.syncAssessmentSelectDisabled();
    this.form.controls.assessmentId.setValue(id, { emitEvent: false });
    this.error.set('');
    this.resetSelections();
    this.preMissionApi
      .get(id)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => {
          this.loadingAssessment.set(false);
          this.syncAssessmentSelectDisabled();
        }),
      )
      .subscribe({
        next: (a) => {
          this.assessment.set(a);
          this.form.controls.assessmentId.setValue(a.id, { emitEvent: false });
          this.idempotency.reset();
          if (!this.form.controls.title.value) {
            this.form.controls.title.setValue(
              `Kiểm tra ${a.regionName || 'khu vực'} [${a.assessmentCode}]`,
            );
          }
          this.form.controls.confirmationDeadline.setValue(defaultDeadline(a));
          if (!this.isAssessmentUsable()) {
            this.error.set(
              a.completedMissionId
                ? 'Hồ sơ này đã có nhiệm vụ (đã gửi hoặc đang là bản nháp). Mở nhiệm vụ đó trong danh sách nhiệm vụ để tiếp tục.'
                : 'Hồ sơ này chưa ở trạng thái READY hoặc đã hết hạn hiệu lực, không thể tạo nhiệm vụ.',
            );
          }
          this.preselectDefaults();
        },
        error: (err: unknown) => {
          this.assessment.set(null);
          this.form.controls.assessmentId.setValue('', { emitEvent: false });
          this.showSubmitError(
            describeHttpError(err, 'Không thể tải hồ sơ đánh giá tiền khả thi.'),
          );
        },
      });
  }

  private syncAssessmentSelectDisabled(): void {
    const control = this.form.controls.assessmentId;
    // Nháp luôn gắn hồ sơ đã chọn lúc tạo, nên khi sửa nháp không cho đổi hồ sơ.
    const locked = this.loadingAssessment() || this.busy() || Boolean(this.editingMissionId());
    if (locked) {
      control.disable({ emitEvent: false });
    } else {
      control.enable({ emitEvent: false });
    }
  }

  /** Mở lại nháp: đọc nội dung nháp rồi tải hồ sơ gắn với nháp để có danh sách ứng viên. */
  private loadDraftForEdit(missionId: string): void {
    this.loadingAssessment.set(true);
    this.syncAssessmentSelectDisabled();
    this.missionsApi
      .getDraft(missionId)
      .pipe(
        switchMap((draft) =>
          this.preMissionApi
            .get(draft.assessmentId)
            .pipe(map((assessment) => ({ draft, assessment }))),
        ),
        takeUntilDestroyed(this.destroyRef),
        finalize(() => {
          this.loadingAssessment.set(false);
          this.syncAssessmentSelectDisabled();
        }),
      )
      .subscribe({
        next: ({ draft, assessment }) => {
          this.editingDraft.set(draft);
          this.assessment.set(assessment);
          this.form.controls.assessmentId.setValue(assessment.id, { emitEvent: false });
          this.applyDraftToForm(draft);
        },
        error: (err: unknown) => {
          // BE trả INVALID_MISSION_STATE khi nhiệm vụ không còn là nháp (đã gửi xác nhận).
          if (readBackendError(err).code === 'INVALID_MISSION_STATE') {
            this.error.set(
              'Nhiệm vụ đã giao nên nguồn lực và lịch bay đã bị khóa. Hãy hủy nhiệm vụ và tạo mới.',
            );
            void this.router.navigate(['/missions', missionId]);
            return;
          }
          this.showSubmitError(
            describeHttpError(err, 'Không thể tải nhiệm vụ bản nháp để chỉnh sửa.'),
          );
        },
      });
  }

  /** Đổ nội dung nháp vào form. Người/UAV không còn đủ điều kiện theo hồ sơ thì bỏ ra và báo cho người dùng. */
  private applyDraftToForm(draft: DraftMission): void {
    this.form.patchValue({
      title: draft.title,
      description: draft.description ?? '',
      priority: draft.priority,
      objective: draft.objective,
      emergencyReason: draft.emergencyReason ?? '',
      confirmationDeadline: draft.confirmationDeadline
        ? toDatetimeLocal(new Date(draft.confirmationDeadline))
        : '',
      managerInstructions: draft.managerInstructions ?? '',
    });

    const restoredKeys: string[] = [];
    let droppedCount = 0;
    for (const member of draft.personnel) {
      const candidate = this.eligiblePersonnel().find(
        (person) => person.id === member.userId && person.role === member.role,
      );
      if (candidate) {
        restoredKeys.push(this.personnelSelectionKey(candidate));
      } else {
        droppedCount += 1;
      }
    }
    const eligibleDroneIds = new Set(this.eligibleDrones().map((drone) => drone.id));
    const restoredDroneIds = draft.droneIds.filter((id) => eligibleDroneIds.has(id));
    droppedCount += draft.droneIds.length - restoredDroneIds.length;

    this.selectedPersonnelIds.set(restoredKeys);
    this.selectedDroneIds.set(restoredDroneIds);
    this.selectedPriorityDefects.set([...draft.priorityDefects]);

    if (droppedCount > 0) {
      this.error.set(
        `Có ${droppedCount} nhân sự/UAV trong bản nháp không còn đủ điều kiện theo hồ sơ. Vui lòng chọn lại trước khi gửi xác nhận.`,
      );
    }
  }

  private loadReadyAssessments(): void {
    this.loadingList.set(true);
    this.preMissionApi
      .list({ status: 'READY', page: 1, pageSize: 100 })
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.loadingList.set(false)),
      )
      .subscribe({
        next: (page) =>
          this.readyAssessments.set(
            page.items.filter((a) => !a.completedMissionId && !isExpired(a)),
          ),
        error: (err: unknown) => {
          this.readyAssessments.set([]);
          this.toast.error(describeHttpError(err, 'Không thể tải danh sách hồ sơ đánh giá.'));
        },
      });
  }

  /** Chọn sẵn mỗi vai trò theo định mức (đều bắt buộc xác nhận) và UAV đầu tiên đủ điều kiện để người dùng chỉnh lại. */
  private preselectDefaults(): void {
    const byRole = new Map<string, PersonnelCandidate[]>();
    for (const p of this.eligiblePersonnel()) {
      if (p.role in ROLE_ORDER) {
        const list = byRole.get(p.role) ?? [];
        list.push(p);
        byRole.set(p.role, list);
      }
    }
    const cfg = this.assessmentConfig();
    const candidates: PersonnelCandidate[] = [
      ...(byRole.get('INSPECTOR')?.slice(0, cfg.reqInspectors) ?? []),
      ...(byRole.get('ANALYST')?.slice(0, cfg.reqAnalysts) ?? []),
      ...(byRole.get('TECHNICIAN')?.slice(0, cfg.reqTechnicians) ?? []),
    ];
    const selectedUsers = new Set<string>();
    const initialSelected: string[] = [];
    for (const candidate of candidates) {
      if (selectedUsers.has(candidate.id)) continue;
      selectedUsers.add(candidate.id);
      initialSelected.push(this.personnelSelectionKey(candidate));
    }
    this.selectedPersonnelIds.set(initialSelected);
    const firstDrone =
      this.eligibleDrones().find((d) => d.isAvailable !== false) ?? this.eligibleDrones()[0];
    this.selectedDroneIds.set(firstDrone ? [firstDrone.id] : []);
  }

  private pruneSelections(): void {
    const personnelKeys = new Set(
      this.eligiblePersonnel().map((person) => this.personnelSelectionKey(person)),
    );
    this.selectedPersonnelIds.update((keys) => keys.filter((key) => personnelKeys.has(key)));
    const droneIds = new Set(this.eligibleDrones().map((d) => d.id));
    this.selectedDroneIds.update((ids) => ids.filter((id) => droneIds.has(id)));
  }

  private resetSelections(): void {
    this.selectedPersonnelIds.set([]);
    this.selectedDroneIds.set([]);
    this.openRoleDropdown.set(null);
    this.openDroneDropdown.set(false);
    this.roleSearch.set({ INSPECTOR: '', ANALYST: '', TECHNICIAN: '' });
    this.droneSearch.set('');
  }

  private personnelSelectionKey(person: PersonnelCandidate): string {
    const sameUserCandidates = this.eligiblePersonnel().filter(
      (candidate) => candidate.id === person.id,
    );
    if (sameUserCandidates.length > 1) return `${person.id}:${person.role}`;
    return person.id;
  }

  private onPriorityChange(value: MissionPriority): void {
    this.priority.set(value);
    const control = this.form.controls.emergencyReason;
    if (value === 'EMERGENCY') {
      control.setValidators([Validators.required, Validators.minLength(10)]);
    } else {
      control.clearValidators();
      control.setValue('');
    }
    control.updateValueAndValidity();
  }
}

function isExpired(a: PreMissionAssessment): boolean {
  if (!a.validUntil) return false;
  if ((a.status ?? '').toUpperCase() === 'EXPIRED') return true;
  const time = new Date(a.validUntil).getTime();
  return !Number.isNaN(time) && time <= Date.now();
}

/** `now + 24h`, capped at the planned start; empty when the planned start is (almost) past (backend default). */
function defaultDeadline(a: PreMissionAssessment): string {
  const now = Date.now();
  const start = new Date(a.plannedStart).getTime();
  if (Number.isNaN(start) || start <= now + 60_000) return '';
  // Rounded down to the minute by the input format, so the default never lands after the planned start.
  return toDatetimeLocal(new Date(Math.min(now + DEFAULT_DEADLINE_HOURS * 3_600_000, start)));
}

/** Local `yyyy-MM-ddTHH:mm` for `<input type="datetime-local">`. */
function toDatetimeLocal(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
