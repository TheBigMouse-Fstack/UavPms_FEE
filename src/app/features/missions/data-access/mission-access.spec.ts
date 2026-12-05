import { Mission, MissionAssignment } from '../../../models/missions.models';
import {
  acceptanceState,
  activitySenderKind,
  activitySenderRole,
  assignmentRoleLabel,
  canCheckInMission,
  canManageMission,
  canPostponeWholeMission,
  canOpenMaintenanceTicket,
  canOpenPreMissionAssessment,
  canOperateFlight,
  canReviewDetections,
  canUploadMissionMedia,
  canViewAllMissions,
  defaultMissionTab,
  findMyAssignment,
  hasUserCheckedIn,
  maintenanceStatusLabel,
  missionPriorityLabel,
  missionRowLink,
  missionStartBlocker,
  checkInRadiusOf,
  earliestStartAt,
  pendingRequiredMembers,
  towerInspectionStatusLabel,
  userDirectorySource,
} from './mission-access';

const assignment = (overrides: Partial<MissionAssignment> = {}): MissionAssignment => ({
  id: 'a1',
  userId: 'u-me',
  userName: 'Me',
  assignmentRole: 'INSPECTOR',
  status: 'Active',
  responseStatus: 'PENDING',
  ...overrides,
});

const mission = (overrides: Partial<Mission> = {}): Mission =>
  ({
    id: 'm1',
    missionCode: 'MS-1',
    title: 'Mission',
    routeData: '',
    assignedToUserId: '',
    assignedToUsername: '',
    droneCode: '',
    status: 'PendingAcceptance',
    description: '',
    managerId: 'mgr',
    managerUsername: '',
    createdAt: '',
    updatedAt: null,
    targets: [],
    team: [assignment()],
    ...overrides,
  }) as Mission;

