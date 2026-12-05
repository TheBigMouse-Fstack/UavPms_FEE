import { ComponentFixture, TestBed } from '@angular/core/testing';
import { HttpErrorResponse } from '@angular/common/http';
import { ActivatedRoute, convertToParamMap, provideRouter, Router } from '@angular/router';
import { of, throwError } from 'rxjs';
import { provideNzIcons } from 'ng-zorro-antd/icon';
import {
  ArrowLeftOutline,
  LoadingOutline,
  SendOutline,
  SyncOutline,
  UnorderedListOutline,
} from '@ant-design/icons-angular/icons';
import { PreMissionAssessment } from '../../../../models/pre-mission.models';
import { DraftMission } from '../../../../models/missions.models';
import { ToastService } from '../../../../core/toast/toast.service';
import { PreMissionApi } from '../../../pre-mission/data-access/pre-mission-api';
import { MissionsApi } from '../../data-access/missions-api';
import { MissionCreate } from './mission-create';

const ASSESSMENT_ID = '11111111-1111-4111-8111-111111111111';
const EDIT_MISSION_ID = '22222222-2222-4222-8222-222222222222';

/** Nháp đã lưu: chỉ có Inspector và UAV d2 (BE cho lưu nháp khi chưa đủ định mức). */
const savedDraft = (overrides: Partial<DraftMission> = {}): DraftMission => ({
  missionId: EDIT_MISSION_ID,
  missionCode: 'MS-DRAFT',
  assessmentId: ASSESSMENT_ID,
  title: 'Nhiệm vụ nháp tuyến A',
  description: 'Ghi chú nháp',
  personnel: [{ userId: 'u-insp', role: 'INSPECTOR', isRequired: true }],
  droneIds: ['d2'],
  priority: 'HIGH',
  objective: 'PERIODIC_INSPECTION',
  priorityDefects: ['Insulator'],
  emergencyReason: null,
  isImmediate: false,
  confirmationDeadline: null,
  managerInstructions: 'Mang pin dự phòng',
  ...overrides,
});

const backendError = (status: number, errorCode: string) =>
  new HttpErrorResponse({ status, error: { errorCode, message: errorCode } });

const readyAssessment = (overrides: Partial<PreMissionAssessment> = {}): PreMissionAssessment => ({
  id: ASSESSMENT_ID,
  assessmentCode: 'PMA-11111111',
  managerId: 'm1',
  regionId: 'r1',
  regionName: 'Hải Phòng',
  plannedStart: '2099-01-01T01:00:00Z',
  plannedEnd: '2099-01-01T05:00:00Z',
  status: 'READY',
  overallTechnicalHealth: 'Healthy',
  siteFeasibilityStatus: 'Passed',
  validUntil: '2099-01-01T00:00:00Z',
  version: 1,
  findings: '',
  completedMissionId: null,
  towers: [{ id: 't-row', towerId: 't1', sequence: 1, towerCode: 'HP-001' }],
  personnelCandidates: [
    {
      id: 'u-insp',
      candidateId: 'c1',
      name: 'Inspector A',
      role: 'INSPECTOR',
      rawRole: 'Inspector',
      isEligible: true,
      eligibilityStatus: 'Eligible',
      availabilityStatus: 'Available',
      findings: '',
    },
    {
      id: 'u-ana',
      candidateId: 'c2',
      name: 'Analyst B',
      role: 'ANALYST',
      rawRole: 'Analyst',
      isEligible: true,
      eligibilityStatus: 'Eligible',
      availabilityStatus: 'Available',
      findings: '',
    },
    {
      id: 'u-tech',
      candidateId: 'c3',
      name: 'Technician C',
      role: 'TECHNICIAN',
      rawRole: 'Technician',
      isEligible: true,
      eligibilityStatus: 'Eligible',
      availabilityStatus: 'Available',
      findings: '',
    },
    {
      id: 'u-bad',
      candidateId: 'c4',
      name: 'Busy D',
      role: 'TECHNICIAN',
      rawRole: 'Technician',
      isEligible: false,
      eligibilityStatus: 'Eligible',
      availabilityStatus: 'Conflict',
      findings: '',
    },
  ],
  uavCandidates: [
    {
      id: 'd1',
      candidateId: 'dc1',
      code: 'UAV-01',
      model: 'M300',
      isEligible: true,
      operationalStatus: 'Available',
      technicalHealth: 'Healthy',
      batteryLevel: 100,
    },
    {
      id: 'd2',
      candidateId: 'dc2',
      code: 'UAV-02',
      model: 'M300',
      isEligible: true,
      operationalStatus: 'Available',
      technicalHealth: 'Warning',
      batteryLevel: 80,
    },
    {
      id: 'd3',
      candidateId: 'dc3',
      code: 'UAV-03',
      model: 'M30',
      isEligible: false,
      operationalStatus: 'Available',
      technicalHealth: 'Healthy',
      batteryLevel: 90,
      reasonCode: 'NO_VALID_TECHNICAL_INSPECTION',
    },
  ],
  site: { status: 'PASS' },
  personnel: { status: 'PASS' },
  uav: { status: 'PASS' },
  technical: { status: 'PASS' },
  createdAt: '2026-10-01T00:00:00Z',
  ...overrides,
});

