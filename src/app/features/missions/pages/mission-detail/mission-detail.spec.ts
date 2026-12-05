import { HttpErrorResponse, HttpResponse } from '@angular/common/http';
import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap, provideRouter } from '@angular/router';
import { Observable, Subject, map, of, throwError } from 'rxjs';
import { Auth } from '../../../../core/auth/auth';
import { ToastService } from '../../../../core/toast/toast.service';
import { AuthUser, UserRole } from '../../../../models/auth.models';
import {
  Mission,
  MissionAssignment,
  MissionBackendDetection,
  MissionBackendMaintenanceTask,
  MissionSavedMedia,
} from '../../../../models/missions.models';
import {
  AiAnalysisStatusChangedEvent,
  NotificationsRealtime,
} from '../../../notifications/data-access/notifications-realtime';
import { UsersApi } from '../../../users/data-access/users-api';
import { MissionsApi } from '../../data-access/missions-api';
import {
  DroneTelemetry,
  MissionTelemetryService,
  parseTelemetryPayload,
} from '../../data-access/mission-telemetry.service';
import {
  MissionDetail,
  canAcceptMissionAssignment,
  canCreateMaintenanceForDetection,
  cleanMissionDisplayName,
  computeDefectCropStyle,
  formatMissionApprover,
  formatMissionFlightCrew,
  formatMissionMetaValue,
  isMissionResourceLocked,
  missionAcceptanceProgress,
  parseMissionHeader,
  resolveAiPipelineStepState,
} from './mission-detail';

const assignment = (
  id: string,
  userId: string,
  responseStatus: MissionAssignment['responseStatus'],
): MissionAssignment => ({
  id,
  userId,
  userName: userId,
  assignmentRole: 'INSPECTOR',
  status: 'Active',
  responseStatus,
  isRequired: true,
});

const mission = (team: readonly MissionAssignment[]): Mission => ({
  id: 'mission-1',
  missionCode: 'MS-001',
  title: 'Kiểm tra tuyến',
  routeData: '',
  assignedToUserId: 'u-1',
  assignedToUsername: 'Inspector A',
  droneCode: 'UAV-01',
  status: 'PendingAcceptance',
  description: '',
  managerId: 'manager-1',
  managerUsername: 'Manager',
  createdAt: '2026-11-29T00:00:00Z',
  updatedAt: null,
  targets: [],
  team,
});

describe('MissionDetail BRL-06/BRL-07 rules', () => {
  it('counts acceptance across every active assigned member and enforces assignment RBAC', () => {
    const pending = assignment('a-2', 'u-2', 'PENDING');
    const currentMission = mission([
      assignment('a-1', 'u-1', 'ACCEPTED'),
      pending,
      { ...assignment('a-3', 'u-3', 'REPLACED'), status: 'Revoked' },
    ]);

    expect(missionAcceptanceProgress(currentMission)).toEqual({ accepted: 1, total: 2 });
    expect(canAcceptMissionAssignment('u-2', pending)).toBe(true);
    expect(canAcceptMissionAssignment('other-user', pending)).toBe(false);
    expect(canAcceptMissionAssignment('manager-1', pending)).toBe(false);
    expect(canAcceptMissionAssignment('admin-1', pending)).toBe(false);
  });

  it('locks every resource and schedule mutation state from PendingAcceptance onward', () => {
    const lockedStatuses = [
      'PendingAcceptance',
      'Confirmed',
      'Ready',
      'InProgress',
      'Suspended',
      'Completed',
      'Cancelled',
    ];

    expect(lockedStatuses.every((status) => isMissionResourceLocked(status))).toBe(true);
    expect(isMissionResourceLocked('Draft')).toBe(false);
  });
});

describe('MissionDetail UI polish helpers', () => {
  it('extracts bracketed assessment code from mission title and falls back cleanly', () => {
    expect(
      parseMissionHeader({
        missionCode: 'MS-001',
        title: '[PMA-2026-001] Kiểm tra tuyến 110kV',
        description: 'Mô tả dự phòng',
        sourceAssessmentCode: null,
      }),
    ).toEqual({
      displayTitle: 'Kiểm tra tuyến 110kV',
      assessmentCode: 'PMA-2026-001',
    });

    expect(
      parseMissionHeader({
        missionCode: 'MS-002',
        title: 'Kiểm tra khẩn cấp',
        description: '',
        sourceAssessmentCode: 'PMA-2026-009',
      }),
    ).toEqual({
      displayTitle: 'Kiểm tra khẩn cấp',
      assessmentCode: 'PMA-2026-009',
    });

    expect(
      parseMissionHeader({
        missionCode: 'MS-003',
        title: '',
        description: '',
        sourceAssessmentCode: null,
      }),
    ).toEqual({
      displayTitle: 'MS-003',
      assessmentCode: null,
    });
  });

  it('strips English and Vietnamese role suffixes from note sender display names', () => {
    expect(cleanMissionDisplayName('Nguyen Nhat An (Manager)')).toBe('Nguyen Nhat An');
    expect(cleanMissionDisplayName('Nguyen Nhat An (Quản lý vận hành)')).toBe('Nguyen Nhat An');
    expect(cleanMissionDisplayName('Tran Van B (SystemAdmin)')).toBe('Tran Van B');
    expect(cleanMissionDisplayName('Le Thi C (Quản trị hệ thống)')).toBe('Le Thi C');
  });

  it('resolves AI pipeline step states for idle, active processing, failed, and completed runs', () => {
    expect(
      [1, 2, 3, 4].map((s) => resolveAiPipelineStepState(s as 1 | 2 | 3 | 4, 0, false, false)),
    ).toEqual(['pending', 'pending', 'pending', 'pending']);

    expect(
      [1, 2, 3, 4].map((s) => resolveAiPipelineStepState(s as 1 | 2 | 3 | 4, 2, true, false)),
    ).toEqual(['done', 'active', 'pending', 'pending']);

    expect(
      [1, 2, 3, 4].map((s) => resolveAiPipelineStepState(s as 1 | 2 | 3 | 4, 1, false, false, 1)),
    ).toEqual(['error', 'pending', 'pending', 'pending']);

    expect(
      [1, 2, 3, 4].map((s) => resolveAiPipelineStepState(s as 1 | 2 | 3 | 4, 3, false, false, 3)),
    ).toEqual(['done', 'done', 'error', 'pending']);

    expect(
      [1, 2, 3, 4].map((s) => resolveAiPipelineStepState(s as 1 | 2 | 3 | 4, 4, false, true)),
    ).toEqual(['done', 'done', 'done', 'done']);
  });

  it('formats empty mission metadata with an em-dash instead of N/A', () => {
    expect(formatMissionMetaValue('')).toBe('—');
    expect(formatMissionMetaValue('   ')).toBe('—');
    expect(formatMissionMetaValue(null)).toBe('—');
    expect(formatMissionMetaValue(undefined)).toBe('—');
    expect(formatMissionMetaValue(' Tuyến 110kV ')).toBe('Tuyến 110kV');
  });

  it('prefers Inspector full names from team and createdByFullName over email fallbacks', () => {
    expect(
      formatMissionFlightCrew({
        assignedToFullName: 'Fallback FullName',
        assignedToUsername: 'pilot@evn.vn',
        team: [
          {
            ...assignment('a1', 'u1', 'ACCEPTED'),
            userFullName: 'Nguyễn Nhật An',
            userName: 'an@evn.vn',
          },
          {
            ...assignment('a2', 'u2', 'PENDING'),
            userFullName: 'Trần Văn B',
            userName: 'b@evn.vn',
          },
          {
            ...assignment('a3', 'u3', 'ACCEPTED'),
            assignmentRole: 'ANALYST',
            userFullName: 'Analyst C',
          },
          { ...assignment('a4', 'u4', 'REPLACED'), status: 'Revoked', userFullName: 'Revoked D' },
        ],
      }),
    ).toBe('Nguyễn Nhật An, Trần Văn B');

    expect(
      formatMissionFlightCrew({
        assignedToFullName: 'Lê Minh Tuấn',
        assignedToUsername: 'tuan@evn.vn',
        team: [],
      }),
    ).toBe('Lê Minh Tuấn');

    expect(
      formatMissionApprover({
        createdByFullName: 'Nguyễn Nhật An (Manager)',
        managerUsername: 'manager@evn.vn',
      }),
    ).toBe('Nguyễn Nhật An');
  });
});

describe('MissionDetail template N/A and map mode cleanup', () => {
  let fixture: ComponentFixture<MissionDetail>;

  afterEach(() => {
    fixture?.destroy();
  });

  it('hides Tuyến đường dây and never renders N/A or Sơ đồ lưới when routeData is empty', () => {
    const managerUser: AuthUser = {
      id: 'manager-1',
      email: 'mgr@evn.vn',
      fullName: 'Quản lý A',
      role: 'Manager',
      mustChangePassword: false,
    };
    const emptyRouteMission: Mission = {
      ...mission([]),
      routeData: '',
      droneCode: '',
      assignedToUsername: '',
      managerUsername: '',
    };

    TestBed.configureTestingModule({
      imports: [MissionDetail],
      providers: [
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: {
              paramMap: convertToParamMap({ id: 'mission-1' }),
              queryParamMap: convertToParamMap({}),
            },
          },
        },
        {
          provide: Auth,
          useValue: { user: signal(managerUser) },
        },
        {
          provide: UsersApi,
          useValue: { getAll: () => of([]), getAssignable: () => of([]) },
        },
        {
          provide: NotificationsRealtime,
          useValue: {
            status$: new Subject(),
            aiAnalysisStatus$: new Subject(),
            missionEvents$: new Subject(),
            maintenanceEvents$: new Subject(),
            notifications$: new Subject(),
            connect: vi.fn(),
            joinMission: vi.fn(),
            leaveMission: vi.fn(),
          },
        },
        {
          provide: MissionsApi,
          useValue: {
            get: () => of(emptyRouteMission),
            getMissionMediaReviewStatuses: () =>
              of({ statuses: new Map(), hasIncompleteRows: false }),
            getAssignmentsOverview: () =>
              of({
                missionId: 'mission-1',
                totalRequiredCount: 0,
                confirmedCount: 0,
                allConfirmed: false,
                assignments: [],
              }),
            getMissionDetections: () => of([]),
            getMissionMaintenanceTasks: () => of([]),
            getMissionActivities: () => of([]),
          },
        },
      ],
    });

    fixture = TestBed.createComponent(MissionDetail);
    fixture.detectChanges();

    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).not.toContain('Tuyến đường dây');
    expect(text).not.toContain('N/A');
    expect(text).not.toContain('Sơ đồ lưới');
    expect(text).not.toContain('Đội bay phụ trách');
  });

  it('renders Inspector and approver full names instead of email addresses in mission metadata', () => {
    const managerUser: AuthUser = {
      id: 'manager-1',
      email: 'mgr@evn.vn',
      fullName: 'Quản lý A',
      role: 'Manager',
      mustChangePassword: false,
    };
    const namedMission: Mission = {
      ...mission([
        {
          ...assignment('a1', 'u1', 'ACCEPTED'),
          userName: 'pilot@evn.vn',
          userFullName: 'Trần Bình An',
        },
      ]),
      assignedToUsername: 'pilot@evn.vn',
      createdByFullName: 'Nguyễn Nhật An (Manager)',
      managerUsername: 'manager@evn.vn',
    };

    TestBed.configureTestingModule({
      imports: [MissionDetail],
      providers: [
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: {
              paramMap: convertToParamMap({ id: 'mission-1' }),
              queryParamMap: convertToParamMap({ tab: 'overview' }),
            },
          },
        },
        {
          provide: Auth,
          useValue: { user: signal(managerUser) },
        },
        {
          provide: UsersApi,
          useValue: { getAll: () => of([]), getAssignable: () => of([]) },
        },
        {
          provide: NotificationsRealtime,
          useValue: {
            status$: new Subject(),
            aiAnalysisStatus$: new Subject(),
            missionEvents$: new Subject(),
            maintenanceEvents$: new Subject(),
            notifications$: new Subject(),
            connect: vi.fn(),
            joinMission: vi.fn(),
            leaveMission: vi.fn(),
          },
        },
        {
          provide: MissionsApi,
          useValue: {
            get: () => of(namedMission),
            getMissionMediaReviewStatuses: () =>
              of({ statuses: new Map(), hasIncompleteRows: false }),
            getAssignmentsOverview: () =>
              of({
                missionId: 'mission-1',
                totalRequiredCount: 1,
                confirmedCount: 1,
                allConfirmed: true,
                assignments: namedMission.team ?? [],
              }),
            getMissionDetections: () => of([]),
            getMissionMaintenanceTasks: () => of([]),
            getMissionActivities: () => of([]),
          },
        },
      ],
    });

    fixture = TestBed.createComponent(MissionDetail);
    fixture.detectChanges();

    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('Trần Bình An');
    expect(text).toContain('Nguyễn Nhật An');
    expect(text).not.toContain('pilot@evn.vn');
    expect(text).not.toContain('manager@evn.vn');
    expect(text).not.toContain('(Manager)');
  });
});