describe('mission access rules', () => {
  describe('list tab visibility', () => {
    it('shows "all missions" only to SystemAdmin and Manager', () => {
      expect(canViewAllMissions('SystemAdmin')).toBe(true);
      expect(canViewAllMissions('Manager')).toBe(true);
      expect(canViewAllMissions('Analyst')).toBe(false);
      expect(canViewAllMissions('Inspector')).toBe(false);
      expect(canViewAllMissions('Pilot')).toBe(false);
      expect(canViewAllMissions('Technician')).toBe(false);
      expect(canViewAllMissions('MaintenanceTechnician')).toBe(false);
    });
  });

  describe('row target', () => {
    it('opens the dashboard for managers', () => {
      expect(missionRowLink(mission(), 'Manager', 'u-mgr')).toEqual({ commands: ['/missions', 'm1'] });
    });

    it('opens the acceptance page while the field user still has to answer', () => {
      expect(missionRowLink(mission(), 'Inspector', 'u-me')).toEqual({ commands: ['/missions', 'm1', 'inspector'] });
      const postponed = mission({ status: 'Postponed', team: [assignment({ responseStatus: 'POSTPONED' })] });
      expect(missionRowLink(postponed, 'Technician', 'u-me').commands).toEqual(['/missions', 'm1', 'inspector']);
    });

    it('opens the dashboard once accepted or once the mission has started', () => {
      const accepted = mission({ team: [assignment({ responseStatus: 'ACCEPTED' })] });
      expect(missionRowLink(accepted, 'Inspector', 'u-me')).toEqual({ commands: ['/missions', 'm1'] });
      const started = mission({ status: 'InProgress' });
      expect(missionRowLink(started, 'Inspector', 'u-me')).toEqual({ commands: ['/missions', 'm1'] });
    });

    it('opens the dashboard when the user has no assignment', () => {
      expect(missionRowLink(mission(), 'Inspector', 'someone-else')).toEqual({ commands: ['/missions', 'm1'] });
    });

    it('sends an assigned Analyst to the acceptance page while they still have to answer', () => {
      expect(missionRowLink(mission(), 'Analyst', 'u-me').commands).toEqual(['/missions', 'm1', 'inspector']);
    });
  });

  describe('command console gating', () => {
    it('limits dispatch commands to managers', () => {
      expect(canManageMission('Manager')).toBe(true);
      expect(canManageMission('SystemAdmin')).toBe(true);
      expect(canManageMission('Inspector')).toBe(false);
      expect(canManageMission('Analyst')).toBe(false);
      expect(canManageMission('Technician')).toBe(false);
    });

    it('allows flight ops for flight crew and media uploads for flight crew plus Analyst', () => {
      for (const role of ['Manager', 'SystemAdmin', 'Inspector', 'Pilot']) {
        expect(canOperateFlight(role)).toBe(true);
        expect(canUploadMissionMedia(role)).toBe(true);
      }
      expect(canOperateFlight('Analyst')).toBe(false);
      expect(canUploadMissionMedia('Analyst')).toBe(true);
      for (const role of ['Technician', 'MaintenanceTechnician']) {
        expect(canOperateFlight(role)).toBe(false);
        expect(canUploadMissionMedia(role)).toBe(false);
      }
    });

    it('limits detection decisions to SystemAdmin and analysts', () => {
      expect(canReviewDetections('Analyst')).toBe(true);
      expect(canReviewDetections('SystemAdmin')).toBe(true);
      expect(canReviewDetections('Manager')).toBe(false);
      expect(canReviewDetections('Inspector')).toBe(false);
      expect(canReviewDetections('Technician')).toBe(false);
    });

    it('hides the pre-mission link for analysts and opens maintenance links to every operational role', () => {
      expect(canOpenPreMissionAssessment('Analyst')).toBe(false);
      expect(canOpenPreMissionAssessment('Technician')).toBe(true);
      expect(canOpenMaintenanceTicket('MaintenanceTechnician')).toBe(true);
      expect(canOpenMaintenanceTicket('Inspector')).toBe(true);
      expect(canOpenMaintenanceTicket('Analyst')).toBe(true);
    });

    it('only loads the user directory for roles that may read it', () => {
      expect(userDirectorySource('SystemAdmin')).toBe('all');
      expect(userDirectorySource('Manager')).toBe('assignable');
      expect(userDirectorySource('Inspector')).toBe('none');
      expect(userDirectorySource('Analyst')).toBe('none');
    });
  });

  describe('acceptance state', () => {
    it('is "none" without an assignment', () => {
      expect(acceptanceState(mission({ team: [] }), null)).toBe('none');
    });

    it('allows answering only before execution', () => {
      const m = mission();
      expect(acceptanceState(m, findMyAssignment(m, 'u-me'))).toBe('awaiting');
      const done = mission({ status: 'Completed' });
      expect(acceptanceState(done, findMyAssignment(done, 'u-me'))).toBe('closed');
      const flying = mission({ status: 'InProgress' });
      expect(acceptanceState(flying, findMyAssignment(flying, 'u-me'))).toBe('closed');
    });

    it('shows its own banner when postponed, accepted or suspended', () => {
      const postponed = mission({ status: 'Postponed', team: [assignment({ responseStatus: 'POSTPONED' })] });
      expect(acceptanceState(postponed, findMyAssignment(postponed, 'u-me'))).toBe('postponed');
      const accepted = mission({ status: 'Assigned', team: [assignment({ responseStatus: 'ACCEPTED' })] });
      expect(acceptanceState(accepted, findMyAssignment(accepted, 'u-me'))).toBe('accepted');
      const suspended = mission({ status: 'Suspended' });
      expect(acceptanceState(suspended, findMyAssignment(suspended, 'u-me'))).toBe('suspended');
    });

    it('ignores replaced assignments', () => {
      const m = mission({ team: [assignment({ responseStatus: 'REPLACED' })] });
      expect(findMyAssignment(m, 'u-me')).toBeNull();
    });
  });

  describe('default tab', () => {
    it('picks a tab per role', () => {
      expect(defaultMissionTab('Analyst', 'Completed')).toBe('results');
      expect(defaultMissionTab('Technician', 'Completed')).toBe('maintenance');
      expect(defaultMissionTab('Inspector', 'Assigned')).toBe('overview');
      expect(defaultMissionTab('Inspector', 'InProgress')).toBe('upload');
      expect(defaultMissionTab('Manager', 'InProgress')).toBe('overview');
    });
  });

  describe('activity roles and labels', () => {
    it('sends the real role', () => {
      expect(activitySenderRole('Manager', null)).toBe('MANAGER');
      expect(activitySenderRole('Analyst', null)).toBe('ANALYST');
      expect(activitySenderRole('MaintenanceTechnician', null)).toBe('TECHNICIAN');
      expect(activitySenderRole('Inspector', assignment({ assignmentRole: 'PILOT' }))).toBe('PILOT');
    });

    it('maps analyst and technician senders instead of "system"', () => {
      expect(activitySenderKind('ANALYST')).toBe('ANALYST');
      expect(activitySenderKind('TECHNICIAN')).toBe('TECHNICIAN');
      expect(activitySenderKind('SYSTEM')).toBe('SYSTEM');
      expect(activitySenderKind(undefined)).toBe('SYSTEM');
    });

    it('translates enums', () => {
      expect(assignmentRoleLabel('INSPECTOR')).toBe('Phi công');
      expect(missionPriorityLabel('EMERGENCY')).toBe('Khẩn cấp');
      expect(towerInspectionStatusLabel('Inspected')).toBe('Đã kiểm tra');
      expect(maintenanceStatusLabel('Open')).toBe('Đang mở');
      expect(maintenanceStatusLabel('Pending')).toBe('Chờ duyệt');
      expect(maintenanceStatusLabel('InProgress')).toBe('Đang thực hiện');
      expect(maintenanceStatusLabel('PendingVerification')).toBe('Chờ xác minh');
      expect(maintenanceStatusLabel('Closed')).toBe('Đã đóng');
    });
  });

  describe('MF02 lifecycle rules', () => {
    it('lets members answer in PendingAcceptance/Assigned/Preparing/Ready only (409 INVALID_MISSION_STATE otherwise)', () => {
      for (const status of ['PendingAcceptance', 'Assigned', 'Preparing', 'Ready'] as const) {
        const m = mission({ status });
        expect(acceptanceState(m, findMyAssignment(m, 'u-me')), status).toBe('awaiting');
      }
      for (const status of ['Draft', 'Postponed'] as const) {
        const m = mission({ status });
        expect(acceptanceState(m, findMyAssignment(m, 'u-me')), status).toBe('closed');
      }
    });

    it('keeps the whole-mission postpone for managers; members postpone their own assignment', () => {
      expect(canPostponeWholeMission('Manager')).toBe(true);
      expect(canPostponeWholeMission('SystemAdmin')).toBe(true);
      expect(canPostponeWholeMission('Inspector')).toBe(false);
    });

    it('blocks the start while a required member has not accepted', () => {
      const m = mission({
        status: 'Assigned',
        droneId: 'd1',
        plannedStart: new Date(Date.now() + 30 * 60_000).toISOString(),
        team: [
          assignment({ id: 'a1', responseStatus: 'ACCEPTED' }),
          assignment({ id: 'a2', userId: 'u-2', responseStatus: 'PENDING', isRequired: true }),
          assignment({ id: 'a3', userId: 'u-3', responseStatus: 'PENDING', isRequired: false }),
        ],
      });
      expect(pendingRequiredMembers(m).map((a) => a.id)).toEqual(['a2']);
      expect(missionStartBlocker(m, Date.now())).toContain('1 thành viên bắt buộc');
    });

    it('blocks the start earlier than the BE startToleranceMinutes and allows it inside the window', () => {
      const plannedStart = new Date('2099-01-01T10:00:00Z');
      const m = mission({
        status: 'Ready',
        droneId: 'd1',
        plannedStart: plannedStart.toISOString(),
        startToleranceMinutes: 120,
        team: [assignment({ responseStatus: 'ACCEPTED' })],
      });
      expect(missionStartBlocker(m, plannedStart.getTime() - 3 * 3_600_000)).toContain('Chưa đến khung giờ bay');
      expect(missionStartBlocker(m, plannedStart.getTime() - 90 * 60_000)).toBeNull();
    });

    it('does not block on the FE when BE has not returned startToleranceMinutes', () => {
      const plannedStart = new Date('2099-01-01T10:00:00Z');
      const m = mission({
        status: 'Ready',
        droneId: 'd1',
        plannedStart: plannedStart.toISOString(),
        team: [assignment({ responseStatus: 'ACCEPTED' })],
      });
      expect(earliestStartAt(m)).toBeNull();
      expect(missionStartBlocker(m, plannedStart.getTime() - 10 * 3_600_000)).toBeNull();
    });

    it('returns a check-in radius only when BE sends a positive value', () => {
      expect(checkInRadiusOf(mission())).toBeNull();
      expect(checkInRadiusOf(mission({ checkInRadiusMeters: 0 }))).toBeNull();
      expect(checkInRadiusOf(mission({ checkInRadiusMeters: 80 }))).toBe(80);
    });

    it('blocks the start without a UAV or outside the startable states', () => {
      const noDrone = mission({ status: 'Assigned', team: [assignment({ responseStatus: 'ACCEPTED' })] });
      expect(missionStartBlocker(noDrone, Date.now())).toContain('chưa có UAV');
      expect(missionStartBlocker(mission({ status: 'PendingAcceptance', droneId: 'd1' }), Date.now())).toContain('trạng thái');
    });

    it('hides check-in only for the inspector who already checked in until mission reaches Ready', () => {
      const beforeCheckIn = mission({
        status: 'Confirmed',
        team: [
          assignment({ id: 'a1', userId: 'u-ins-1', assignmentRole: 'INSPECTOR', responseStatus: 'ACCEPTED' }),
          assignment({ id: 'a2', userId: 'u-ins-2', assignmentRole: 'INSPECTOR', responseStatus: 'ACCEPTED' }),
        ],
      });
      expect(hasUserCheckedIn(beforeCheckIn, 'u-ins-1')).toBe(false);
      expect(canCheckInMission(beforeCheckIn, 'Inspector', 'u-ins-1')).toBe(true);
      expect(canCheckInMission(beforeCheckIn, 'Inspector', 'u-ins-2')).toBe(true);

      const secondCheckedIn = mission({
        status: 'Confirmed',
        team: [
          assignment({ id: 'a1', userId: 'u-ins-1', assignmentRole: 'INSPECTOR', responseStatus: 'ACCEPTED' }),
          assignment({
            id: 'a2',
            userId: 'u-ins-2',
            assignmentRole: 'INSPECTOR',
            responseStatus: 'ACCEPTED',
            checkedInAt: '2026-12-04T16:00:00Z',
          }),
        ],
      });
      expect(hasUserCheckedIn(secondCheckedIn, 'u-ins-2')).toBe(true);
      expect(canCheckInMission(secondCheckedIn, 'Inspector', 'u-ins-2')).toBe(false);
      expect(hasUserCheckedIn(secondCheckedIn, 'u-ins-1')).toBe(false);
      expect(canCheckInMission(secondCheckedIn, 'Inspector', 'u-ins-1')).toBe(true);

      const readyMission = mission({ ...secondCheckedIn, status: 'Ready' });
      expect(hasUserCheckedIn(readyMission, 'u-ins-1')).toBe(true);
      expect(canCheckInMission(readyMission, 'Inspector', 'u-ins-1')).toBe(false);
      expect(canCheckInMission(readyMission, 'Inspector', 'u-ins-2')).toBe(false);
    });
  });
});