describe('MissionCreate', () => {
  let fixture: ComponentFixture<MissionCreate>;
  let component: MissionCreate;
  let createMission: ReturnType<typeof vi.fn>;
  let reEvaluate: ReturnType<typeof vi.fn>;
  let getResourceReadiness: ReturnType<typeof vi.fn>;
  /** Đặt lại trong `beforeEach`; test nào cần lỗi thì gán `getDraft` khác trước khi gọi `setup`. */
  let getDraft: ReturnType<typeof vi.fn>;
  let updateDraft: ReturnType<typeof vi.fn>;
  let dispatchDraft: ReturnType<typeof vi.fn>;
  let navigate: ReturnType<typeof vi.fn>;
  let assessment: PreMissionAssessment;
  let draft: DraftMission;

  const setup = (
    queryAssessmentId: string | null,
    editMissionId: string | null = null,
    readyListItems?: readonly PreMissionAssessment[],
  ) => {
    createMission = vi
      .fn()
      .mockReturnValue(
        of({ id: 'mission-1', missionCode: 'MS-1', title: 'x', status: 'PendingAcceptance' }),
      );
    reEvaluate = vi.fn(() => of(assessment));
    getResourceReadiness = vi.fn();
    updateDraft = vi.fn(() => of(draft));
    dispatchDraft = vi.fn(() => of({ id: EDIT_MISSION_ID, status: 'PendingAcceptance' }));
    const queryParams: Record<string, string> = {};
    if (queryAssessmentId) queryParams['assessmentId'] = queryAssessmentId;
    if (editMissionId) queryParams['editMissionId'] = editMissionId;
    TestBed.configureTestingModule({
      imports: [MissionCreate],
      providers: [
        {
          provide: PreMissionApi,
          useValue: {
            get: vi.fn(() => of(assessment)),
            list: vi.fn(() => {
              const items = readyListItems ?? [assessment];
              return of({ items, page: 1, pageSize: 100, totalCount: items.length, totalPages: 1 });
            }),
            getResourceReadiness,
            reEvaluate,
            createMission,
          },
        },
        {
          provide: MissionsApi,
          useValue: { getDraft, updateDraft, dispatchDraft },
        },
        provideNzIcons([
          ArrowLeftOutline,
          UnorderedListOutline,
          SyncOutline,
          SendOutline,
          LoadingOutline,
        ]),
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { queryParamMap: convertToParamMap(queryParams) } },
        },
      ],
    });
    navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    fixture = TestBed.createComponent(MissionCreate);
    component = fixture.componentInstance;
    fixture.detectChanges();
  };

  beforeEach(() => {
    assessment = readyAssessment();
    draft = savedDraft();
    getDraft = vi.fn(() => of(draft));
  });

  it('loads the assessment from the query string and preselects eligible candidates only', () => {
    setup(ASSESSMENT_ID);
    expect(component['assessment']()?.id).toBe(ASSESSMENT_ID);
    expect(component['selectedPersonnelIds']()).toEqual(['u-insp', 'u-ana', 'u-tech']);
    expect(component['selectedDroneId']()).toBe('d1');
    expect(component['eligiblePersonnel']().map((p) => p.id)).not.toContain('u-bad');
  });

  it('blocks submission when no assessment is selected', () => {
    setup(null);
    component['submit']();
    expect(createMission).not.toHaveBeenCalled();
    expect(component['error']()).toContain('READY');
  });

  it('blocks submission when the assessment is not READY', () => {
    assessment = readyAssessment({ status: 'NOT_READY' });
    setup(ASSESSMENT_ID);
    component['form'].patchValue({ title: 'Kiểm tra tuyến A' });
    component['submit']();
    expect(createMission).not.toHaveBeenCalled();
  });

  it('rejects a direct edit URL after the mission has reached PendingAcceptance', () => {
    getDraft = vi.fn(() => throwError(() => backendError(409, 'INVALID_MISSION_STATE')));
    setup(null, EDIT_MISSION_ID);

    expect(component['editingDraft']()).toBeNull();
    expect(component['error']()).toContain('đã bị khóa');
    expect(navigate).toHaveBeenCalledWith(['/missions', EDIT_MISSION_ID]);

    component['submit']();
    component['saveDraft']();
    expect(updateDraft).not.toHaveBeenCalled();
    expect(dispatchDraft).not.toHaveBeenCalled();
  });

  describe('lưu bản nháp xuống server (saveAsDraft)', () => {
    it('creates a Draft mission on the server with a partial selection and opens its detail page', () => {
      const setItem = vi.spyOn(Storage.prototype, 'setItem');
      setup(ASSESSMENT_ID);
      component['form'].patchValue({ title: 'Kiểm tra tuyến nháp' });
      // Bỏ Analyst: chưa đủ định mức vẫn lưu được nháp, BE chỉ kiểm tra đủ khi gửi xác nhận.
      const analyst = component['eligiblePersonnel']().find((person) => person.id === 'u-ana');
      component['togglePersonnel'](analyst!);

      component['saveDraft']();

      expect(createMission).toHaveBeenCalledTimes(1);
      const req = createMission.mock.calls[0][0];
      expect(req.saveAsDraft).toBe(true);
      expect(req.assessmentId).toBe(ASSESSMENT_ID);
      expect(req.title).toBe('Kiểm tra tuyến nháp');
      expect(req.personnel.map((p: { userId: string }) => p.userId)).toEqual(['u-insp', 'u-tech']);
      expect(req.droneIds).toEqual(['d1']);
      expect(req.idempotencyKey).toBeTruthy();
      expect(setItem).not.toHaveBeenCalled();
      expect(navigate).toHaveBeenCalledWith(['/missions', 'mission-1']);
      expect(
        TestBed.inject(ToastService)
          .toasts()
          .some((t) => t.type === 'success' && t.message === 'Đã lưu bản nháp nhiệm vụ.'),
      ).toBe(true);
      setItem.mockRestore();
    });

    it('requires a title of at least 5 characters before saving a draft', () => {
      setup(ASSESSMENT_ID);
      component['form'].patchValue({ title: 'abc' });
      component['saveDraft']();
      expect(createMission).not.toHaveBeenCalled();
      expect(component['error']()).toContain('ít nhất 5 ký tự');
    });

    it('shows the real backend error when the assessment already has a draft', () => {
      setup(ASSESSMENT_ID);
      createMission.mockReturnValue(throwError(() => backendError(409, 'ASSESSMENT_DRAFT_EXISTS')));
      component['form'].patchValue({ title: 'Kiểm tra tuyến nháp' });
      component['saveDraft']();
      expect(component['error']()).toContain('đã có nhiệm vụ bản nháp');
      expect(component['error']()).not.toContain('trùng khung giờ');
      expect(navigate).not.toHaveBeenCalled();
    });
  });

  describe('sửa nhiệm vụ nháp (?editMissionId=)', () => {
    beforeEach(() => {
      // BE trả completedMissionId = id nháp cho hồ sơ đang có nháp.
      assessment = readyAssessment({ completedMissionId: EDIT_MISSION_ID });
    });

    it('reloads the saved draft and its assessment, restoring people, UAV and fields', () => {
      setup(null, EDIT_MISSION_ID);

      expect(getDraft).toHaveBeenCalledWith(EDIT_MISSION_ID);
      expect(component['assessment']()?.id).toBe(ASSESSMENT_ID);
      expect(component['isAssessmentUsable']()).toBe(true);
      expect(component['form'].controls.assessmentId.disabled).toBe(true);
      expect(component['form'].controls.title.value).toBe('Nhiệm vụ nháp tuyến A');
      expect(component['form'].controls.priority.value).toBe('HIGH');
      expect(component['form'].controls.managerInstructions.value).toBe('Mang pin dự phòng');
      expect(component['selectedPersonnelIds']()).toEqual(['u-insp']);
      expect(component['selectedDroneIds']()).toEqual(['d2']);
      expect(component['selectedPriorityDefects']()).toEqual(['Insulator']);
      expect(component['error']()).toBe('');
    });

    it('warns instead of silently dropping draft members who are no longer eligible', () => {
      draft = savedDraft({
        personnel: [{ userId: 'u-bad', role: 'TECHNICIAN', isRequired: true }],
        droneIds: ['d3'],
      });
      setup(null, EDIT_MISSION_ID);
      expect(component['selectedPersonnelIds']()).toEqual([]);
      expect(component['selectedDroneIds']()).toEqual([]);
      expect(component['error']()).toContain('Có 2 nhân sự/UAV');
    });

    it('saves the draft with PUT /draft sending the full current selection', () => {
      setup(null, EDIT_MISSION_ID);
      component['form'].patchValue({ title: 'Nhiệm vụ nháp đã sửa' });
      component['selectDrone']('d1');

      component['saveDraft']();

      expect(createMission).not.toHaveBeenCalled();
      expect(updateDraft).toHaveBeenCalledTimes(1);
      const [id, body] = updateDraft.mock.calls[0];
      expect(id).toBe(EDIT_MISSION_ID);
      expect(body.title).toBe('Nhiệm vụ nháp đã sửa');
      expect(body.personnel).toEqual([{ userId: 'u-insp', role: 'INSPECTOR', isRequired: true }]);
      expect(body.droneIds).toEqual(['d1']);
      expect(body.priorityDefects).toEqual(['Insulator']);
      expect(dispatchDraft).not.toHaveBeenCalled();
    });

    it('blocks Gửi xác nhận until the exact headcount is selected', () => {
      setup(null, EDIT_MISSION_ID);
      component['submit']();
      expect(updateDraft).not.toHaveBeenCalled();
      expect(dispatchDraft).not.toHaveBeenCalled();
      expect(component['error']()).toContain('Analyst 0/1');
    });

    it('saves then dispatches the draft with POST /dispatch and opens the mission', () => {
      setup(null, EDIT_MISSION_ID);
      const analyst = component['eligiblePersonnel']().find((person) => person.id === 'u-ana');
      const technician = component['eligiblePersonnel']().find((person) => person.id === 'u-tech');
      component['togglePersonnel'](analyst!);
      component['togglePersonnel'](technician!);

      component['submit']();

      expect(createMission).not.toHaveBeenCalled();
      expect(updateDraft).toHaveBeenCalledTimes(1);
      expect(
        updateDraft.mock.calls[0][1].personnel.map((p: { userId: string }) => p.userId),
      ).toEqual(['u-insp', 'u-ana', 'u-tech']);
      expect(dispatchDraft).toHaveBeenCalledWith(EDIT_MISSION_ID, null);
      expect(navigate).toHaveBeenCalledWith(['/missions', EDIT_MISSION_ID]);
    });

    it('keeps the user on the form and shows the backend error when dispatch fails', () => {
      setup(null, EDIT_MISSION_ID);
      dispatchDraft.mockReturnValue(
        throwError(() => backendError(409, 'RESOURCE_BOOKING_CONFLICT')),
      );
      const analyst = component['eligiblePersonnel']().find((person) => person.id === 'u-ana');
      const technician = component['eligiblePersonnel']().find((person) => person.id === 'u-tech');
      component['togglePersonnel'](analyst!);
      component['togglePersonnel'](technician!);

      component['submit']();

      expect(component['error']()).toContain('trùng khung giờ');
      expect(navigate).not.toHaveBeenCalled();
      expect(component['busy']()).toBe(false);
    });
  });

  it('allows submission when the assessment has TitleCase status "Ready"', () => {
    assessment = readyAssessment({ status: 'Ready' });
    setup(ASSESSMENT_ID);
    expect(component['isAssessmentUsable']()).toBe(true);
    expect(component['error']()).toBe('');
  });

  it('blocks submission when one role does not match the exact MF01 headcount', () => {
    setup(ASSESSMENT_ID);
    component['form'].patchValue({ title: 'Kiểm tra tuyến A' });
    const inspector = component['eligiblePersonnel']().find((person) => person.id === 'u-insp');
    expect(inspector).toBeDefined();
    component['togglePersonnel'](inspector!);
    component['submit']();
    expect(createMission).not.toHaveBeenCalled();
    expect(component['error']()).toContain('Inspector 0/1');
  });

  it('requires an emergency reason for EMERGENCY priority', () => {
    setup(ASSESSMENT_ID);
    component['form'].patchValue({
      title: 'Kiểm tra khẩn',
      priority: 'EMERGENCY',
      emergencyReason: 'ngắn',
    });
    component['submit']();
    expect(createMission).not.toHaveBeenCalled();
    expect(component['error']()).toContain('Lý do khẩn cấp');
  });

  it('creates the mission through the assessment create-mission endpoint and navigates to it', () => {
    setup(ASSESSMENT_ID);
    component['form'].patchValue({
      title: 'Kiểm tra sự cố tuyến A',
      priority: 'EMERGENCY',
      objective: 'INCIDENT_FOLLOW_UP',
      emergencyReason: 'Phóng điện tại cột HP-001 do trung tâm điều độ báo.',
    });
    component['toggleDefect']('Insulator');
    component['submit']();

    expect(createMission).toHaveBeenCalledTimes(1);
    const req = createMission.mock.calls[0][0];
    expect(req.assessmentId).toBe(ASSESSMENT_ID);
    expect(req.personnel).toEqual([
      { userId: 'u-insp', role: 'INSPECTOR', isRequired: true },
      { userId: 'u-ana', role: 'ANALYST', isRequired: true },
      { userId: 'u-tech', role: 'TECHNICIAN', isRequired: true },
    ]);
    expect(req.droneIds).toEqual(['d1']);
    expect(req.confirmationDeadline).toMatch(/Z$/);
    expect(req.managerInstructions).toBeNull();
    expect(req.priority).toBe('EMERGENCY');
    expect(req.objective).toBe('INCIDENT_FOLLOW_UP');
    expect(req.priorityDefects).toEqual(['Insulator']);
    expect(req.idempotencyKey).toBeTruthy();
    expect(
      TestBed.inject(ToastService)
        .toasts()
        .some((t) => t.type === 'success' && t.message === 'Tạo nhiệm vụ thành công.'),
    ).toBe(true);
    expect(navigate).toHaveBeenCalledWith(['/missions', 'mission-1'], {
      queryParams: { created: 'true' },
    });
  });

  it('shows backend errors in Vietnamese instead of the raw code', () => {
    setup(ASSESSMENT_ID);
    createMission.mockReturnValue(
      throwError(
        () =>
          new HttpErrorResponse({
            error: {
              message: 'RESOURCE_BOOKING_CONFLICT: User x is booked in an overlapping window.',
              errorCode: 'RESOURCE_BOOKING_CONFLICT',
            },
            status: 409,
          }),
      ),
    );
    component['form'].patchValue({ title: 'Kiểm tra tuyến A' });
    component['submit']();
    expect(component['error']()).toContain('trùng khung giờ');
    expect(component['error']()).not.toContain('overlapping');
  });

  it('sends exactly one UAV: choosing another UAV replaces the selection', () => {
    setup(ASSESSMENT_ID);
    component['form'].patchValue({ title: 'Kiểm tra tuyến A' });
    component['selectDrone']('d2');
    expect(component['selectedDroneId']()).toBe('d2');
    component['submit']();
    expect(createMission.mock.calls[0][0].droneIds).toEqual(['d2']);
  });

  it('only offers eligible UAVs (a UAV without a valid inspection is hidden)', () => {
    setup(ASSESSMENT_ID);
    expect(component['eligibleDrones']().map((d) => d.id)).toEqual(['d1', 'd2']);
    expect(component['ineligibleDroneCount']()).toBe(1);
  });

  it('blocks a multi-role user from being selected in two roles', () => {
    assessment = readyAssessment({
      personnelCandidates: [
        ...readyAssessment().personnelCandidates,
        {
          id: 'u-insp',
          candidateId: 'c5',
          name: 'Inspector A',
          role: 'ANALYST',
          rawRole: 'Analyst',
          isEligible: true,
          eligibilityStatus: 'Eligible',
          availabilityStatus: 'Available',
          findings: '',
        },
      ],
    });
    setup(ASSESSMENT_ID);
    const secondRole = component['eligiblePersonnel']().find(
      (person) => person.id === 'u-insp' && person.role === 'ANALYST',
    );
    expect(secondRole).toBeDefined();
    component['togglePersonnel'](secondRole!);
    expect(
      component['selectedPersonnel']().filter((person) => person.id === 'u-insp'),
    ).toHaveLength(1);
    expect(component['error']()).toContain('chỉ được chọn cho một vai trò');
  });

  it('defaults the confirmation deadline to 24 h from now, capped at the planned start', () => {
    const start = new Date(Date.now() + 3 * 3_600_000);
    assessment = readyAssessment({ plannedStart: start.toISOString() });
    setup(ASSESSMENT_ID);
    const value = component['form'].controls.confirmationDeadline.value;
    expect(value).toBeTruthy();
    const deadline = new Date(value).getTime();
    expect(deadline).toBeLessThanOrEqual(start.getTime());
    expect(deadline).toBeGreaterThan(start.getTime() - 60_000);
  });

  it('rejects a deadline after the planned start or in the past', () => {
    setup(ASSESSMENT_ID);
    component['form'].patchValue({
      title: 'Kiểm tra tuyến A',
      confirmationDeadline: '2099-02-01T00:00',
    });
    component['submit']();
    expect(createMission).not.toHaveBeenCalled();
    expect(component['error']()).toContain('không được sau');

    component['form'].patchValue({ confirmationDeadline: '2000-01-01T00:00' });
    component['submit']();
    expect(createMission).not.toHaveBeenCalled();
    expect(component['error']()).toContain('tương lai');
  });

  it('sends manager instructions and limits them to 2000 characters', () => {
    setup(ASSESSMENT_ID);
    component['form'].patchValue({
      title: 'Kiểm tra tuyến A',
      managerInstructions: 'x'.repeat(2001),
    });
    component['submit']();
    expect(createMission).not.toHaveBeenCalled();

    component['form'].patchValue({ managerInstructions: ' Mang thêm 2 pin dự phòng ' });
    component['submit']();
    expect(createMission.mock.calls[0][0].managerInstructions).toBe('Mang thêm 2 pin dự phòng');
  });

  it('keeps the idempotency key for a retry and renews it when the form changes', () => {
    setup(ASSESSMENT_ID);
    createMission.mockReturnValue(throwError(() => new HttpErrorResponse({ status: 500 })));
    component['form'].patchValue({ title: 'Kiểm tra tuyến A' });
    component['submit']();
    component['submit']();
    component['form'].patchValue({ title: 'Kiểm tra tuyến B' });
    component['submit']();
    const keys = createMission.mock.calls.map((c) => c[0].idempotencyKey);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it('refreshes readiness with POST re-evaluate and flags an assessment that is no longer READY', () => {
    setup(ASSESSMENT_ID);
    reEvaluate.mockReturnValue(of(readyAssessment({ status: 'NOT_READY' })));
    component['refreshReadiness']();
    expect(reEvaluate).toHaveBeenCalledWith(ASSESSMENT_ID);
    expect(getResourceReadiness).not.toHaveBeenCalled();
    expect(component['assessment']()?.status).toBe('NOT_READY');
    expect(component['error']()).toContain('không còn ở trạng thái READY');
  });

  it('(a) syncs assessment dropdown from ?assessmentId= even when missing from readyAssessments and submits without error', () => {
    setup(ASSESSMENT_ID, null, []);
    const host = fixture.nativeElement as HTMLElement;
    const select = host.querySelector<HTMLSelectElement>('#assessment-select');

    expect(select).not.toBeNull();
    expect(component['selectableAssessments']().map((item) => item.id)).toEqual([ASSESSMENT_ID]);
    expect(select!.value).toBe(ASSESSMENT_ID);
    expect(component['form'].controls.assessmentId.value).toBe(ASSESSMENT_ID);

    component['form'].patchValue({ title: 'Kiểm tra tuyến vừa tạo hồ sơ' });
    component['submit']();

    expect(createMission).toHaveBeenCalledTimes(1);
    expect(createMission.mock.calls[0][0].assessmentId).toBe(ASSESSMENT_ID);
    expect(component['error']()).toBe('');
  });

  it('(b) prevents Enter key inside input from submitting the form while allowing Enter in textarea', () => {
    setup(ASSESSMENT_ID);
    const host = fixture.nativeElement as HTMLElement;
    const titleInput = host.querySelector<HTMLInputElement>('#mission-title');
    const descTextarea = host.querySelector<HTMLTextAreaElement>('#mission-description');

    expect(titleInput).not.toBeNull();
    expect(descTextarea).not.toBeNull();

    const inputEnterEvent = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    titleInput!.dispatchEvent(inputEnterEvent);
    expect(inputEnterEvent.defaultPrevented).toBe(true);
    expect(createMission).not.toHaveBeenCalled();

    const textareaEnterEvent = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    descTextarea!.dispatchEvent(textareaEnterEvent);
    expect(textareaEnterEvent.defaultPrevented).toBe(false);
    expect(createMission).not.toHaveBeenCalled();
  });

  it('(c) selects and filters personnel across 3 role dropdowns and UAVs via dropdown while enforcing BRL-06', () => {
    assessment = readyAssessment({
      findings: JSON.stringify({ maxDronesLimit: 2 }),
      personnelCandidates: [
        ...readyAssessment().personnelCandidates,
        {
          id: 'u-insp-2',
          candidateId: 'c5',
          name: 'Inspector E',
          role: 'INSPECTOR',
          rawRole: 'Inspector',
          isEligible: true,
          eligibilityStatus: 'Eligible',
          availabilityStatus: 'Available',
          findings: '',
        },
        {
          id: 'u-insp',
          candidateId: 'c6',
          name: 'Inspector A',
          role: 'ANALYST',
          rawRole: 'Analyst',
          isEligible: true,
          eligibilityStatus: 'Eligible',
          availabilityStatus: 'Available',
          findings: '',
        },
      ],
    });
    setup(ASSESSMENT_ID);
    const host = fixture.nativeElement as HTMLElement;

    const inspectorTrigger = host.querySelector<HTMLButtonElement>(
      '[data-testid="role-dropdown-INSPECTOR"]',
    );
    expect(inspectorTrigger).not.toBeNull();
    inspectorTrigger!.click();
    fixture.detectChanges();

    const searchInput = host.querySelector<HTMLInputElement>(
      '[data-testid="role-search-INSPECTOR"]',
    );
    expect(searchInput).not.toBeNull();
    searchInput!.value = 'Inspector E';
    searchInput!.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    const filteredOptions = Array.from(host.querySelectorAll('.dropdown-option-name')).map((el) =>
      el.textContent?.trim(),
    );
    expect(filteredOptions).toEqual(['Inspector E']);

    const analystTrigger = host.querySelector<HTMLButtonElement>(
      '[data-testid="role-dropdown-ANALYST"]',
    );
    analystTrigger!.click();
    fixture.detectChanges();

    const duplicateOption = Array.from(
      host.querySelectorAll<HTMLLabelElement>('.dropdown-option'),
    ).find((label) => label.textContent?.includes('Inspector A'));
    const duplicateCheckbox =
      duplicateOption?.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(duplicateCheckbox?.disabled).toBe(true);

    const removeChipBtn = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Bỏ chọn Inspector A"]',
    );
    expect(removeChipBtn).not.toBeNull();
    removeChipBtn!.click();
    fixture.detectChanges();
    expect(component['selectedInspectorCount']()).toBe(0);

    inspectorTrigger!.click();
    fixture.detectChanges();
    const inspectorCheckbox = host.querySelector<HTMLInputElement>(
      '.dropdown-option input[type="checkbox"]',
    );
    inspectorCheckbox!.click();
    fixture.detectChanges();
    expect(component['selectedInspectorCount']()).toBe(1);

    const uavTrigger = host.querySelector<HTMLButtonElement>('#uav-select');
    expect(uavTrigger).not.toBeNull();
    uavTrigger!.click();
    fixture.detectChanges();

    const uavOptionCheckboxes = Array.from(
      host.querySelectorAll<HTMLInputElement>('.dropdown-option input[type="checkbox"]'),
    );
    expect(uavOptionCheckboxes.length).toBe(2);
    uavOptionCheckboxes[1].click();
    fixture.detectChanges();
    expect(component['selectedDroneIds']()).toEqual(['d1', 'd2']);
    expect(host.textContent).toContain('Đã chọn 2/2');

    component['form'].patchValue({ title: 'Kiểm tra tuyến dropdown' });
    component['submit']();
    expect(createMission).toHaveBeenCalledTimes(1);
    expect(createMission.mock.calls[0][0].droneIds).toEqual(['d1', 'd2']);
    expect(
      createMission.mock.calls[0][0].personnel.every((p: { isRequired: boolean }) => p.isRequired),
    ).toBe(true);
  });

  it('reads top-level assessment maxDronesLimit when findings JSON omits it', () => {
    assessment = readyAssessment({ maxDronesLimit: 2 });
    setup(ASSESSMENT_ID);
    const host = fixture.nativeElement as HTMLElement;

    expect(component['maxDronesLimit']()).toBe(2);
    const uavTrigger = host.querySelector<HTMLButtonElement>('[data-testid="uav-dropdown"]');
    uavTrigger!.click();
    fixture.detectChanges();

    const checkboxes = host.querySelectorAll<HTMLInputElement>(
      '.dropdown-option input[type="checkbox"]',
    );
    checkboxes[1].click();
    fixture.detectChanges();

    expect(component['selectedDroneIds']()).toEqual(['d1', 'd2']);
    expect(host.textContent).toContain('Đã chọn 2/2');
  });

  it('(d) hides Mục tiêu kiểm tra field and redundant helper subtexts while sending default objective', () => {
    setup(ASSESSMENT_ID);
    const host = fixture.nativeElement as HTMLElement;
    const text = host.textContent ?? '';

    expect(host.querySelector('#mission-objective')).toBeNull();
    expect(text).not.toContain('Mục tiêu kiểm tra');
    expect(text).not.toContain('Chỉ chọn trong danh sách ứng viên đủ điều kiện của hồ sơ');
    expect(text).not.toContain('ứng viên không đủ điều kiện đã bị ẩn');
    expect(text).not.toContain('UAV không đủ điều kiện đã bị ẩn');
    expect(text).not.toContain('Bắt buộc xác nhận');

    component['form'].patchValue({ title: 'Kiểm tra tuyến ẩn mục tiêu' });
    component['submit']();
    expect(createMission).toHaveBeenCalledTimes(1);
    expect(createMission.mock.calls[0][0].objective).toBe('PERIODIC_INSPECTION');
  });

  it('omits static battery percentage from UAV dropdown label and unifies healthy label', () => {
    setup(ASSESSMENT_ID);
    const label100 = component['formatDroneOption']({
      id: 'd1',
      candidateId: 'dc1',
      code: 'UAV-01',
      model: 'M300',
      isEligible: true,
      operationalStatus: 'Available',
      technicalHealth: 'Healthy',
      batteryLevel: 100,
    });
    const label80 = component['formatDroneOption']({
      id: 'd2',
      candidateId: 'dc2',
      code: 'UAV-02',
      model: 'M300',
      isEligible: true,
      operationalStatus: 'Available',
      technicalHealth: 'Warning',
      batteryLevel: 80,
    });
    expect(label100).toBe('UAV-01 · M300 · Đạt chuẩn');
    expect(label100).not.toContain('Pin');
    expect(label80).not.toContain('Pin');
  });

  it('requires selecting exact maxDronesLimit UAVs before allowing submit and styling badge matched', () => {
    assessment = readyAssessment({ maxDronesLimit: 2 });
    setup(ASSESSMENT_ID);
    const host = fixture.nativeElement as HTMLElement;

    const uavBadges = Array.from(host.querySelectorAll<HTMLElement>('.role-quota-badge'));
    const uavBadge = uavBadges.find((el) => el.textContent?.includes('Đã chọn 1/2'))!;
    expect(uavBadge).toBeTruthy();
    expect(uavBadge.classList.contains('quota-mismatch')).toBe(true);
    expect(uavBadge.classList.contains('quota-matched')).toBe(false);

    component['form'].patchValue({ title: 'Nhiệm vụ thiếu UAV' });
    component['submit']();
    fixture.detectChanges();

    expect(createMission).not.toHaveBeenCalled();
    expect(component['error']()).toContain(
      'Phải chọn đúng số lượng UAV theo hồ sơ đánh giá: đã chọn 1/2 UAV.',
    );

    const uavTrigger = host.querySelector<HTMLButtonElement>('[data-testid="uav-dropdown"]')!;
    uavTrigger.click();
    fixture.detectChanges();

    const checkboxes = host.querySelectorAll<HTMLInputElement>(
      '.dropdown-option input[type="checkbox"]',
    );
    checkboxes[1].click();
    fixture.detectChanges();

    expect(uavBadge.textContent).toContain('Đã chọn 2/2');
    expect(uavBadge.classList.contains('quota-matched')).toBe(true);
    expect(uavBadge.classList.contains('quota-mismatch')).toBe(false);

    component['submit']();
    expect(createMission).toHaveBeenCalledTimes(1);
    expect(createMission.mock.calls[0][0].droneIds).toEqual(['d1', 'd2']);
  });
});