describe('MissionDetail AI upload pipeline guard', () => {
  let fixture: ComponentFixture<MissionDetail>;

  afterEach(() => {
    TestBed.inject(ToastService).clear();
    fixture?.destroy();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const setupUploadTest = (
    uploadMediaImpl: () => unknown,
    results: readonly MissionBackendDetection[] = [],
    mediaStatuses: () => Observable<ReadonlyMap<string, string>> = () => of(new Map()),
    readDetections = () => of(results),
    fileCount = 1,
  ) => {
    if (!URL.createObjectURL) {
      Object.defineProperty(URL, 'createObjectURL', {
        value: vi.fn(() => 'blob:mock-media'),
        writable: true,
        configurable: true,
      });
    } else {
      vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-media');
    }
    if (!URL.revokeObjectURL) {
      Object.defineProperty(URL, 'revokeObjectURL', {
        value: vi.fn(),
        writable: true,
        configurable: true,
      });
    }
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL');

    const managerUser: AuthUser = {
      id: 'manager-1',
      email: 'mgr@evn.vn',
      fullName: 'Quản lý A',
      role: 'Manager',
      mustChangePassword: false,
    };
    const activeMission: Mission = {
      ...mission([]),
      status: 'InProgress',
      targets: [
        {
          id: 'target-1',
          towerId: 'tower-1',
          towerCode: 'HP-001',
          sequence: 1,
          inspectionStatus: 'Pending',
          latitude: 10.7769,
          longitude: 106.7009,
        },
      ],
    };
    const aiAnalysisStatus$ = new Subject<AiAnalysisStatusChangedEvent>();

    TestBed.configureTestingModule({
      imports: [MissionDetail],
      providers: [
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: {
              paramMap: convertToParamMap({ id: 'mission-1' }),
              queryParamMap: convertToParamMap({ tab: 'upload' }),
            },
          },
        },
        {
          provide: Auth,
          useValue: { user: signal(managerUser) },
        },
        {
          provide: UsersApi,
          useValue: { getAll: () => of([]), getAssignable: () => of([]) },
        },
        {
          provide: NotificationsRealtime,
          useValue: {
            status$: new Subject(),
            aiAnalysisStatus$,
            missionEvents$: new Subject(),
            notifications$: new Subject(),
            connect: vi.fn(),
            joinMission: vi.fn(),
            leaveMission: vi.fn(),
          },
        },
        {
          provide: MissionsApi,
          useValue: {
            get: () => of(activeMission),
            getAssignmentsOverview: () =>
              of({
                missionId: 'mission-1',
                totalRequiredCount: 0,
                confirmedCount: 0,
                allConfirmed: false,
                assignments: [],
              }),
            getMissionDetections: readDetections,
            getMissionMediaReviewStatuses: () =>
              mediaStatuses().pipe(map((statuses) => ({ statuses, hasIncompleteRows: false }))),
            getMissionMaintenanceTasks: () => of([]),
            getMissionActivities: () => of([]),
            uploadMedia: vi.fn(uploadMediaImpl),
          },
        },
      ],
    });

    const toast = TestBed.inject(ToastService);
    const warningSpy = vi.spyOn(toast, 'warning');
    fixture = TestBed.createComponent(MissionDetail);
    fixture.detectChanges();

    const file = new File(
      ['mock-bytes'],
      'uav_very_long_tower_inspection_capture_2026_11_29_001.jpg',
      {
        type: 'image/jpeg',
      },
    );
    const files = [file];
    if (fileCount > 1) files.push(new File(['second-file'], 'uav_002.jpg', { type: 'image/jpeg' }));
    const fileInput = fixture.nativeElement.querySelector('input[type="file"]') as HTMLInputElement;
    Object.defineProperty(fileInput, 'files', { value: files, configurable: true });
    fileInput.dispatchEvent(new Event('change'));
    fixture.detectChanges();

    const submitBtn = Array.from(
      fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>,
    ).find((btn) => (btn.textContent ?? '').includes('Bắt đầu gửi phân tích'));
    expect(submitBtn).toBeTruthy();
    submitBtn!.click();
    fixture.detectChanges();

    return { warningSpy, revokeSpy, aiAnalysisStatus$ };
  };

  it('marks step 1 error, stops AI loading, and fires warning toast when 100% of uploaded files are duplicates', () => {
    const { warningSpy } = setupUploadTest(() =>
      of(new HttpResponse({ status: 200, body: { duplicate: true, accepted: true } })),
    );

    const steps = Array.from(
      fixture.nativeElement.querySelectorAll(
        '.proc-pipeline-flow .step',
      ) as NodeListOf<HTMLElement>,
    );
    expect(steps.length).toBe(4);
    expect(steps[0].classList.contains('error')).toBe(true);
    expect(steps[0].classList.contains('done')).toBe(false);
    expect(steps[0].textContent).toContain('✕');
    expect(steps[1].classList.contains('active')).toBe(false);
    expect(steps[1].classList.contains('pending')).toBe(true);

    const hostText = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(hostText).not.toContain('AI đang phân tích dữ liệu...');
    expect(hostText).toContain('Tệp đã có trong nhiệm vụ');
    expect(hostText).not.toContain('(bỏ qua)');
    expect(warningSpy).toHaveBeenCalledWith('Không có tệp mới hợp lệ để phân tích AI.');
  });

  it('marks step 1 error and surfaces the upload failure', () => {
    setupUploadTest(() =>
      throwError(() => new HttpErrorResponse({ status: 400, statusText: 'Bad Request' })),
    );

    expect(TestBed.inject(ToastService).toasts()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'error',
          message: 'Không thể tải tệp lên. Vui lòng thử lại.',
        }),
      ]),
    );

    const processingTab = Array.from(
      fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>,
    ).find((btn) => (btn.textContent ?? '').includes('Xử lý dữ liệu'));
    expect(processingTab).toBeTruthy();
    processingTab!.click();
    fixture.detectChanges();

    const steps = Array.from(
      fixture.nativeElement.querySelectorAll(
        '.proc-pipeline-flow .step',
      ) as NodeListOf<HTMLElement>,
    );
    expect(steps[0].classList.contains('error')).toBe(true);
    expect(steps[1].classList.contains('active')).toBe(false);
    expect(steps[1].classList.contains('pending')).toBe(true);
    expect((fixture.nativeElement as HTMLElement).textContent ?? '').not.toContain(
      'AI đang phân tích dữ liệu...',
    );
  });

  it('advances step 1 to done and step 2 to active when at least 1 valid file is accepted', () => {
    const { warningSpy } = setupUploadTest(() =>
      of(
        new HttpResponse({
          status: 200,
          body: { duplicate: false, accepted: true, mediaId: 'media-new' },
        }),
      ),
    );

    const steps = Array.from(
      fixture.nativeElement.querySelectorAll(
        '.proc-pipeline-flow .step',
      ) as NodeListOf<HTMLElement>,
    );
    expect(steps.length).toBe(4);
    expect(steps[0].classList.contains('done')).toBe(true);
    expect(steps[0].classList.contains('error')).toBe(false);
    expect(steps[1].classList.contains('active')).toBe(true);

    const hostText = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(hostText).toContain('Đã tải lên, đang chờ máy chủ phân tích.');
    expect(hostText).not.toContain('Làm mới kết quả AI');
    expect(warningSpy).not.toHaveBeenCalled();
  });

  it('hides the premature NORMAL row and updates only the matching media from persisted worker status', () => {
    let mediaStatus = 'pending';
    setupUploadTest(
      () =>
        of(new HttpResponse({ body: { accepted: true, duplicate: false, mediaId: 'media-new' } })),
      [
        {
          id: 'media-new',
          missionId: 'mission-1',
          mediaId: 'media-new',
          categoryCode: 'NORMAL',
          title: 'Bình thường - Không phát hiện khuyết tật',
          status: 'Pending',
        },
      ],
      () =>
        of(
          new Map([
            ['media-new', mediaStatus],
            ['media-old', 'pendingreview'],
          ]),
        ),
    );
    const host = fixture.nativeElement as HTMLElement;
    expect(host.textContent).toContain('0 kết quả');
    expect(host.textContent).toContain('Đã tải lên, đang chờ máy chủ phân tích.');
    expect(
      host.querySelector('.proc-pipeline-flow .step:last-child')?.classList.contains('done'),
    ).toBe(false);

    mediaStatus = 'pendingreview';
    const processingTab = Array.from(host.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Xử lý dữ liệu'),
    );
    processingTab?.click();
    fixture.detectChanges();
    expect(
      host.querySelector('.proc-pipeline-flow .step:last-child')?.classList.contains('done'),
    ).toBe(true);
    expect(host.querySelector('.mission-processing-media small')?.textContent).toBe('Đã phân tích');

    const resultsButton = Array.from(host.querySelectorAll('button')).find((btn) =>
      btn.textContent.includes('Xem kết quả thẩm định'),
    );
    expect(resultsButton?.disabled).toBe(false);
    resultsButton?.click();
    fixture.detectChanges();
    expect(host.textContent).toContain('AI chưa ghi nhận khuyết tật');
    expect(host.textContent).not.toContain('Bình thường - Không phát hiện khuyết tật');
    expect(host.textContent).not.toContain('98%');
  });

  it('reads detections again if the status arrives after a stale NORMAL row', () => {
    const serverStatus = new Subject<ReadonlyMap<string, string>>();
    const readStatus = () => serverStatus;
    const staleNormal: MissionBackendDetection = {
      id: 'media-new',
      missionId: 'mission-1',
      mediaId: 'media-new',
      categoryCode: 'NORMAL',
      title: 'Bình thường - Không phát hiện khuyết tật',
      status: 'Pending',
    };
    let rows = [staleNormal];
    const readDetections = vi.fn(() => of(rows));
    setupUploadTest(
      () =>
        of(new HttpResponse({ body: { accepted: true, duplicate: false, mediaId: 'media-new' } })),
      [],
      readStatus,
      readDetections,
    );
    const host = fixture.nativeElement as HTMLElement;
    expect(host.textContent).toContain('0 kết quả');
    const previousReads = readDetections.mock.calls.length;

    rows = [
      { ...staleNormal, id: 'detection-new', categoryCode: 'WIRE_BREAK', title: 'Đứt sợi dây dẫn' },
    ];
    serverStatus.next(new Map([['media-new', 'pendingreview']]));
    serverStatus.complete();
    fixture.detectChanges();

    expect(readDetections).toHaveBeenCalledTimes(previousReads + 1);
    expect(host.textContent).toContain('1 kết quả');
    const resultsButton = Array.from(host.querySelectorAll('button')).find((btn) =>
      btn.textContent.includes('Xem kết quả thẩm định'),
    );
    resultsButton?.click();
    fixture.detectChanges();
    expect(host.textContent).toContain('Đứt sợi dây dẫn');
    expect(host.textContent).not.toContain('AI chưa ghi nhận khuyết tật');
  });

  it('continues following an accepted file if a later upload fails without a realtime event', () => {
    const upload = vi
      .fn<() => unknown>()
      .mockReturnValueOnce(
        of(new HttpResponse({ body: { accepted: true, duplicate: false, mediaId: 'media-new' } })),
      )
      .mockReturnValueOnce(throwError(() => new HttpErrorResponse({ status: 500 })));
    setupUploadTest(
      upload,
      [],
      () => of(new Map([['media-new', 'pendingreview']])),
      () => of([]),
      2,
    );
    const host = fixture.nativeElement as HTMLElement;
    const processingTab = Array.from(host.querySelectorAll('button')).find((btn) =>
      btn.textContent.includes('Xử lý dữ liệu'),
    );
    processingTab?.click();
    fixture.detectChanges();
    expect(
      host.querySelector('.proc-pipeline-flow .step:first-child')?.classList.contains('error'),
    ).toBe(true);
    expect(host.textContent).toContain('Đã phân tích');
    expect(host.textContent).toContain('Tải lên lỗi');
  });

  it('ignores historical detections and waits for AI status for the actual uploaded media', () => {
    const historicalDetection = {
      id: 'historical',
      missionId: 'mission-1',
      mediaId: 'media-old',
      title: 'Kết quả từ lần tải trước',
      status: 'Confirmed',
    };
    const { aiAnalysisStatus$ } = setupUploadTest(
      () =>
        of(new HttpResponse({ body: { accepted: true, duplicate: false, mediaId: 'media-new' } })),
      [historicalDetection],
    );
    const host = fixture.nativeElement as HTMLElement;
    expect(host.querySelectorAll('.mission-processing-media article')).toHaveLength(1);
    expect(
      host.querySelector('.proc-pipeline-flow .step:last-child')?.classList.contains('done'),
    ).toBe(false);
    const event: AiAnalysisStatusChangedEvent = {
      requestId: '',
      batchId: '',
      missionId: 'mission-1',
      mediaId: 'media-old',
      mediaType: 'Image',
      status: 'Completed',
      savedDetections: 0,
      createdAlerts: 0,
      errorCode: '',
      errorMessage: '',
      createdAt: '',
      completedAt: '',
    };
    aiAnalysisStatus$.next(event);
    fixture.detectChanges();
    expect(
      host.querySelector('.proc-pipeline-flow .step:last-child')?.classList.contains('done'),
    ).toBe(false);
    aiAnalysisStatus$.next({ ...event, mediaId: 'media-new' });
    fixture.detectChanges();
    expect(
      host.querySelector('.proc-pipeline-flow .step:last-child')?.classList.contains('done'),
    ).toBe(true);
    expect(host.querySelector('.mission-processing-media small')?.textContent).toBe('Đã phân tích');
  });

  it('shows reset button instead of refresh when step 1 fails, clears queue, resets error state, and returns to upload tab', () => {
    const { revokeSpy } = setupUploadTest(() =>
      of(new HttpResponse({ status: 200, body: { duplicate: true, accepted: true } })),
    );

    const buttons = Array.from(
      fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>,
    );
    const resetBtn = buttons.find((btn) =>
      (btn.textContent ?? '').includes('Xóa & Tải lại ảnh mới'),
    );
    const refreshBtn = buttons.find((btn) =>
      (btn.textContent ?? '').includes('Làm mới kết quả AI'),
    );

    expect(resetBtn).toBeTruthy();
    expect(refreshBtn).toBeUndefined();

    resetBtn!.click();
    fixture.detectChanges();

    expect(revokeSpy).toHaveBeenCalledWith('blob:mock-media');
    const uploadText = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(uploadText).toContain('0 file đã sẵn sàng');
    expect(uploadText).toContain('Chọn tệp từ máy tính');

    const processingTab = Array.from(
      fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>,
    ).find((btn) => (btn.textContent ?? '').includes('Xử lý dữ liệu'));
    expect(processingTab).toBeTruthy();
    processingTab!.click();
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelectorAll('.proc-pipeline-flow .step.error').length).toBe(
      0,
    );
    expect((fixture.nativeElement as HTMLElement).textContent ?? '').not.toContain(
      'Xóa & Tải lại ảnh mới',
    );
  });

  it('sends uploaded images with extracted GPS coordinates and no FE towerId so BE assigns towers', async () => {
    if (!URL.createObjectURL) {
      Object.defineProperty(URL, 'createObjectURL', {
        value: vi.fn(() => 'blob:mock'),
        writable: true,
        configurable: true,
      });
    } else {
      vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock');
    }
    if (!URL.revokeObjectURL) {
      Object.defineProperty(URL, 'revokeObjectURL', {
        value: vi.fn(),
        writable: true,
        configurable: true,
      });
    }

    const uploadMediaSpy = vi.fn(() =>
      of(
        new HttpResponse({
          status: 200,
          body: { accepted: true, duplicate: false, mediaId: 'm1' },
        }),
      ),
    );
    const activeMission: Mission = {
      ...mission([]),
      status: 'InProgress',
      targets: [
        {
          id: 'target-near',
          towerId: 'tower-near',
          towerCode: 'COT-NEAR',
          sequence: 1,
          inspectionStatus: 'Pending',
          latitude: 10.7769,
          longitude: 106.7009,
        },
      ],
    };

    const aiAnalysisStatus$ = new Subject<AiAnalysisStatusChangedEvent>();

    TestBed.configureTestingModule({
      imports: [MissionDetail],
      providers: [
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: {
              paramMap: convertToParamMap({ id: 'mission-1' }),
              queryParamMap: convertToParamMap({ tab: 'upload' }),
            },
          },
        },
        {
          provide: Auth,
          useValue: {
            user: signal({
              id: 'manager-1',
              email: 'm@evn.vn',
              fullName: 'Mgr',
              role: 'Manager',
              mustChangePassword: false,
            }),
          },
        },
        { provide: UsersApi, useValue: { getAll: () => of([]), getAssignable: () => of([]) } },
        {
          provide: NotificationsRealtime,
          useValue: {
            status$: new Subject(),
            aiAnalysisStatus$,
            missionEvents$: new Subject(),
            maintenanceEvents$: new Subject(),
            notifications$: new Subject(),
            connect: vi.fn(),
            joinMission: vi.fn(),
            leaveMission: vi.fn(),
          },
        },
        {
          provide: MissionsApi,
          useValue: {
            get: () => of(activeMission),
            getAssignmentsOverview: () =>
              of({
                missionId: 'mission-1',
                totalRequiredCount: 0,
                confirmedCount: 0,
                allConfirmed: false,
                assignments: [],
              }),
            getMissionDetections: () => of([]),
            getMissionMediaReviewStatuses: () =>
              of({ statuses: new Map(), hasIncompleteRows: false }),
            getMissionMaintenanceTasks: () => of([]),
            getMissionActivities: () => of([]),
            uploadMedia: uploadMediaSpy,
          },
        },
      ],
    });

    fixture = TestBed.createComponent(MissionDetail);
    fixture.detectChanges();

    // Case 1: Image without EXIF GPS has no tower dropdown and uploads directly without towerId.
    const noGpsFile = new File(['plain-bytes'], 'no-gps.jpg', { type: 'image/jpeg' });
    const fileInput = fixture.nativeElement.querySelector('input[type="file"]') as HTMLInputElement;
    Object.defineProperty(fileInput, 'files', { value: [noGpsFile], configurable: true });
    fileInput.dispatchEvent(new Event('change'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('select.media-tower-select')).toBeNull();
    expect((fixture.nativeElement as HTMLElement).textContent).toContain('Không có GPS');

    const submitBtn = Array.from(
      fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>,
    ).find((btn) => (btn.textContent ?? '').includes('Bắt đầu gửi phân tích'))!;
    submitBtn.click();
    fixture.detectChanges();

    expect(uploadMediaSpy).toHaveBeenCalledTimes(1);
    const firstCallMeta = (
      uploadMediaSpy.mock.calls as readonly (readonly unknown[])[]
    )[0]?.[2] as Record<string, unknown>;
    expect(firstCallMeta['towerId']).toBeUndefined();
    expect(firstCallMeta['latitude']).toBeUndefined();
    expect(firstCallMeta['longitude']).toBeUndefined();

    // Complete Case 1 AI analysis to unlock Upload tab, then return to upload tab and test Case 2.
    aiAnalysisStatus$.next({
      requestId: '',
      batchId: '',
      missionId: 'mission-1',
      mediaId: 'm1',
      mediaType: 'Image',
      status: 'Completed',
      savedDetections: 0,
      createdAlerts: 0,
      errorCode: '',
      errorMessage: '',
      createdAt: '',
      completedAt: '',
    });
    fixture.detectChanges();

    const uploadTab = Array.from(
      fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>,
    ).find((btn) => (btn.textContent ?? '').includes('Tải dữ liệu'))!;
    uploadTab.click();
    fixture.detectChanges();

    const jpegBytes = new Uint8Array(256);
    const view = new DataView(jpegBytes.buffer);
    view.setUint16(0, 0xffd8, false);
    view.setUint16(2, 0xffe1, false);
    jpegBytes.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 6);
    const tiff = 12;
    view.setUint16(tiff, 0x4949, false);
    view.setUint16(tiff + 2, 42, true);
    view.setUint32(tiff + 4, 8, true);
    view.setUint16(tiff + 8, 2, true); // IFD0 count = 2
    const exifIfdRel = 38;
    const gpsIfdRel = 56;
    view.setUint16(tiff + 10, 0x8769, true);
    view.setUint16(tiff + 12, 4, true);
    view.setUint32(tiff + 14, 1, true);
    view.setUint32(tiff + 18, exifIfdRel, true);
    view.setUint16(tiff + 22, 0x8825, true);
    view.setUint16(tiff + 24, 4, true);
    view.setUint32(tiff + 26, 1, true);
    view.setUint32(tiff + 30, gpsIfdRel, true);
    view.setUint16(tiff + exifIfdRel, 1, true);
    const dateRel = gpsIfdRel + 54;
    view.setUint16(tiff + exifIfdRel + 2, 0x9003, true);
    view.setUint16(tiff + exifIfdRel + 4, 2, true);
    view.setUint32(tiff + exifIfdRel + 6, 20, true);
    view.setUint32(tiff + exifIfdRel + 10, dateRel, true);
    const dt = '2026:06:15 10:30:45';
    for (let i = 0; i < dt.length; i++) jpegBytes[tiff + dateRel + i] = dt.charCodeAt(i);
    view.setUint16(tiff + gpsIfdRel, 4, true);
    const latRel = dateRel + 24;
    const lngRel = latRel + 24;
    view.setUint16(tiff + gpsIfdRel + 2, 0x0001, true);
    view.setUint16(tiff + gpsIfdRel + 4, 2, true);
    view.setUint32(tiff + gpsIfdRel + 6, 2, true);
    jpegBytes[tiff + gpsIfdRel + 10] = 78;
    view.setUint16(tiff + gpsIfdRel + 14, 0x0002, true);
    view.setUint16(tiff + gpsIfdRel + 16, 5, true);
    view.setUint32(tiff + gpsIfdRel + 18, 3, true);
    view.setUint32(tiff + gpsIfdRel + 22, latRel, true);
    view.setUint16(tiff + gpsIfdRel + 26, 0x0003, true);
    view.setUint16(tiff + gpsIfdRel + 28, 2, true);
    view.setUint32(tiff + gpsIfdRel + 30, 2, true);
    jpegBytes[tiff + gpsIfdRel + 34] = 69;
    view.setUint16(tiff + gpsIfdRel + 38, 0x0004, true);
    view.setUint16(tiff + gpsIfdRel + 40, 5, true);
    view.setUint32(tiff + gpsIfdRel + 42, 3, true);
    view.setUint32(tiff + gpsIfdRel + 46, lngRel, true);
    view.setUint32(tiff + latRel, 10, true);
    view.setUint32(tiff + latRel + 4, 1, true);
    view.setUint32(tiff + latRel + 8, 46, true);
    view.setUint32(tiff + latRel + 12, 1, true);
    view.setUint32(tiff + latRel + 16, 3684, true);
    view.setUint32(tiff + latRel + 20, 100, true);
    view.setUint32(tiff + lngRel, 106, true);
    view.setUint32(tiff + lngRel + 4, 1, true);
    view.setUint32(tiff + lngRel + 8, 42, true);
    view.setUint32(tiff + lngRel + 12, 1, true);
    view.setUint32(tiff + lngRel + 16, 324, true);
    view.setUint32(tiff + lngRel + 20, 100, true);
    const endOffset = tiff + lngRel + 24;
    view.setUint16(endOffset, 0xffd9, false);
    view.setUint16(4, endOffset - 4, false);

    const exifFile = new File([jpegBytes.slice(0, endOffset + 2)], 'uav-gps.jpg', {
      type: 'image/jpeg',
    });
    const fileInput2 = fixture.nativeElement.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;
    Object.defineProperty(fileInput2, 'files', { value: [exifFile], configurable: true });
    fileInput2.dispatchEvent(new Event('change'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    fixture.detectChanges();

    const uploadText = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(uploadText).toContain('10.7769, 106.7009');
    expect(uploadText).toContain('BE sẽ tự gắn cột theo GPS khi phân tích');

    const submitBtn2 = Array.from(
      fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>,
    ).find((btn) => (btn.textContent ?? '').includes('Bắt đầu gửi phân tích'))!;
    submitBtn2.click();
    fixture.detectChanges();

    expect(uploadMediaSpy).toHaveBeenCalledTimes(2);
    const secondCallMeta = (
      uploadMediaSpy.mock.calls as readonly (readonly unknown[])[]
    )[1]?.[2] as Record<string, unknown>;
    expect(secondCallMeta['towerId']).toBeUndefined();
    expect(secondCallMeta['capturedAt']).toBe('2026-06-15T10:30:45.000Z');
    expect(secondCallMeta['latitude']).toBeCloseTo(10.7769, 4);
    expect(secondCallMeta['longitude']).toBeCloseTo(106.7009, 4);
  });

  it('resets upload tab after completion, omits quick-tower footer, renders SVG spinner, and surfaces NORMAL detection', async () => {
    const normalRow: MissionBackendDetection = {
      id: 'det-normal-1',
      missionId: 'mission-1',
      mediaId: 'media-normal',
      categoryCode: 'NORMAL',
      title: 'Bình thường - Không phát hiện khuyết tật',
      status: 'Pending',
    };
    let workerCompleted = false;
    const readStatuses = () =>
      of(new Map([['media-normal', workerCompleted ? 'pendingreview' : 'pending']]));

    const { aiAnalysisStatus$ } = setupUploadTest(
      () =>
        of(
          new HttpResponse({ body: { accepted: true, duplicate: false, mediaId: 'media-normal' } }),
        ),
      [normalRow],
      readStatuses,
    );
    const host = fixture.nativeElement as HTMLElement;

    // Đang xử lý: spinner dùng SVG mượt ở bước active
    expect(
      host.querySelector('.proc-pipeline-flow .step.active .step-icon.spinner svg'),
    ).not.toBeNull();
    expect(host.querySelectorAll('.mission-processing-media article')).toHaveLength(1);

    // Tab Tải dữ liệu đã reset trống hàng đợi và bỏ cụm Áp dụng nhanh
    const uploadTab = Array.from(host.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Tải dữ liệu'),
    );
    expect(uploadTab).toBeTruthy();
    uploadTab!.click();
    fixture.detectChanges();
    expect(host.textContent).toContain('0 file đã sẵn sàng');
    expect(host.textContent).not.toContain('Áp dụng nhanh cho ảnh chưa gắn cột');
    expect(host.querySelector('#quick-tower-select')).toBeNull();

    // Quay lại tab Xử lý dữ liệu và nhận Completed qua SignalR ngay cả khi status cũ từng là pending
    const processingTab = Array.from(host.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Xử lý dữ liệu'),
    );
    processingTab!.click();
    fixture.detectChanges();

    workerCompleted = true;
    aiAnalysisStatus$.next({
      requestId: '',
      batchId: '',
      missionId: 'mission-1',
      mediaId: 'media-normal',
      mediaType: 'Image',
      status: 'Completed',
      savedDetections: 0,
      createdAlerts: 0,
      errorCode: '',
      errorMessage: '',
      createdAt: '',
      completedAt: '',
    });
    await Promise.resolve();
    fixture.detectChanges();

    expect(
      host.querySelector('.proc-pipeline-flow .step:last-child')?.classList.contains('done'),
    ).toBe(true);
    expect(host.textContent).toContain('1 kết quả');
    expect(
      Array.from(host.querySelectorAll('button')).some((btn) =>
        btn.textContent?.includes('Tải thêm ảnh mới'),
      ),
    ).toBe(true);

    const resultsBtn = Array.from(host.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Xem kết quả thẩm định'),
    );
    expect(resultsBtn?.disabled).toBe(false);
    resultsBtn!.click();
    fixture.detectChanges();
    expect(host.textContent).toContain('AI chưa ghi nhận khuyết tật');
  });
});

