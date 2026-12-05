import { HttpEventType, provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { environment } from '../../../../environments/environment';
import {
  DraftMission,
  Mission,
  MissionMediaReviewSnapshot,
  UpdateDraftMissionRequest,
} from '../../../models/missions.models';
import { MissionsApi, trustedMediaUrl } from './missions-api';

describe('MissionsApi', () => {
  let api: MissionsApi;
  let http: HttpTestingController;
  const base = `${environment.apiBaseUrl}/missions`;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    api = TestBed.inject(MissionsApi);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  it('parses mission details with tower targets, team and normalized enums', () => {
    const received: Mission[] = [];
    api.get('m1').subscribe((value) => received.push(value));
    http.expectOne(`${base}/m1`).flush({
      success: true,
      data: {
        id: 'm1',
        missionCode: 'MS-1',
        title: 'Kiểm tra',
        status: 'PendingAcceptance',
        priority: 'High',
        objective: 'IncidentFollowUp',
        targets: [
          {
            towerId: 't1',
            towerCode: 'HP-001',
            sequence: 1,
            inspectionStatus: 'Pending',
            latitude: 20.8,
            longitude: 106.6,
          },
        ],
        team: [
          {
            id: 'a1',
            userId: 'u1',
            userName: 'Inspector A',
            assignmentRole: 'INSPECTOR',
            status: 'Active',
            responseStatus: 'Accepted',
          },
          {
            id: 'a2',
            userId: 'u2',
            userName: 'Analyst B',
            assignmentRole: 'ANALYST',
            status: 'Active',
            responseStatus: 'Pending',
          },
        ],
      },
    });
    const mission = received[0];
    expect(mission.targets[0]).toEqual(
      expect.objectContaining({
        towerId: 't1',
        towerCode: 'HP-001',
        sequence: 1,
        latitude: 20.8,
        longitude: 106.6,
      }),
    );
    expect(mission.status).toBe('PendingAcceptance');
    expect(mission.priority).toBe('HIGH');
    expect(mission.objective).toBe('INCIDENT_FOLLOW_UP');
    expect(mission.confirmedCount).toBe(1);
    expect(mission.totalRequiredCount).toBe(2);
  });

  it('reads pagination metadata from the list response', () => {
    let total = 0;
    let pages = 0;
    api.list({ page: 1, pageSize: 10 }).subscribe((page) => {
      total = page.totalCount;
      pages = page.totalPages;
    });
    const req = http.expectOne((r) => r.url === base);
    expect(req.request.params.get('page')).toBe('1');
    req.flush({
      data: {
        items: [{ id: 'm1' }],
        pagination: { page: 1, pageSize: 10, totalItems: 25, totalPages: 3 },
      },
    });
    expect(total).toBe(25);
    expect(pages).toBe(3);
  });

  it('loads the inspector mission collection from the assignment-scoped endpoint', () => {
    let ids: string[] = [];
    api.my().subscribe((missions) => (ids = missions.map((mission) => mission.id)));
    http
      .expectOne(`${base}/my`)
      .flush({ data: [{ id: 'assigned-1', title: 'Assigned mission', status: 'Assigned' }] });
    expect(ids).toEqual(['assigned-1']);
  });

  it('uploads media with an optional towerId', () => {
    const file = new File(['x'], 'frame.jpg', { type: 'image/jpeg' });
    let uploadedMediaId: string | undefined;
    api
      .uploadMedia('m1', file, { towerId: 't1', capturedAt: '2026-10-30T00:00:00Z' })
      .subscribe((event) => {
        if (event.type === HttpEventType.Response) uploadedMediaId = event.body?.mediaId;
      });
    const req = http.expectOne(`${base}/m1/media`);
    const body = req.request.body as FormData;
    expect(body.get('towerId')).toBe('t1');
    expect(body.has('assetId')).toBe(false);
    expect(body.get('capturedAt')).toBe('2026-10-30T00:00:00Z');
    req.flush({ data: { mediaId: 'md1' } });
    expect(uploadedMediaId).toBe('md1');
  });

  it('omits towerId for corridor videos', () => {
    const file = new File(['x'], 'corridor.mp4', { type: 'video/mp4' });
    api.uploadMedia('m1', file).subscribe();
    const req = http.expectOne(`${base}/m1/media`);
    expect((req.request.body as FormData).has('towerId')).toBe(false);
    req.flush({ data: {} });
  });

  it('hides machine evaluations from review notes while keeping notes written by a reviewer', () => {
    const notes: (string | null | undefined)[] = [];
    api
      .getMissionDetections('m1')
      .subscribe((items) => notes.push(...items.map((item) => item.reviewNotes)));
    http.expectOne(`${base}/m1/detections`).flush({
      data: [
        { id: 'd1', reviewNotes: ' AI evaluation: severity=Medium, score=50.' },
        { id: 'd2', reviewNotes: 'Cần kiểm tra lại từ hiện trường.' },
      ],
    });
    expect(notes).toEqual([null, 'Cần kiểm tra lại từ hiện trường.']);
  });

  it('reads persisted media lifecycle statuses without adding a default for missing data', () => {
    let snapshot: MissionMediaReviewSnapshot | undefined;
    api.getMissionMediaReviewStatuses('m1').subscribe((value) => {
      snapshot = value;
    });
    http.expectOne(`${environment.apiBaseUrl}/inspections/mission/m1`).flush({
      data: [
        { id: 'md1', validationStatus: 'Pending' },
        { id: 'md2', validationStatus: 'PendingReview' },
        { id: 'md3' },
      ],
    });
    expect(snapshot?.statuses).toEqual(
      new Map([
        ['md1', 'pending'],
        ['md2', 'pendingreview'],
      ]),
    );
    expect(snapshot?.hasIncompleteRows).toBe(true);
    // Thiếu loại tệp, URL, thời gian: để null, không tự điền.
    expect(snapshot?.files.map((file) => file.id)).toEqual(['md1', 'md2']);
    expect(snapshot?.files[0]).toEqual({
      id: 'md1',
      kind: null,
      fileUrl: null,
      validationStatus: 'pending',
      capturedAt: null,
      createdAt: null,
      detectedCount: 0,
    });
  });

  it('lists saved mission media newest first with kind, same-origin URL and defect count', () => {
    let snapshot: MissionMediaReviewSnapshot | undefined;
    api.getMissionMediaReviewStatuses('m1').subscribe((value) => (snapshot = value));
    http.expectOne(`${environment.apiBaseUrl}/inspections/mission/m1`).flush({
      success: true,
      data: [
        {
          id: 'old',
          mediaType: 'Image',
          fileUrl: '/images/old.jpg',
          validationStatus: 'Confirmed',
          capturedAt: '2026-12-05T01:00:00Z',
          createdAt: '2026-12-05T01:05:00Z',
          detectedAnomalies: [{ id: 'a1' }, { id: 'a2' }],
        },
        {
          id: 'new',
          mediaType: 'Video',
          fileUrl: 'https://cdn.example.com/bucket/new.mp4',
          validationStatus: 'Pending',
          capturedAt: '2026-12-05T02:00:00Z',
          createdAt: '2026-12-05T02:05:00Z',
          detectedAnomalies: [],
        },
      ],
    });

    expect(snapshot?.files).toEqual([
      {
        id: 'new',
        kind: 'video',
        // URL khác origin bị bỏ: không tải media khảo sát từ nguồn ngoài.
        fileUrl: null,
        validationStatus: 'pending',
        capturedAt: '2026-12-05T02:00:00Z',
        createdAt: '2026-12-05T02:05:00Z',
        detectedCount: 0,
      },
      {
        id: 'old',
        kind: 'image',
        fileUrl: '/images/old.jpg',
        validationStatus: 'confirmed',
        capturedAt: '2026-12-05T01:00:00Z',
        createdAt: '2026-12-05T01:05:00Z',
        detectedCount: 2,
      },
    ]);
  });

  it('accepts media URLs only from the page, the API or the configured media storage', () => {
    const storage = ['http://116.118.3.58:9000'];
    expect(trustedMediaUrl('/images/a.jpg', storage)).toBe('/images/a.jpg');
    expect(trustedMediaUrl(`${location.origin}/images/a.jpg`, storage)).toBe(
      `${location.origin}/images/a.jpg`,
    );
    expect(trustedMediaUrl('http://116.118.3.58:9000/uav-media/a.mp4', storage)).toBe(
      'http://116.118.3.58:9000/uav-media/a.mp4',
    );
    // Cùng host nhưng khác cổng là origin khác: không tin.
    expect(trustedMediaUrl('http://116.118.3.58:9001/uav-media/a.mp4', storage)).toBeNull();
    expect(trustedMediaUrl('//evil.example.com/a.jpg', storage)).toBeNull();
    expect(trustedMediaUrl('https://other.example.com/a.jpg', storage)).toBeNull();
    expect(trustedMediaUrl('blob:https://other.example.com/x', storage)).toBeNull();
    expect(trustedMediaUrl('javascript:alert(1)', storage)).toBeNull();
    expect(trustedMediaUrl('   ', storage)).toBeNull();
    expect(trustedMediaUrl(null, storage)).toBeNull();
  });

  it('confirms mission towers with the towers endpoint', () => {
    api
      .confirmTowers('m1', { boundaryWkt: 'POLYGON((0 0,1 0,1 1,0 0))', towerIds: ['t1', 't2'] })
      .subscribe();
    const req = http.expectOne(`${base}/m1/towers`);
    expect(req.request.method).toBe('PUT');
    expect(req.request.body.towerIds).toEqual(['t1', 't2']);
    req.flush({ success: true });
  });

  it('submits incidents as JSON without attachments', () => {
    api
      .submitIncidentReport('m1', {
        incidentType: 'Collision',
        severity: 'High',
        description: 'Va quẹt cành cây',
        towerId: 't1',
      })
      .subscribe();
    const req = http.expectOne(`${base}/m1/incidents`);
    expect(req.request.body).toEqual({
      incidentType: 'Collision',
      severity: 'High',
      description: 'Va quẹt cành cây',
      towerId: 't1',
    });
    req.flush({ data: { id: 'i1' } });
  });

  it('accepts an assignment without legacy fallbacks and reloads the mission', () => {
    api.acceptAssignment('m1').subscribe();
    const accept = http.expectOne(`${base}/m1/assignments/accept`);
    expect(accept.request.body).toEqual({});
    accept.flush({ success: true });
    http.expectOne(`${base}/m1`).flush({ data: { id: 'm1' } });
  });

  it('sends the target assignment when SystemAdmin accepts as superuser', () => {
    api.acceptAssignment('m1', 'assignment-2').subscribe();
    const accept = http.expectOne(`${base}/m1/assignments/accept`);
    expect(accept.request.body).toEqual({ assignmentId: 'assignment-2' });
    accept.flush({ success: true });
    http.expectOne(`${base}/m1`).flush({ data: { id: 'm1' } });
  });

  it('reads the UAV code, serial and paired flight controller UID as MQTT telemetry ids', () => {
    let ids: string[] | undefined;
    api.getDroneTelemetryIds('drone-1').subscribe((value) => (ids = value));
    http.expectOne(`${environment.apiBaseUrl}/drones/drone-1`).flush({
      success: true,
      data: {
        id: 'drone-1',
        code: 'UAV-KCNC-01',
        serialNumber: 'uav-kcnc-01',
        activeFlightController: { flightControllerUid: 'FC-123' },
      },
    });

    // Serial trùng mã UAV (khác hoa thường) chỉ giữ một lần.
    expect(ids).toEqual(['UAV-KCNC-01', 'FC-123']);
  });

  it('returns no telemetry ids when the UAV profile has no identifiers', () => {
    let ids: string[] | undefined;
    api.getDroneTelemetryIds('drone-2').subscribe((value) => (ids = value));
    http.expectOne(`${environment.apiBaseUrl}/drones/drone-2`).flush({
      data: { id: 'drone-2', code: '', serialNumber: null, activeFlightController: null },
    });

    expect(ids).toEqual([]);
  });

  it('reads a saved draft from GET /missions/{id}/draft without inventing missing values', () => {
    let loaded: DraftMission | undefined;
    api.getDraft('m1').subscribe((value) => (loaded = value));
    http.expectOne(`${base}/m1/draft`).flush({
      success: true,
      data: {
        missionId: 'm1',
        missionCode: 'MS-1',
        assessmentId: 'a1',
        title: 'Nháp tuyến A',
        description: null,
        personnel: [{ userId: 'u1', role: 'Inspector', isRequired: true }],
        droneIds: ['d1'],
        priority: 'High',
        objective: 'PeriodicInspection',
        priorityDefects: ['Insulator'],
        emergencyReason: null,
        isImmediate: false,
        confirmationDeadline: null,
        managerInstructions: null,
      },
    });
    expect(loaded).toEqual({
      missionId: 'm1',
      missionCode: 'MS-1',
      assessmentId: 'a1',
      title: 'Nháp tuyến A',
      description: null,
      personnel: [{ userId: 'u1', role: 'INSPECTOR', isRequired: true }],
      droneIds: ['d1'],
      priority: 'HIGH',
      objective: 'PERIODIC_INSPECTION',
      priorityDefects: ['Insulator'],
      emergencyReason: null,
      isImmediate: false,
      confirmationDeadline: null,
      managerInstructions: null,
    });
  });

  it('saves a draft with PUT /missions/{id}/draft', () => {
    const body: UpdateDraftMissionRequest = {
      title: 'Nháp tuyến A',
      personnel: [{ userId: 'u1', role: 'INSPECTOR', isRequired: true }],
      droneIds: ['d1'],
      priority: 'NORMAL',
      objective: 'PERIODIC_INSPECTION',
      isImmediate: false,
    };
    api.updateDraft('m1', body).subscribe();
    const req = http.expectOne(`${base}/m1/draft`);
    expect(req.request.method).toBe('PUT');
    expect(req.request.body).toEqual(body);
    req.flush({ success: true, data: { missionId: 'm1', assessmentId: 'a1' } });
  });

  it('dispatches a draft with POST /missions/{id}/dispatch and reloads the mission', () => {
    let loaded: Mission | undefined;
    api.dispatchDraft('m1', '2099-01-01T00:00:00.000Z').subscribe((value) => (loaded = value));
    const dispatch = http.expectOne(`${base}/m1/dispatch`);
    expect(dispatch.request.method).toBe('POST');
    expect(dispatch.request.body).toEqual({ confirmationDeadline: '2099-01-01T00:00:00.000Z' });
    dispatch.flush({ success: true, data: { id: 'm1', status: 'PendingAcceptance' } });
    http.expectOne(`${base}/m1`).flush({ data: { id: 'm1', status: 'PendingAcceptance' } });
    expect(loaded?.status).toBe('PendingAcceptance');
  });

  it('prefers fullName fields over email addresses for mission assignee and creator', () => {
    let loaded: Mission | undefined;
    api.get('m-names').subscribe((value) => (loaded = value));
    http.expectOne(`${base}/m-names`).flush({
      success: true,
      data: {
        id: 'm-names',
        missionCode: 'MS-099',
        title: 'Kiểm tra fullName',
        status: 'InProgress',
        inspectorFullName: 'Trần Bình An',
        assignedToEmail: 'an.tran@evn.vn',
        createdByFullName: 'Nguyễn Nhật An',
        managerEmail: 'an.nguyen@evn.vn',
      },
    });

    expect(loaded?.assignedToFullName).toBe('Trần Bình An');
    expect(loaded?.assignedToUsername).toBe('Trần Bình An');
    expect(loaded?.createdByFullName).toBe('Nguyễn Nhật An');
    expect(loaded?.managerUsername).toBe('Nguyễn Nhật An');
  });
});