describe('MissionDetail results review, CSS crop & 5-role sync', () => {
  let fixture: ComponentFixture<MissionDetail>;

  afterEach(() => {
    fixture?.destroy();
    TestBed.resetTestingModule();
  });

  const makeBackendDetection = (
    overrides: Partial<MissionBackendDetection> = {},
  ): MissionBackendDetection => ({
    id: 'det-1',
    missionId: 'mission-1',
    title: 'Tổ chim trên xà cột',
    categoryCode: 'BIRD_NEST',
    status: 'Pending',
    boundingBox: { x: 40, y: 30, width: 20, height: 20 },
    imageUrl: 'https://example.local/photo.jpg',
    tower: 'HP-001',
    gps: '20.80, 106.60',
    description: 'Phát hiện tổ chim gần chuỗi cách điện.',
    detectedAt: '2026-11-29T07:30:00Z',
    ...overrides,
  });

  const setupResultsFixture = (
    role: UserRole,
    detections: readonly MissionBackendDetection[],
    tasks: readonly MissionBackendMaintenanceTask[] = [],
    missionOverrides: Partial<Mission> = {},
    tab = 'results',
    mediaStatuses: ReadonlyMap<string, string> = new Map(),
    hasIncompleteRows = false,
    savedFiles: readonly MissionSavedMedia[] = [],
  ) => {
    const authUser: AuthUser = {
      id: 'user-1',
      email: 'user@evn.vn',
      fullName: 'Người dùng A',
      role,
      mustChangePassword: false,
    };
    const activeMission: Mission = {
      ...mission([assignment('a-self', authUser.id, 'ACCEPTED')]),
      status: 'InProgress',
      ...missionOverrides,
    };

    TestBed.configureTestingModule({
      imports: [MissionDetail],
      providers: [
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: {
              paramMap: convertToParamMap({ id: 'mission-1' }),
              queryParamMap: convertToParamMap({ tab }),
            },
          },
        },
        {
          provide: Auth,
          useValue: { user: signal(authUser) },
        },
        {
          provide: UsersApi,
          useValue: { getAll: () => of([]), getAssignable: () => of([]) },
        },
        {
          provide: NotificationsRealtime,
          useValue: {
            status$: new Subject(),
            aiAnalysisStatus$: new Subject(),
            missionEvents$: new Subject(),
            maintenanceEvents$: new Subject(),
            notifications$: new Subject(),
            connect: vi.fn(),
            joinMission: vi.fn(),
            leaveMission: vi.fn(),
          },
        },
        {
          provide: MissionsApi,
          useValue: {
            get: () => of(activeMission),
            getAssignmentsOverview: () =>
              of({
                missionId: 'mission-1',
                totalRequiredCount: 0,
                confirmedCount: 0,
                allConfirmed: false,
                assignments: [],
              }),
            getMissionDetections: () => of(detections),
            getMissionMediaReviewStatuses: () =>
              of({ statuses: mediaStatuses, hasIncompleteRows, files: savedFiles }),
            complete: () => of(null),
            getMissionMaintenanceTasks: () => of(tasks),
            getMissionActivities: () => of([]),
          },
        },
      ],
    });

    fixture = TestBed.createComponent(MissionDetail);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  };

  const overview = (role: UserRole, overrides: Partial<Mission>) =>
    setupResultsFixture(role, [], [], overrides, 'overview');

  it('shows saved mission media on the processing tab after a page reload', () => {
    const savedFiles: MissionSavedMedia[] = [
      {
        id: 'md-new',
        kind: 'video',
        fileUrl: '/images/new.mp4',
        validationStatus: 'pending',
        capturedAt: null,
        createdAt: '2026-12-05T03:00:00Z',
        detectedCount: 0,
      },
      {
        id: 'md-old',
        kind: 'image',
        fileUrl: null,
        validationStatus: 'pendingreview',
        capturedAt: null,
        createdAt: '2026-12-05T02:00:00Z',
        detectedCount: 2,
      },
    ];
    const statuses = new Map([
      ['md-new', 'pending'],
      ['md-old', 'pendingreview'],
    ]);
    const host = setupResultsFixture(
      'Inspector',
      [],
      [],
      {},
      'processing',
      statuses,
      false,
      savedFiles,
    );

    const section = host.querySelector('.mission-saved-media');
    expect(section?.textContent).toContain('Tệp đã tải lên nhiệm vụ (2)');
    const cards = Array.from(section?.querySelectorAll('.mission-processing-card') ?? []);
    expect(cards).toHaveLength(2);
    // Pending: không khẳng định đang phân tích hay đã lỗi.
    expect(cards[0].textContent).toContain('Video');
    expect(cards[0].textContent).toContain('Chưa có kết quả AI');
    expect(cards[0].querySelector('video')?.getAttribute('src')).toBe('/images/new.mp4');
    expect(cards[1].textContent).toContain('2 khuyết tật AI ghi nhận');
    expect(cards[1].textContent).toContain('Đã phân tích, chờ thẩm định');
    expect(cards[1].textContent).toContain('Không có bản xem trước');
    expect(host.querySelector('.processing-empty-state')).toBeNull();
  });

  it('shows the empty state only when the mission has no saved or session media', () => {
    const host = setupResultsFixture('Inspector', [], [], {}, 'processing');

    expect(host.querySelector('.mission-saved-media')).toBeNull();
    expect(host.querySelector('.processing-empty-state')?.textContent).toContain(
      'Chưa có tệp nào được tải lên nhiệm vụ này',
    );
  });

  const buttonWithLabel = (host: HTMLElement, label: string) =>
    Array.from(host.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === label,
    );

  it('shows the member their own acceptance only and hides it at the deadline', () => {
    const team = [
      assignment('a-self', 'user-1', 'PENDING'),
      { ...assignment('a-other', 'other-user', 'ACCEPTED'), assignmentRole: 'ANALYST' as const },
      { ...assignment('a-third', 'third-user', 'ACCEPTED'), assignmentRole: 'TECHNICIAN' as const },
    ];
    const host = overview('Inspector', {
      status: 'PendingAcceptance',
      team,
      confirmationDeadline: '2099-01-01T00:00:00Z',
    });
    expect(host.querySelectorAll('.matrix-member-card')).toHaveLength(1);
    expect(host.querySelector('.confirmed-ratio')).toBeNull();
    expect(buttonWithLabel(host, 'Xác nhận nhận nhiệm vụ')).toBeTruthy();

    fixture.destroy();
    TestBed.resetTestingModule();
    const overdue = overview('Inspector', {
      status: 'PendingAcceptance',
      team,
      confirmationDeadline: '2000-01-01T00:00:00Z',
    });
    expect(buttonWithLabel(overdue, 'Xác nhận nhận nhiệm vụ')).toBeUndefined();
    expect(overdue.textContent).toContain('Quá hạn');
    expect(overdue.textContent).not.toContain('Quá hạn Quá hạn');
  });

  it('shows progress to Manager and SystemAdmin without offering to accept for another member', () => {
    for (const role of ['Manager', 'SystemAdmin'] as const) {
      const host = overview(role, {
        status: 'PendingAcceptance',
        team: [assignment('a-other', 'other-user', 'PENDING')],
      });
      expect(host.querySelector('.confirmed-ratio')?.textContent).toContain('0/1');
      expect(buttonWithLabel(host, 'Xác nhận nhận nhiệm vụ')).toBeUndefined();
      fixture.destroy();
      TestBed.resetTestingModule();
    }
  });

  it('offers check-in only when the account and active assignment are both Inspector', () => {
    for (const role of ['SystemAdmin', 'Manager', 'Analyst', 'Technician', 'Inspector'] as const) {
      const host = overview(role, { status: 'Preparing' });
      expect(Boolean(buttonWithLabel(host, 'Check-in tại điểm bay'))).toBe(role === 'Inspector');
      fixture.destroy();
      TestBed.resetTestingModule();
    }
    const otherSlot = {
      ...assignment('a-self', 'user-1', 'ACCEPTED'),
      assignmentRole: 'ANALYST' as const,
    };
    expect(
      buttonWithLabel(
        overview('Inspector', { status: 'Preparing', team: [otherSlot] }),
        'Check-in tại điểm bay',
      ),
    ).toBeUndefined();
  });

  it('renders access denied instead of mission content when a nonmember opens its URL', () => {
    const host = overview('Analyst', { team: [assignment('a-other', 'other-user', 'ACCEPTED')] });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(
      'Bạn không có quyền xem nhiệm vụ này.',
    );
    expect(host.querySelector('.mission-live-header')).toBeNull();
    expect(TestBed.inject(NotificationsRealtime).joinMission).not.toHaveBeenCalled();
    expect(
      TestBed.inject(ToastService)
        .toasts()
        .some((toast) => toast.type === 'success'),
    ).toBe(false);
  });

  it('hides the upload and processing tabs and the upload shortcut once the mission is Completed', () => {
    const host = overview('Manager', { status: 'Completed' });
    const labels = Array.from(host.querySelectorAll('button')).map(
      (button) => button.textContent ?? '',
    );
    expect(labels.some((text) => text.includes('Xử lý dữ liệu'))).toBe(false);
    expect(labels.some((text) => text.trim().startsWith('Tải dữ liệu'))).toBe(false);
    expect(host.textContent).not.toContain('Tải dữ liệu bay');
  });

  it('hides upload and processing tabs before starting mission (Ready) and shows them during InProgress', () => {
    const readyHost = setupResultsFixture('Manager', [], [], { status: 'Ready' }, 'upload');
    const readyButtons = Array.from(readyHost.querySelectorAll('button')).map(
      (button) => button.textContent ?? '',
    );
    expect(readyButtons.some((text) => text.includes('Xử lý dữ liệu'))).toBe(false);
    expect(readyButtons.some((text) => text.trim().startsWith('Tải dữ liệu'))).toBe(false);
    expect(readyHost.textContent).not.toContain('Tải dữ liệu bay');
    expect(readyHost.querySelector('.mission-drop-zone')).toBeNull();

    fixture.destroy();
    TestBed.resetTestingModule();

    const activeHost = overview('Manager', { status: 'InProgress' });
    const activeButtons = Array.from(activeHost.querySelectorAll('button')).map(
      (button) => button.textContent ?? '',
    );
    expect(activeButtons.some((text) => text.trim().startsWith('Tải dữ liệu'))).toBe(true);
    expect(activeButtons.some((text) => text.includes('Xử lý dữ liệu'))).toBe(true);
  });

  it('shows upload and processing tabs to an assigned Analyst during InProgress', () => {
    const analystSlot = {
      ...assignment('a-self', 'user-1', 'ACCEPTED'),
      assignmentRole: 'ANALYST' as const,
    };
    const analystHost = overview('Analyst', { status: 'InProgress', team: [analystSlot] });
    const analystButtons = Array.from(analystHost.querySelectorAll('button')).map(
      (button) => button.textContent ?? '',
    );
    expect(analystButtons.some((text) => text.trim().startsWith('Tải dữ liệu'))).toBe(true);
    expect(analystButtons.some((text) => text.includes('Xử lý dữ liệu'))).toBe(true);
  });

  it.each([new Map(), new Map([['m1', 'pending']])])(
    'blocks completion without analyzed media (%j)',
    (statuses) => {
      const host = setupResultsFixture(
        'Manager',
        [],
        [],
        { status: 'InProgress' },
        'overview',
        statuses,
      );
      expect(buttonWithLabel(host, 'Hoàn thành nhiệm vụ')?.disabled).toBe(true);
    },
  );

  it('confirms completion with analyzed media and zero defects, and stays open on backdrop click', () => {
    const host = setupResultsFixture(
      'Manager',
      [],
      [],
      { status: 'InProgress' },
      'overview',
      new Map([['m1', 'pendingreview']]),
    );
    expect(buttonWithLabel(host, 'Hoàn tất chuyến bay')).toBeUndefined();
    buttonWithLabel(host, 'Hoàn thành nhiệm vụ')!.click();
    fixture.detectChanges();

    const dialog = host.querySelector('app-tower-confirm-dialog');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('không thể tải thêm ảnh/video');

    (dialog?.querySelector('dialog') as HTMLElement).click();
    fixture.detectChanges();
    expect(host.querySelector('app-tower-confirm-dialog')).not.toBeNull();

    (dialog?.querySelector('footer button') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(host.querySelector('app-tower-confirm-dialog')).toBeNull();
  });

  it('completes the timeline when analyzed media has no defects or maintenance tickets', () => {
    const host = setupResultsFixture(
      'Manager',
      [],
      [],
      {
        status: 'Completed',
        sourceAssessmentId: 'assessment-1',
      },
      'activity',
      new Map([['m1', 'pendingreview']]),
    );
    expect(host.textContent).toContain('Tiến độ: 100%');
    expect(host.textContent).toContain('Không phát hiện bất thường');
  });

  it('completes once with analyzed media and keeps the backend completion timestamp', () => {
    const host = setupResultsFixture(
      'Manager',
      [],
      [],
      { status: 'InProgress' },
      'overview',
      new Map([['m1', 'pendingreview']]),
    );
    const api = TestBed.inject(MissionsApi);
    const refetch = new Subject<Mission>();
    const finish = vi.spyOn(api, 'complete');
    vi.spyOn(api, 'get').mockReturnValue(refetch);

    buttonWithLabel(host, 'Hoàn thành nhiệm vụ')!.click();
    fixture.detectChanges();
    const dialog = host.querySelector('app-tower-confirm-dialog');
    (dialog?.querySelector('footer button:last-child') as HTMLButtonElement).click();
    fixture.detectChanges();

    expect(finish).toHaveBeenCalledExactlyOnceWith('mission-1');
    expect(buttonWithLabel(host, 'Hoàn thành nhiệm vụ')).toBeUndefined();
    const actualCompleted = '2026-12-05T08:20:00Z';
    refetch.next({ ...mission([]), status: 'Completed', actualCompleted });
    refetch.complete();
    const detail = fixture.componentInstance as unknown as { mission: () => Mission };
    expect(detail.mission().actualCompleted).toBe(actualCompleted);
  });

  it('does not claim a clean survey when some media is missing its status', () => {
    const host = setupResultsFixture(
      'Manager',
      [],
      [],
      {
        status: 'Completed',
        sourceAssessmentId: 'assessment-1',
      },
      'activity',
      new Map([['m1', 'pendingreview']]),
      true,
    );
    expect(host.textContent).toContain('Máy chủ chưa trả đủ trạng thái phân tích');
    expect(host.textContent).not.toContain('Không phát hiện bất thường');
    expect(host.textContent).not.toContain('Tiến độ: 100%');
  });

  it.each(['Rejected', 'Resolved'])('counts %s defects as already reviewed', (status) => {
    const host = setupResultsFixture(
      'Manager',
      [makeBackendDetection({ status })],
      [],
      {
        status: 'Completed',
        sourceAssessmentId: 'assessment-1',
      },
      'activity',
      new Map([['m1', 'pendingreview']]),
    );
    expect(host.textContent).toContain('Tiến độ: 100%');
    expect(host.textContent).toContain('Đã thẩm định các phát hiện');
  });

  it('warns Manager when BE flags the InProgress mission as overdue', () => {
    overview('Manager', {
      status: 'InProgress',
      plannedEnd: '2020-01-01T00:00:00Z',
      isOverdue: true,
    });
    const messages = TestBed.inject(ToastService)
      .toasts()
      .map((toast) => toast.message);
    expect(messages.some((message) => message.includes('quá giờ kết thúc dự kiến'))).toBe(true);
  });

  it('warns Manager using the BE inProgressOverdueHours threshold', () => {
    overview('Manager', {
      status: 'InProgress',
      plannedEnd: '2020-01-01T00:00:00Z',
      inProgressOverdueHours: 3,
    });
    const messages = TestBed.inject(ToastService)
      .toasts()
      .map((toast) => toast.message);
    expect(messages.some((message) => message.includes('quá giờ kết thúc dự kiến'))).toBe(true);
  });

  it('does not invent an overdue threshold when BE returns none', () => {
    overview('Manager', { status: 'InProgress', plannedEnd: '2020-01-01T00:00:00Z' });
    const messages = TestBed.inject(ToastService)
      .toasts()
      .map((toast) => toast.message);
    expect(messages.some((message) => message.includes('quá giờ kết thúc dự kiến'))).toBe(false);
  });

  it('(a) computes CSS crop zoom style from boundingBox and returns null when missing or empty', () => {
    const cropStyle = computeDefectCropStyle({ x: 40, y: 30, width: 20, height: 20 });
    expect(cropStyle).toBeTruthy();
    expect(cropStyle?.transformOrigin).toBe('0 0');
    expect(cropStyle?.transform).toMatch(
      /^translate\(-?\d+\.\d+%, -?\d+\.\d+%\) scale\(\d+\.\d+\)$/,
    );
    expect(computeDefectCropStyle(undefined)).toBeNull();
    expect(computeDefectCropStyle({ x: 10, y: 10, width: 0, height: 20 })).toBeNull();
  });

  it('(b) hides Lập phiếu bảo trì for Pending/Rejected/clean images and opens read-only drawer on click for Inspector/Technician', () => {
    expect(canCreateMaintenanceForDetection({ status: 'Pending', title: 'Sứ vỡ' })).toBe(false);
    expect(canCreateMaintenanceForDetection({ status: 'Rejected', title: 'Sứ vỡ' })).toBe(false);
    expect(
      canCreateMaintenanceForDetection({ status: 'Approved', title: 'Không phát hiện khuyết tật' }),
    ).toBe(false);
    expect(canCreateMaintenanceForDetection({ status: 'Approved', title: 'Sứ vỡ' })).toBe(true);

    const inspectorHost = setupResultsFixture('Inspector', [
      makeBackendDetection({ status: 'Pending' }),
    ]);
    expect(inspectorHost.querySelector('.review-detail')).toBeNull();
    (
      inspectorHost.querySelector('.detection-card .app-btn-action') as HTMLButtonElement | null
    )?.click();
    fixture.detectChanges();

    expect(inspectorHost.querySelector('.review-detail')).toBeTruthy();
    expect(inspectorHost.querySelector('.review-actions')).toBeNull();
    expect(inspectorHost.textContent).not.toContain('Lập phiếu bảo trì');
    expect(inspectorHost.querySelector('.comp-crop-frame img')?.getAttribute('style')).toContain(
      'scale(',
    );
    expect(inspectorHost.querySelector('.comp-orig-bbox')).toBeTruthy();
    expect(inspectorHost.textContent).toContain('29/11/2026 14:30');

    fixture.destroy();
    TestBed.resetTestingModule();

    const techHost = setupResultsFixture('MaintenanceTechnician', [
      makeBackendDetection({ status: 'Approved' }),
    ]);
    (
      techHost.querySelector('.detection-card .app-btn-action') as HTMLButtonElement | null
    )?.click();
    fixture.detectChanges();
    expect(techHost.querySelector('.review-detail')).toBeTruthy();
    expect(techHost.querySelector('.review-actions')).toBeNull();
    expect(techHost.textContent).not.toContain('Lập phiếu bảo trì');
  });

  it('(c) standardizes Thẩm định terminology without Giám định, (MF04), or Dương tính giả', () => {
    const host = setupResultsFixture('Analyst', [makeBackendDetection({ status: 'Rejected' })]);
    const text = host.textContent ?? '';
    expect(text).toContain('Kết quả thẩm định');
    expect(text).not.toContain('Giám định');
    expect(text).not.toContain('giám định');
    expect(text).not.toContain('(MF04)');
    expect(text).not.toContain('Dương tính giả');
  });

  it('(d) renders full-width list initially and navigates to /ai-review/:id with returnUrl and missionQueueIds for Analyst/SystemAdmin/Manager', () => {
    const roles: readonly UserRole[] = ['Analyst', 'SystemAdmin', 'Manager'];

    for (const role of roles) {
      const host = setupResultsFixture(role, [
        makeBackendDetection({ id: 'det-1', status: 'Pending' }),
        makeBackendDetection({ id: 'det-2', status: 'Approved', title: 'Sứ nứt' }),
      ]);
      // Mặc định toàn chiều rộng, không tự mở panel chi tiết bên phải.
      expect(host.querySelector('.mission-tab-results.has-detail')).toBeNull();
      expect(host.querySelector('.review-detail')).toBeNull();

      const router = TestBed.inject(Router);
      const navigateSpy = vi.spyOn(router, 'navigate').mockResolvedValue(true);

      (host.querySelector('.detection-card .app-btn-action') as HTMLButtonElement | null)?.click();
      expect(navigateSpy).toHaveBeenCalledWith(['/ai-review', 'det-1'], {
        queryParams: { returnUrl: '/missions/mission-1?tab=results' },
        state: expect.objectContaining({
          missionQueueIds: ['det-1', 'det-2'],
          missionId: 'mission-1',
        }),
      });

      fixture.destroy();
      TestBed.resetTestingModule();
    }
  });

  it('(e) syncs status filter tabs, table view columns, and app-pagination scoped to current mission detections', () => {
    const host = setupResultsFixture('Analyst', [
      makeBackendDetection({
        id: 'det-1',
        title: 'Tổ chim trên xà cột',
        status: 'Pending',
        tower: 'HP-001',
      }),
      makeBackendDetection({
        id: 'det-2',
        title: 'Sứ cách điện nứt',
        status: 'Approved',
        tower: 'HP-002',
      }),
      makeBackendDetection({
        id: 'det-3',
        title: 'Rỉ sét bulông',
        status: 'Rejected',
        tower: 'HP-003',
      }),
    ]);

    expect(host.querySelectorAll('.mission-tab-results .detection-card').length).toBe(3);
    expect(
      host.querySelector('.mission-tab-results .review-pagination-footer app-pagination'),
    ).toBeTruthy();

    const tabs = Array.from(
      host.querySelectorAll('.mission-tab-results .review-status-tabs button[role="tab"]'),
    );
    const pendingTab = tabs.find((btn) => btn.textContent?.includes('Chưa duyệt')) as
      | HTMLButtonElement
      | undefined;
    const approvedTab = tabs.find((btn) => btn.textContent?.includes('Chấp nhận')) as
      | HTMLButtonElement
      | undefined;
    const rejectedTab = tabs.find((btn) => btn.textContent?.includes('Từ chối')) as
      | HTMLButtonElement
      | undefined;

    pendingTab?.click();
    fixture.detectChanges();
    expect(host.querySelectorAll('.mission-tab-results .detection-card').length).toBe(1);
    expect(
      host.querySelector('.mission-tab-results .detection-card .card-title')?.textContent?.trim(),
    ).toBe('Tổ chim trên xà cột');

    approvedTab?.click();
    fixture.detectChanges();
    expect(host.querySelectorAll('.mission-tab-results .detection-card').length).toBe(1);
    expect(
      host.querySelector('.mission-tab-results .detection-card .card-title')?.textContent?.trim(),
    ).toBe('Sứ cách điện nứt');

    rejectedTab?.click();
    fixture.detectChanges();
    expect(host.querySelectorAll('.mission-tab-results .detection-card').length).toBe(1);
    expect(
      host.querySelector('.mission-tab-results .detection-card .card-title')?.textContent?.trim(),
    ).toBe('Rỉ sét bulông');

    const allTab = tabs.find((btn) => btn.textContent?.includes('Tất cả')) as
      | HTMLButtonElement
      | undefined;
    allTab?.click();
    fixture.detectChanges();

    const tableToggle = Array.from(
      host.querySelectorAll('.mission-tab-results .review-view-toggle button'),
    ).find((btn) => btn.textContent?.includes('Bảng')) as HTMLButtonElement | undefined;
    tableToggle?.click();
    fixture.detectChanges();

    const headers = Array.from(
      host.querySelectorAll('.mission-tab-results table.app-data-table thead th'),
    ).map((th) => th.textContent?.trim());
    expect(headers).toEqual([
      'Ảnh',
      'Loại khuyết tật',
      'Cột điện',
      'Trạng thái',
      'Thời gian',
      'Thao tác',
    ]);
    expect(
      host.querySelectorAll('.mission-tab-results table.app-data-table tbody tr.review-table-row')
        .length,
    ).toBe(3);
    expect(
      host.querySelector('.mission-tab-results .app-pagination-footer app-pagination'),
    ).toBeTruthy();
  });

  it('wraps card image inside .card-media-frame and converts pixel boundingBox using natural dimensions', () => {
    const host = setupResultsFixture('Analyst', [
      makeBackendDetection({
        id: 'det-pixel',
        boundingBox: { x: 1024, y: 768, width: 512, height: 384 },
      }),
    ]);

    expect(host.querySelector('.card-bbox-overlay')).toBeNull();
    const frame = host.querySelector('.card-media-frame');
    const img = frame?.querySelector('img') as HTMLImageElement | null;
    expect(img).not.toBeNull();

    Object.defineProperty(img!, 'naturalWidth', { configurable: true, value: 2048 });
    Object.defineProperty(img!, 'naturalHeight', { configurable: true, value: 1536 });
    img!.dispatchEvent(new Event('load'));
    fixture.detectChanges();

    const overlay = frame?.querySelector('.card-bbox-overlay') as HTMLElement | null;
    expect(overlay).not.toBeNull();
    expect(overlay!.style.left).toBe('50%');
    expect(overlay!.style.top).toBe('50%');
    expect(overlay!.style.width).toBe('25%');
    expect(overlay!.style.height).toBe('25%');
  });
});

describe('MissionDetail objective cleanup and cancel confirmation', () => {
  let fixture: ComponentFixture<MissionDetail>;

  afterEach(() => {
    TestBed.inject(ToastService).clear();
    fixture?.destroy();
    TestBed.resetTestingModule();
  });

  const setupCancelTest = (
    telemetryPayload: DroneTelemetry | null = null,
    overrides?: {
      role?: UserRole;
      userId?: string;
      tab?: string | null;
      missionOverrides?: Partial<Mission>;
      droneTelemetryIds?: () => Observable<string[]>;
    },
  ) => {
    const managerUser: AuthUser = {
      id: overrides?.userId ?? 'manager-1',
      email: 'mgr@evn.vn',
      fullName: 'Quản lý A',
      role: overrides?.role ?? 'Manager',
      mustChangePassword: false,
    };
    const missionEvents$ = new Subject<{
      type: string;
      missionId: string;
      reason?: string;
      actorId?: string;
    }>();
    const activeMission: Mission = {
      ...mission([assignment('a-1', 'u-1', 'ACCEPTED')]),
      status: 'PendingAcceptance',
      objective: 'PERIODIC_INSPECTION',
      ...overrides?.missionOverrides,
    };
    let serverMission = activeMission;
    const startMission = vi.fn(() => of(null));
    const queryParams = overrides?.tab === null ? {} : { tab: overrides?.tab ?? 'overview' };
    const cancelMissionWithReason = vi.fn(() =>
      of({ ...activeMission, status: 'Cancelled', cancellationReason: 'Thời tiết xấu' }),
    );
    const getDroneTelemetryIds = vi.fn(
      overrides?.droneTelemetryIds ?? (() => of(['UAV-01', 'FC-SERIAL-77'])),
    );

    TestBed.configureTestingModule({
      imports: [MissionDetail],
      providers: [
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: {
              paramMap: convertToParamMap({ id: 'mission-1' }),
              queryParamMap: convertToParamMap(queryParams),
            },
          },
        },
        {
          provide: Auth,
          useValue: { user: signal(managerUser) },
        },
        {
          provide: UsersApi,
          useValue: { getAll: () => of([]), getAssignable: () => of([]) },
        },
        {
          provide: NotificationsRealtime,
          useValue: {
            status$: new Subject(),
            aiAnalysisStatus$: new Subject(),
            missionEvents$,
            notifications$: new Subject(),
            connect: vi.fn(),
            joinMission: vi.fn(),
            leaveMission: vi.fn(),
          },
        },
        {
          provide: MissionsApi,
          useValue: {
            get: () => of(serverMission),
            start: startMission,
            getAssignmentsOverview: () =>
              of({
                missionId: 'mission-1',
                totalRequiredCount: 1,
                confirmedCount: 1,
                allConfirmed: true,
                assignments: activeMission.team ?? [],
              }),
            getMissionDetections: () => of([]),
            getMissionMaintenanceTasks: () => of([]),
            getMissionActivities: () => of([]),
            cancelMissionWithReason,
            getDroneTelemetryIds,
            getMissionMediaReviewStatuses: () =>
              of({ statuses: new Map(), hasIncompleteRows: false }),
          },
        },
        {
          provide: MissionTelemetryService,
          useValue: {
            status: signal(telemetryPayload ? 'connected' : 'disconnected'),
            telemetry: signal(telemetryPayload),
            errorMessage: signal(null),
            connect: vi.fn(),
            disconnect: vi.fn(),
          },
        },
      ],
    });

    fixture = TestBed.createComponent(MissionDetail);
    fixture.detectChanges();
    return {
      host: fixture.nativeElement as HTMLElement,
      cancelMissionWithReason,
      getDroneTelemetryIds,
      missionEvents$,
      startMission,
      setServerStatus: (status: Mission['status']) => {
        serverMission = { ...serverMission, status };
      },
      toast: TestBed.inject(ToastService),
    };
  };

  it('hides Mục tiêu khảo sát in overview metadata panel', () => {
    const { host } = setupCancelTest();
    const telemetryText = host.querySelector('.mission-telemetry-panel')?.textContent ?? '';
    expect(telemetryText).not.toContain('Mục tiêu khảo sát');
    expect(telemetryText).not.toContain('Kiểm tra định kỳ');
  });

  it('displays updated MQTT telemetry fields without Hướng and renders the UAV focus control', () => {
    const sample = parseTelemetryPayload(
      JSON.stringify({
        drone_id: 'UAV-01',
        latitude: 10.8231,
        longitude: 106.6297,
        altitude: 35.5,
        speed: 12.6,
        battery_voltage: 11.4,
        battery_remaining: 85,
        timestamp: '2026-12-03T09:41:06.072290+00:00',
      }),
    );
    const { host } = setupCancelTest(sample, { missionOverrides: { status: 'InProgress' } });

    const telemetryBar = host.querySelector('.mission-telemetry-bar')?.textContent ?? '';
    expect(telemetryBar).toContain('UAV-01');
    expect(telemetryBar).toContain('10.823100');
    expect(telemetryBar).toContain('106.629700');
    expect(telemetryBar).toContain('35.5 m');
    expect(telemetryBar).toContain('12.6 m/s');
    expect(telemetryBar).toContain('85%');
    expect(telemetryBar).toContain('11.4 V');
    const timeValue =
      host.querySelectorAll('.mission-telemetry-bar dd')[7]?.textContent?.trim() ?? '';
    expect(timeValue).toMatch(/^\d{2}:\d{2}$/);
    expect(telemetryBar).not.toContain('T09:41');
    expect(telemetryBar).not.toContain('+00:00');
    expect(telemetryBar).not.toContain('Hướng');
    expect(host.querySelector('.drone-focus-btn')?.textContent?.trim()).toBe('Tới vị trí UAV');
  });

  it('connects telemetry only during InProgress and disconnects when the mission completes', () => {
    const { host } = setupCancelTest(null, { missionOverrides: { status: 'InProgress' } });
    const service = TestBed.inject(MissionTelemetryService);
    // Nhiệm vụ không có id UAV: chỉ nghe theo mã UAV của nhiệm vụ, không cố định DRONE_01.
    expect(service.connect).toHaveBeenCalledWith(['UAV-01']);
    expect(host.querySelector('.mission-telemetry-bar')).not.toBeNull();
    // Đã nối broker nhưng chưa có gói nào: không được báo là đang nhận.
    (service.status as unknown as { set: (value: string) => void }).set('connected');
    fixture.detectChanges();
    expect(host.textContent).toContain('Đã kết nối, chờ dữ liệu UAV');
    expect(host.textContent).not.toContain('Đang nhận telemetry');

    const component = fixture.componentInstance as unknown as {
      mission: { (): Mission | null; set: (value: Mission | null) => void };
    };
    const current = component.mission();
    expect(current).not.toBeNull();
    component.mission.set({ ...current!, status: 'Completed' });
    fixture.detectChanges();

    expect(service.disconnect).toHaveBeenCalled();
    expect(host.textContent).toContain('Đã dừng telemetry');
    expect(host.querySelector('.mission-telemetry-bar')).toBeNull();
    expect(host.querySelector('.drone-focus-btn')).toBeNull();
  });

  it('listens on every real identifier of the mission UAV (code, serial, flight controller UID)', () => {
    const { getDroneTelemetryIds } = setupCancelTest(null, {
      missionOverrides: { status: 'InProgress', droneId: 'drone-guid-1' },
    });
    const service = TestBed.inject(MissionTelemetryService);

    expect(getDroneTelemetryIds).toHaveBeenCalledWith('drone-guid-1');
    expect(service.connect).toHaveBeenCalledWith(['UAV-01', 'FC-SERIAL-77']);
  });

  it('surfaces a UAV profile load error and still listens on the mission UAV code', () => {
    const { toast } = setupCancelTest(null, {
      missionOverrides: { status: 'InProgress', droneId: 'drone-guid-1' },
      droneTelemetryIds: () => throwError(() => new HttpErrorResponse({ status: 500 })),
    });
    const service = TestBed.inject(MissionTelemetryService);

    expect(service.connect).toHaveBeenCalledWith(['UAV-01']);
    expect(toast.toasts().some((item) => item.type === 'error')).toBe(true);
  });

  it('does not connect telemetry before mission start or for an already completed mission', () => {
    const ready = setupCancelTest(null, { missionOverrides: { status: 'Ready' } });
    expect(TestBed.inject(MissionTelemetryService).connect).not.toHaveBeenCalled();
    expect(ready.host.textContent).toContain('Chưa bắt đầu telemetry');
    fixture.destroy();
    TestBed.resetTestingModule();

    const completed = setupCancelTest(null, { missionOverrides: { status: 'Completed' } });
    expect(TestBed.inject(MissionTelemetryService).connect).not.toHaveBeenCalled();
    expect(completed.host.textContent).toContain('Đã dừng telemetry');
  });

  it('starts MQTT only after the server confirms InProgress following Start', () => {
    const { startMission, setServerStatus } = setupCancelTest(null, {
      missionOverrides: { status: 'Ready' },
    });
    const service = TestBed.inject(MissionTelemetryService);
    const component = fixture.componentInstance as unknown as {
      startFlight: () => void;
      reloadMission: (id: string) => void;
      mission: () => Mission | null;
    };
    component.startFlight();
    fixture.detectChanges();
    expect(startMission).toHaveBeenCalledWith('mission-1');
    expect(component.mission()?.status).toBe('Ready');
    expect(component.mission()?.actualStart).toBeUndefined();
    expect(service.connect).not.toHaveBeenCalled();

    setServerStatus('InProgress');
    component.reloadMission('mission-1');
    fixture.detectChanges();
    expect(service.connect).toHaveBeenCalledTimes(1);
  });

  it('renders compact map markers without tower code or visible drone name', () => {
    setupCancelTest();
    const component = fixture.componentInstance as unknown as {
      createTowerMarkerElement: (
        sequence: number,
        isStart: boolean,
        isEnd: boolean,
      ) => HTMLDivElement;
      createDroneMarkerElement: () => HTMLDivElement;
    };

    const towerMarker = component.createTowerMarkerElement(4, false, true);
    expect(towerMarker.textContent).toBe('4');
    expect(towerMarker.querySelector('.pin-code')).toBeNull();
    expect(towerMarker.querySelector('.tower-pin')?.classList.contains('is-end')).toBe(true);

    const droneMarker = component.createDroneMarkerElement();
    expect(droneMarker.querySelector('.drone-live-icon')).not.toBeNull();
    expect(droneMarker.querySelector('.drone-live-label')).toBeNull();
    expect(droneMarker.textContent).toBe('');
  });

  it('lands directly on overview tab for Analyst/Technician awaiting confirmation and hides Chờ kiểm tra on waypoints', () => {
    const pendingAnalyst = {
      ...assignment('a-2', 'u-analyst', 'PENDING'),
      assignmentRole: 'ANALYST',
    };
    const { host } = setupCancelTest(null, {
      role: 'Analyst',
      userId: 'u-analyst',
      tab: null,
      missionOverrides: {
        targets: [
          {
            id: 'tgt-1',
            towerId: 'tw-1',
            towerCode: 'SPC_TD_01_001',
            sequence: 1,
            inspectionStatus: 'Pending',
          },
        ],
        team: [pendingAnalyst],
      },
    });
    const activeTabText = host
      .querySelector('.mission-detail-tabs button.active')
      ?.textContent?.trim();
    expect(activeTabText).toBe('Tổng quan');
    const waypointsText = host.querySelector('.mission-camera-panel')?.textContent ?? '';
    expect(waypointsText).toContain('SPC_TD_01_001');
    expect(waypointsText).not.toContain('Chờ kiểm tra');

    TestBed.resetTestingModule();
    const pendingTech = { ...assignment('a-3', 'u-tech', 'PENDING'), assignmentRole: 'TECHNICIAN' };
    const techSetup = setupCancelTest(null, {
      role: 'Technician',
      userId: 'u-tech',
      tab: null,
      missionOverrides: { team: [pendingTech] },
    });
    expect(
      techSetup.host.querySelector('.mission-detail-tabs button.active')?.textContent?.trim(),
    ).toBe('Tổng quan');
  });

  it('renders red Hủy nhiệm vụ button, requires confirmation modal, and shows only 1 toast on cancel', () => {
    const { host, cancelMissionWithReason, missionEvents$, toast } = setupCancelTest();
    const cancelBtn = Array.from(host.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Hủy nhiệm vụ',
    );

    expect(cancelBtn).toBeTruthy();
    expect(cancelBtn!.classList.contains('app-btn-danger')).toBe(true);

    cancelBtn!.click();
    fixture.detectChanges();

    expect(cancelMissionWithReason).not.toHaveBeenCalled();
    const reasonInput = host.querySelector<HTMLTextAreaElement>('#cancelReasonInput');
    expect(reasonInput).not.toBeNull();

    reasonInput!.value = 'Thời tiết xấu';
    reasonInput!.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    const confirmBtn = Array.from(host.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Xác nhận hủy nhiệm vụ',
    );
    expect(confirmBtn).toBeTruthy();
    expect(confirmBtn!.classList.contains('app-btn-danger')).toBe(true);

    confirmBtn!.click();
    fixture.detectChanges();

    missionEvents$.next({
      type: 'CANCELLED',
      missionId: 'mission-1',
      reason: 'Thời tiết xấu',
      actorId: 'manager-1',
    });
    fixture.detectChanges();

    expect(cancelMissionWithReason).toHaveBeenCalledWith('mission-1', 'Thời tiết xấu');
    expect(toast.toasts()).toHaveLength(1);
    expect(toast.toasts()[0].message).toBe('Đã hủy nhiệm vụ.');
  });
});

describe('MissionDetail BRL-05 GPS check-in, multi-role reminder, and upload guard cleanup', () => {
  let fixture: ComponentFixture<MissionDetail>;

  afterEach(() => {
    TestBed.inject(ToastService).clear();
    fixture?.destroy();
    TestBed.resetTestingModule();
    vi.restoreAllMocks();
  });

  const setupPage = (role: UserRole, missionOverrides: Partial<Mission>, tab = 'overview') => {
    const authUser: AuthUser = {
      id: 'user-1',
      email: 'user@evn.vn',
      fullName: 'Người dùng A',
      role,
      mustChangePassword: false,
    };
    const activeMission: Mission = {
      ...mission([assignment('a-self', authUser.id, 'ACCEPTED')]),
      ...missionOverrides,
    };
    const checkIn = vi.fn(() => of({ ok: true }));
    const sendReminder = vi.fn(() => of(activeMission));
    const dispatchDraft = vi.fn(() => of({ ...activeMission, status: 'PendingAcceptance' }));
    const update = vi.fn(() => of({}));

    TestBed.configureTestingModule({
      imports: [MissionDetail],
      providers: [
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: {
              paramMap: convertToParamMap({ id: 'mission-1' }),
              queryParamMap: convertToParamMap({ tab }),
            },
          },
        },
        { provide: Auth, useValue: { user: signal(authUser) } },
        { provide: UsersApi, useValue: { getAll: () => of([]), getAssignable: () => of([]) } },
        {
          provide: NotificationsRealtime,
          useValue: {
            status$: new Subject(),
            aiAnalysisStatus$: new Subject(),
            missionEvents$: new Subject(),
            maintenanceEvents$: new Subject(),
            notifications$: new Subject(),
            connect: vi.fn(),
            joinMission: vi.fn(),
            leaveMission: vi.fn(),
          },
        },
        {
          provide: MissionsApi,
          useValue: {
            get: () => of(activeMission),
            getAssignmentsOverview: () =>
              of({
                missionId: 'mission-1',
                totalRequiredCount: (activeMission.team ?? []).length,
                confirmedCount: (activeMission.team ?? []).filter(
                  (m) => m.responseStatus === 'ACCEPTED',
                ).length,
                allConfirmed: activeMission.allConfirmed ?? false,
                assignments: activeMission.team ?? [],
              }),
            getMissionDetections: () => of([]),
            getMissionMaintenanceTasks: () => of([]),
            getMissionActivities: () => of([]),
            checkIn,
            sendReminder,
            dispatchDraft,
            update,
            getMissionMediaReviewStatuses: () =>
              of({ statuses: new Map(), hasIncompleteRows: false }),
          },
        },
      ],
    });

    fixture = TestBed.createComponent(MissionDetail);
    fixture.detectChanges();
    return {
      host: fixture.nativeElement as HTMLElement,
      component: fixture.componentInstance as unknown as {
        checkInFlight: () => Promise<void>;
        sendReminder: () => void;
        confirmDraftAndNotify: () => void;
      },
      checkIn,
      sendReminder,
      dispatchDraft,
      update,
      toast: TestBed.inject(ToastService),
    };
  };

  it('confirms a draft through POST /dispatch instead of forcing the status with PUT', () => {
    const { component, dispatchDraft, update, sendReminder, toast } = setupPage('Manager', {
      status: 'Draft',
    });

    component.confirmDraftAndNotify();

    expect(dispatchDraft).toHaveBeenCalledWith('mission-1');
    expect(update).not.toHaveBeenCalled();
    // BE tự gửi thông báo MISSION_DISPATCH cho thành viên, FE không gửi nhắc thêm.
    expect(sendReminder).not.toHaveBeenCalled();
    expect(toast.toasts().some((t) => t.type === 'success')).toBe(true);
  });

  it('blocks check-in when Tower 1 lacks GPS coordinates', async () => {
    const { component, checkIn, toast } = setupPage('Inspector', {
      status: 'Confirmed',
      targets: [
        { id: 't1', towerId: 'tw-1', towerCode: 'C1', sequence: 1, inspectionStatus: 'Pending' },
      ],
    });

    await component.checkInFlight();
    expect(checkIn).not.toHaveBeenCalled();
    expect(
      toast
        .toasts()
        .some(
          (t) =>
            t.type === 'error' &&
            t.message === 'Cột điện số 1 chưa có tọa độ GPS, không thể check-in.',
        ),
    ).toBe(true);
  });

  it('blocks check-in when GPS is disabled or denied', async () => {
    Object.defineProperty(navigator, 'geolocation', {
      value: {
        getCurrentPosition: (_ok: PositionCallback, err?: PositionErrorCallback) =>
          err?.({
            code: 1,
            message: 'Denied',
            PERMISSION_DENIED: 1,
            POSITION_UNAVAILABLE: 2,
            TIMEOUT: 3,
          } as GeolocationPositionError),
      },
      configurable: true,
    });

    const { component, checkIn, toast } = setupPage('Inspector', {
      status: 'Confirmed',
      targets: [
        {
          id: 't1',
          towerId: 'tw-1',
          towerCode: 'C1',
          sequence: 1,
          inspectionStatus: 'Pending',
          latitude: 10.7769,
          longitude: 106.7009,
        },
      ],
    });

    await component.checkInFlight();
    expect(checkIn).not.toHaveBeenCalled();
    expect(
      toast
        .toasts()
        .some(
          (t) =>
            t.type === 'error' &&
            t.message === 'Vui lòng bật định vị GPS để check-in tại điểm bay.',
        ),
    ).toBe(true);
  });

  it('blocks check-in beyond the BE checkInRadiusMeters (50m) and allows within it', async () => {
    // ~111m North of 10.7769
    let currentCoords = { latitude: 10.7779, longitude: 106.7009 };
    Object.defineProperty(navigator, 'geolocation', {
      value: {
        getCurrentPosition: (ok: PositionCallback) =>
          ok({
            coords: { ...currentCoords, accuracy: 5 } as GeolocationCoordinates,
            timestamp: Date.now(),
          } as GeolocationPosition),
      },
      configurable: true,
    });

    const { component, checkIn, toast } = setupPage('Inspector', {
      status: 'Confirmed',
      checkInRadiusMeters: 50,
      targets: [
        {
          id: 't1',
          towerId: 'tw-1',
          towerCode: 'C1',
          sequence: 1,
          inspectionStatus: 'Pending',
          latitude: 10.7769,
          longitude: 106.7009,
        },
      ],
    });

    await component.checkInFlight();
    expect(checkIn).not.toHaveBeenCalled();
    expect(
      toast
        .toasts()
        .some(
          (t) =>
            t.type === 'error' && /Cách Cột 1 khoảng \d+m, vượt giới hạn 50m\./.test(t.message),
        ),
    ).toBe(true);

    toast.clear();
    // ~11m North (within 50m)
    currentCoords = { latitude: 10.777, longitude: 106.7009 };
    await component.checkInFlight();
    expect(checkIn).toHaveBeenCalledWith('mission-1', { latitude: 10.777, longitude: 106.7009 });
    expect(
      toast.toasts().some((t) => t.type === 'success' && t.message === 'Check-in thành công.'),
    ).toBe(true);
  });

  it('sends GPS straight to BE when the mission has no checkInRadiusMeters', async () => {
    Object.defineProperty(navigator, 'geolocation', {
      value: {
        getCurrentPosition: (ok: PositionCallback) =>
          ok({
            coords: {
              latitude: 10.7779,
              longitude: 106.7009,
              accuracy: 5,
            } as GeolocationCoordinates,
            timestamp: Date.now(),
          } as GeolocationPosition),
      },
      configurable: true,
    });
    const { component, checkIn } = setupPage('Inspector', {
      status: 'Confirmed',
      targets: [
        {
          id: 't1',
          towerId: 'tw-1',
          towerCode: 'C1',
          sequence: 1,
          inspectionStatus: 'Pending',
          latitude: 10.7769,
          longitude: 106.7009,
        },
      ],
    });
    await component.checkInFlight();
    expect(checkIn).toHaveBeenCalledWith('mission-1', { latitude: 10.7779, longitude: 106.7009 });
  });

  it('reminds all unconfirmed members across 3 roles in PendingAcceptance and Inspectors awaiting check-in in Confirmed', () => {
    const team: MissionAssignment[] = [
      {
        ...assignment('a1', 'u1', 'PENDING'),
        assignmentRole: 'INSPECTOR',
        userFullName: 'Nguyễn Văn Phi',
      },
      {
        ...assignment('a2', 'u2', 'PENDING'),
        assignmentRole: 'ANALYST',
        userFullName: 'Trần Thị Tích',
      },
      {
        ...assignment('a3', 'u3', 'ACCEPTED'),
        assignmentRole: 'TECHNICIAN',
        userFullName: 'Lê Văn Kỹ',
      },
    ];
    const pendingCtx = setupPage('Manager', { status: 'PendingAcceptance', team });
    pendingCtx.component.sendReminder();
    expect(pendingCtx.toast.toasts()[0].message).toBe(
      'Đã gửi nhắc nhở tới Nguyễn Văn Phi, Trần Thị Tích.',
    );

    fixture.destroy();
    TestBed.resetTestingModule();

    const confirmedTeam: MissionAssignment[] = [
      {
        ...assignment('a1', 'u1', 'ACCEPTED'),
        assignmentRole: 'INSPECTOR',
        userFullName: 'Nguyễn Văn Phi',
        checkedInAt: null,
      },
      {
        ...assignment('a2', 'u2', 'ACCEPTED'),
        assignmentRole: 'ANALYST',
        userFullName: 'Trần Thị Tích',
      },
    ];
    const confirmedCtx = setupPage('Manager', {
      status: 'Confirmed',
      allConfirmed: true,
      team: confirmedTeam,
    });
    confirmedCtx.component.sendReminder();
    expect(confirmedCtx.toast.toasts()[0].message).toBe(
      'Đã gửi nhắc nhở check-in tới Nguyễn Văn Phi.',
    );
  });

  it('does not render the removed yellow MF02 linear upload warning alert on upload tab', () => {
    const { host } = setupPage('Inspector', { status: 'PendingAcceptance' }, 'upload');
    expect(host.querySelector('.linear-state-guard-alert')).toBeNull();
    expect(host.textContent).not.toContain('Khóa Nạp Dữ Liệu UAV');
  });

  it('shows Check-in button immediately for Inspector once 3/3 confirmed even if status was PendingAcceptance', () => {
    const team: MissionAssignment[] = [
      { ...assignment('a1', 'user-1', 'ACCEPTED'), assignmentRole: 'INSPECTOR', checkedInAt: null },
      { ...assignment('a2', 'user-2', 'ACCEPTED'), assignmentRole: 'ANALYST' },
      { ...assignment('a3', 'user-3', 'ACCEPTED'), assignmentRole: 'TECHNICIAN' },
    ];
    const { host } = setupPage('Inspector', {
      status: 'PendingAcceptance',
      allConfirmed: true,
      confirmedCount: 3,
      totalRequiredCount: 3,
      team,
    });
    const checkInBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('Check-in tại điểm bay'),
    );
    expect(checkInBtn).toBeTruthy();
  });

  it('renders video detection in drawer with extracted frame image, 2-row GPS, and no <video> scrubber', () => {
    const { host } = setupPage(
      'Inspector',
      {
        status: 'Completed',
        targets: [
          {
            id: 'mt-1',
            towerId: 'tw-1',
            towerCode: 'COT-01',
            sequence: 1,
            inspectionStatus: 'Pending',
          },
        ],
      },
      'results',
    );
    const component = fixture.componentInstance as unknown as {
      jumpToDetection: (d: unknown) => void;
    };
    component.jumpToDetection({
      id: 'det-v1',
      mediaId: 'm-1',
      title: 'Cách điện nứt',
      timestampLabel: '00:45',
      timestampSeconds: 45,
      frameIndex: 1350,
      videoDurationLabel: '00:45',
      status: 'Pending',
      mediaStatus: 'Analyzed',
      categoryCode: 'INSULATOR',
      severityWeight: 3,
      isEmergency: false,
      aiSource: 'Cloud',
      mediaType: 'video',
      sourceUrl: 'https://cdn.example.com/flight.mp4',
      imageUrl: 'https://cdn.example.com/frame-45.jpg',
      cropImageUrl: 'https://cdn.example.com/frame-45.jpg',
      missionId: 'mission-1',
      towerId: 'tw-1',
      tower: 'COT-01',
      gps: '{"lat":20.844912,"lng":106.688084}',
      latitude: 20.844912,
      longitude: 106.688084,
      description: 'Phát hiện từ khung hình video',
      notes: '',
      detectedAt: '',
      validatedAt: '',
    });
    fixture.detectChanges();

    expect(host.querySelector('.review-detail video')).toBeNull();
    expect(host.querySelector('.mission-timeline-track-wrap')).toBeNull();
    expect(host.textContent).toContain('Vĩ độ (Lat)');
    expect(host.textContent).toContain('20.844912');
    expect(host.textContent).toContain('Kinh độ (Lng)');
    expect(host.textContent).toContain('106.688084');
    expect(host.textContent).toContain('Thời điểm trong video');
    expect(host.textContent).toContain('00:45');
  });

  it('hides Check-in button once checked in and leaves only Bắt đầu nhiệm vụ', () => {
    const team: MissionAssignment[] = [
      {
        ...assignment('a1', 'user-1', 'ACCEPTED'),
        assignmentRole: 'INSPECTOR',
        checkedInAt: '2026-12-04T05:00:00Z',
      },
      { ...assignment('a2', 'user-2', 'ACCEPTED'), assignmentRole: 'ANALYST' },
      { ...assignment('a3', 'user-3', 'ACCEPTED'), assignmentRole: 'TECHNICIAN' },
    ];
    const { host } = setupPage('Inspector', {
      status: 'Ready',
      allConfirmed: true,
      confirmedCount: 3,
      totalRequiredCount: 3,
      team,
    });
    const findBtn = (label: string) =>
      Array.from(host.querySelectorAll('button')).find((b) =>
        (b.textContent ?? '').includes(label),
      );
    expect(findBtn('Check-in tại điểm bay')).toBeUndefined();
    expect(findBtn('Bắt đầu nhiệm vụ')).toBeTruthy();
  });

  it('keeps Check-in button for an unchecked Inspector when another active Inspector has already checked in', () => {
    const team: MissionAssignment[] = [
      { ...assignment('a1', 'user-1', 'ACCEPTED'), assignmentRole: 'INSPECTOR' },
      {
        ...assignment('a2', 'user-2', 'ACCEPTED'),
        assignmentRole: 'INSPECTOR',
        checkedInAt: '2026-12-04T16:00:00Z',
      },
      { ...assignment('a3', 'user-3', 'ACCEPTED'), assignmentRole: 'ANALYST' },
      { ...assignment('a4', 'user-4', 'ACCEPTED'), assignmentRole: 'TECHNICIAN' },
    ];
    const { host } = setupPage('Inspector', {
      status: 'Confirmed',
      allConfirmed: true,
      confirmedCount: 4,
      totalRequiredCount: 4,
      targets: [
        {
          id: 't1',
          towerId: 'tw-1',
          towerCode: 'C1',
          sequence: 1,
          inspectionStatus: 'Pending',
          latitude: 10.7769,
          longitude: 106.7009,
        },
      ],
      team,
    });
    const findBtn = (label: string) =>
      Array.from(host.querySelectorAll('button')).find((b) =>
        (b.textContent ?? '').includes(label),
      );

    expect(findBtn('Check-in tại điểm bay')).toBeTruthy();
  });

  it('hides Check-in button permanently after the signed-in Inspector checks in even when reload omits checkedInAt', async () => {
    Object.defineProperty(navigator, 'geolocation', {
      value: {
        getCurrentPosition: (ok: PositionCallback) =>
          ok({
            coords: {
              latitude: 10.777,
              longitude: 106.7009,
              accuracy: 5,
            } as GeolocationCoordinates,
            timestamp: Date.now(),
          } as GeolocationPosition),
      },
      configurable: true,
    });

    const team: MissionAssignment[] = [
      { ...assignment('a1', 'user-1', 'ACCEPTED'), assignmentRole: 'INSPECTOR', checkedInAt: null },
      { ...assignment('a2', 'user-2', 'ACCEPTED'), assignmentRole: 'INSPECTOR', checkedInAt: null },
    ];
    const { host, component, checkIn } = setupPage('Inspector', {
      status: 'Confirmed',
      allConfirmed: true,
      confirmedCount: 2,
      totalRequiredCount: 2,
      checkInRadiusMeters: 50,
      targets: [
        {
          id: 't1',
          towerId: 'tw-1',
          towerCode: 'C1',
          sequence: 1,
          inspectionStatus: 'Pending',
          latitude: 10.7769,
          longitude: 106.7009,
        },
      ],
      team,
    });
    const findBtn = (label: string) =>
      Array.from(host.querySelectorAll('button')).find((b) =>
        (b.textContent ?? '').includes(label),
      );

    expect(findBtn('Check-in tại điểm bay')).toBeTruthy();
    await component.checkInFlight();
    fixture.detectChanges();

    expect(checkIn).toHaveBeenCalledTimes(1);
    expect(findBtn('Check-in tại điểm bay')).toBeUndefined();
  });

  it('locks upload controls while AI is processing and resets Upload tab once analysis completes', () => {
    const { component, host } = setupPage('Inspector', { status: 'InProgress' }, 'upload');
    const findBtn = (label: string) =>
      Array.from(host.querySelectorAll('button')).find((b) =>
        (b.textContent ?? '').includes(label),
      );
    const internal = component as unknown as {
      isAiProcessing: { set: (v: boolean) => void };
      isAiProcessingComplete: { set: (v: boolean) => void };
      processingQueue: { set: (items: unknown[]) => void };
      mediaQueue: { set: (items: unknown[]) => void; (): unknown[] };
      uploadBusy: () => boolean;
      updateAiPipelineFromMedia: () => void;
    };

    internal.mediaQueue.set([
      {
        id: 'm-draft',
        file: new File(['img'], 'tower.jpg', { type: 'image/jpeg' }),
        url: 'data:image/jpeg;base64,',
        thumbnailUrl: '',
        kind: 'image',
        name: 'tower.jpg',
        size: '10 KB',
        resolution: '1920x1080',
        fps: '-',
        duration: '-',
        durationSeconds: 0,
        status: 'Sẵn sàng gửi AI',
        progress: 0,
      },
    ]);
    internal.isAiProcessing.set(true);
    fixture.detectChanges();

    const fileInputs = Array.from(host.querySelectorAll<HTMLInputElement>('input[type="file"]'));
    expect(fileInputs.length).toBeGreaterThan(0);
    expect(fileInputs.every((input) => input.disabled)).toBe(true);
    const submitBtn = findBtn('Đang xử lý AI...');
    expect(submitBtn?.disabled).toBe(true);

    internal.processingQueue.set([
      {
        id: 'm-1',
        file: new File(['img'], 'tower.jpg', { type: 'image/jpeg' }),
        url: 'data:image/jpeg;base64,',
        thumbnailUrl: '',
        kind: 'image',
        name: 'tower.jpg',
        size: '10 KB',
        resolution: '1920x1080',
        fps: '-',
        duration: '-',
        durationSeconds: 0,
        status: 'Đã phân tích',
        progress: 100,
        accepted: true,
        mediaId: 'med-1',
        aiPhase: 'completed',
      },
    ]);
    internal.updateAiPipelineFromMedia();
    fixture.detectChanges();

    expect(internal.mediaQueue().length).toBe(0);
    const unlockedInputs = Array.from(
      host.querySelectorAll<HTMLInputElement>('input[type="file"]'),
    );
    expect(unlockedInputs.every((input) => !input.disabled)).toBe(true);
  });
});
