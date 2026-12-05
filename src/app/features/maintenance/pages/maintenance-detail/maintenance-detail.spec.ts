import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { ArrowLeftOutline, CheckCircleOutline, SafetyCertificateOutline, ToolOutline } from '@ant-design/icons-angular/icons';
import { provideNzIcons } from 'ng-zorro-antd/icon';
import { of, Subject, throwError } from 'rxjs';
import { Auth } from '../../../../core/auth/auth';
import { ToastService } from '../../../../core/toast/toast.service';
import { MaintenanceTicket } from '../../../../models/maintenance.models';
import { buildTimeline } from '../../components/ticket-timeline/ticket-timeline';
import { NotificationsRealtime } from '../../../notifications/data-access/notifications-realtime';
import { MaintenanceApi } from '../../data-access/maintenance-api';
import { MaintenanceDetail } from './maintenance-detail';

const proof = { id: 'p1', proofType: 'After', fileUrl: 'https://img/p1.jpg', technicianNotes: 'Đã thay', uploadedAt: '2026-10-31T03:00:00Z' };

const ticket = (overrides: Partial<MaintenanceTicket> = {}): MaintenanceTicket => ({
  id: 't1',
  ticketCode: 'TKT-1',
  anomalyId: 'a1',
  managerId: 'm1',
  status: 'Open',
  priority: 'High',
  description: 'Nứt sứ cách điện',
  createdAt: '2026-10-31T00:00:00Z',
  tower: { id: 'tw1', towerCode: 'T-01' },
  towerId: 'tw1',
  anomaly: { id: 'a1', validationStatus: 'Confirmed', missionId: 'ms1', categoryName: 'Nứt sứ', isEmergencyClass: false, imageUrl: 'https://img/a1.jpg' },
  proofs: [],
  materials: [],
  ...overrides,
});

interface DetailHarness {
  ask(action: 'start' | 'submit' | 'close'): void;
  runAction(): void;
}

describe('MaintenanceDetail', () => {
  let fixture: ComponentFixture<MaintenanceDetail>;
  let api: Record<'get' | 'technicians' | 'assign' | 'updateStatus' | 'close' | 'uploadProof', ReturnType<typeof vi.fn>>;
  const maintenanceEvents$ = new Subject<{ ticketId: string; missionId?: string }>();
  const notifications$ = new Subject<{ referenceType?: string; referenceId?: string; title: string; body: string }>();
  const realtime = {
    connect: vi.fn(),
    joinMaintenance: vi.fn(),
    leaveMaintenance: vi.fn(),
    joinMission: vi.fn(),
    leaveMission: vi.fn(),
    maintenanceEvents$: maintenanceEvents$.asObservable(),
    notifications$: notifications$.asObservable(),
    status$: new Subject().asObservable(),
    disconnect: vi.fn(),
  };

  const setup = async (role: string, data: MaintenanceTicket, userId = 'u1') => {
    api.get.mockReturnValue(of(data));
    TestBed.configureTestingModule({
      imports: [MaintenanceDetail],
      providers: [
        provideRouter([]),
        provideNzIcons([ArrowLeftOutline, CheckCircleOutline, SafetyCertificateOutline, ToolOutline]),
        { provide: MaintenanceApi, useValue: api },
        { provide: Auth, useValue: { user: () => ({ id: userId, role }) } },
        { provide: NotificationsRealtime, useValue: realtime },
      ],
    });
    fixture = TestBed.createComponent(MaintenanceDetail);
    fixture.componentRef.setInput('id', 't1');
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  };

  const element = () => fixture.nativeElement as HTMLElement;
  const text = () => element().textContent ?? '';
  const button = (label: string) =>
    Array.from(element().querySelectorAll('button')).find((candidate) => candidate.textContent?.includes(label)) as HTMLButtonElement | undefined;

  beforeEach(() => {
    api = {
      get: vi.fn(),
      technicians: vi.fn().mockReturnValue(of([{ id: 'tech1', fullName: 'Nguyễn Văn Thợ', email: 't@x.vn', activeTicketCount: 2 }])),
      assign: vi.fn().mockReturnValue(of(ticket({ technicianId: 'tech1' }))),
      updateStatus: vi.fn().mockReturnValue(of(ticket({ status: 'InProgress' }))),
      close: vi.fn().mockReturnValue(of(ticket({ status: 'Closed' }))),
      uploadProof: vi.fn(),
    };
  });

  it('shows ticket info with tower and mission links', async () => {
    await setup('Manager', ticket());
    expect(api.get).toHaveBeenCalledWith('t1');
    expect(text()).toContain('TKT-1');
    expect(text()).toContain('Đang mở');
    const links = Array.from(element().querySelectorAll('a')).map((anchor) => anchor.getAttribute('href'));
    expect(links).toContain('/towers/tw1');
    expect(links).toContain('/missions/ms1');
  });

  it('lets a manager assign an unassigned Open ticket; start is blocked until a technician is assigned', async () => {
    await setup('Manager', ticket());
    expect(api.technicians).toHaveBeenCalled();
    expect(text()).toContain('Giao kỹ thuật viên');
    expect(text()).toContain('Nguyễn Văn Thợ — 2 phiếu chưa đóng');
    expect(button('Bắt đầu sửa chữa')).toBeUndefined();
    expect(text()).not.toContain('Cần giao kỹ thuật viên trước khi bắt đầu sửa chữa.');
    expect(button('Gửi nghiệm thu')).toBeUndefined();
    expect(button('Nghiệm thu & đóng phiếu')).toBeUndefined();
  });

  it('lets the assigned technician start an Open ticket but not assign it', async () => {
    await setup('Technician', ticket({ technicianId: 'u1' }));
    expect(api.technicians).not.toHaveBeenCalled();
    expect(element().querySelector('app-assign-technician')).toBeNull();
    const start = button('Bắt đầu sửa chữa');
    expect(start?.disabled).toBe(false);

    const component = fixture.componentInstance as unknown as DetailHarness;
    component.ask('start');
    component.runAction();
    expect(api.updateStatus).toHaveBeenCalledWith('t1', 'InProgress');
    expect(api.get).toHaveBeenCalledTimes(2);
  });

  it('hides "Gửi nghiệm thu" until proof exists, shows guidance note in actions, and shows proof upload while in progress', async () => {
    await setup('MaintenanceTechnician', ticket({ technicianId: 'u1', status: 'InProgress' }));
    expect(button('Gửi nghiệm thu')).toBeUndefined();
    const actionsSection = element().querySelector('section[aria-labelledby="md-actions-title"]');
    expect(actionsSection?.textContent).toContain('Vui lòng tải lên ít nhất 1 ảnh minh chứng sau sửa chữa để mở nút Gửi nghiệm thu.');
    expect(element().querySelector('app-proof-upload')).not.toBeNull();
    expect(element().querySelector('app-material-form')).toBeNull();
  });

  it('enables "Gửi nghiệm thu" when a proof exists and submits PendingVerification', async () => {
    await setup('Technician', ticket({ technicianId: 'u1', status: 'InProgress', proofs: [proof] }));
    expect(button('Gửi nghiệm thu')?.disabled).toBe(false);
    expect(element().querySelector('.md-gallery img')?.getAttribute('src')).toBe('https://img/p1.jpg');
    const component = fixture.componentInstance as unknown as DetailHarness;
    component.ask('submit');
    component.runAction();
    expect(api.updateStatus).toHaveBeenCalledWith('t1', 'PendingVerification');
  });

  it('denies access to a technician who is not assigned to the ticket (both 200 and 403)', async () => {
    await setup('Technician', ticket({ technicianId: 'someone-else', status: 'InProgress' }));
    expect(text()).toContain('Từ chối quyền truy cập: Phiếu bảo trì này đã được phân công cho kỹ thuật viên khác');
    expect(element().querySelector('a[href="/maintenance"]')).not.toBeNull();
    expect(button('Gửi nghiệm thu')).toBeUndefined();
    expect(element().querySelector('app-proof-upload')).toBeNull();
    expect(element().querySelector('#md-info-title')).toBeNull();
  });

  it('denies access with the reassigned message when BE returns 403 to a technician', async () => {
    api.get.mockReturnValue(throwError(() => ({ status: 403, error: { message: 'Technician is not assigned to this ticket' } })));
    TestBed.configureTestingModule({
      imports: [MaintenanceDetail],
      providers: [
        provideRouter([]),
        provideNzIcons([ArrowLeftOutline]),
        { provide: MaintenanceApi, useValue: api },
        { provide: Auth, useValue: { user: () => ({ id: 'u1', role: 'Technician' }) } },
        { provide: NotificationsRealtime, useValue: realtime },
      ],
    });
    fixture = TestBed.createComponent(MaintenanceDetail);
    fixture.componentRef.setInput('id', 't1');
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(text()).toContain('Từ chối quyền truy cập: Phiếu bảo trì này đã được phân công cho kỹ thuật viên khác');
    expect(element().querySelector('a[href="/maintenance"]')).not.toBeNull();
  });

  it('lets a manager close a ticket awaiting verification', async () => {
    await setup('Manager', ticket({ technicianId: 'tech1', status: 'PendingVerification', proofs: [proof] }));
    expect(button('Nghiệm thu & đóng phiếu')?.disabled).toBe(false);
    const component = fixture.componentInstance as unknown as DetailHarness;
    component.ask('close');
    component.runAction();
    expect(api.close).toHaveBeenCalledWith('t1');
  });

  it('does not offer closing to a technician', async () => {
    await setup('Technician', ticket({ technicianId: 'u1', status: 'PendingVerification', proofs: [proof] }));
    expect(button('Nghiệm thu & đóng phiếu')).toBeUndefined();
  });

  it('hides repair start, proof upload, and submit buttons from Manager and SystemAdmin even if assigned', async () => {
    await setup('Manager', ticket({ technicianId: 'u1', status: 'InProgress', proofs: [proof] }), 'u1');
    expect(button('Bắt đầu sửa chữa')).toBeUndefined();
    expect(button('Gửi nghiệm thu')).toBeUndefined();
    expect(element().querySelector('app-proof-upload')).toBeNull();

    TestBed.resetTestingModule();
    await setup('SystemAdmin', ticket({ technicianId: 'u1', status: 'Open' }), 'u1');
    expect(button('Bắt đầu sửa chữa')).toBeUndefined();
    expect(button('Gửi nghiệm thu')).toBeUndefined();
    expect(element().querySelector('app-proof-upload')).toBeNull();
  });

  it('closes the confirmation modal and shows a single red toast when an action fails', async () => {
    api.updateStatus.mockReturnValue(throwError(() => ({ status: 400, error: { errorCode: 'Cannot submit ticket for verification without repair proof photo', message: 'Cannot submit ticket for verification without repair proof photo' } })));
    await setup('Technician', ticket({ technicianId: 'u1', status: 'InProgress', proofs: [proof] }));
    const component = fixture.componentInstance as unknown as DetailHarness;
    component.ask('submit');
    fixture.detectChanges();
    expect(element().querySelector('app-tower-confirm-dialog')).not.toBeNull();

    component.runAction();
    fixture.detectChanges();

    expect(element().querySelector('app-tower-confirm-dialog')).toBeNull();
    const toasts = TestBed.inject(ToastService).toasts();
    expect(toasts).toHaveLength(1);
    expect(toasts[0].type).toBe('error');
    expect(toasts[0].message).toBe('Cần tải lên ít nhất một ảnh minh chứng sau sửa chữa.');
  });

  it('shows a not-found state for 404', async () => {
    api.get.mockReturnValue(throwError(() => ({ status: 404, error: { message: 'Maintenance ticket not found' } })));
    TestBed.configureTestingModule({
      imports: [MaintenanceDetail],
      providers: [provideRouter([]), provideNzIcons([ArrowLeftOutline]), { provide: MaintenanceApi, useValue: api }, { provide: Auth, useValue: { user: () => ({ id: 'u1', role: 'Manager' }) } }],
    });
    fixture = TestBed.createComponent(MaintenanceDetail);
    fixture.componentRef.setInput('id', 'missing');
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(text()).toContain('Không tìm thấy phiếu bảo trì');
  });

  it('joins the ticket and mission groups, reloads on matching realtime events without F5, and leaves both on destroy', async () => {
    await setup('Manager', ticket());
    expect(realtime.joinMaintenance).toHaveBeenCalledWith('t1');
    expect(realtime.joinMission).toHaveBeenCalledWith('ms1');
    expect(api.get).toHaveBeenCalledTimes(1);

    maintenanceEvents$.next({ ticketId: 'other' });
    expect(api.get).toHaveBeenCalledTimes(1);
    maintenanceEvents$.next({ ticketId: 'T1' });
    expect(api.get).toHaveBeenCalledTimes(2);
    maintenanceEvents$.next({ ticketId: '', missionId: 'ms1' });
    expect(api.get).toHaveBeenCalledTimes(3);

    notifications$.next({ referenceType: 'MaintenanceTicket', referenceId: 't1', title: 'Phiếu', body: 'Cập nhật' });
    expect(api.get).toHaveBeenCalledTimes(4);
    notifications$.next({ referenceType: 'Mission', referenceId: 't1', title: 'Nhiệm vụ', body: 'Cập nhật' });
    expect(api.get).toHaveBeenCalledTimes(4);

    fixture.destroy();
    expect(realtime.leaveMaintenance).toHaveBeenCalledWith('t1');
    expect(realtime.leaveMission).toHaveBeenCalledWith('ms1');
  });

  it('blocks evidence upload and submit until repair has started (Open/Assigned), allows them when InProgress', async () => {
    await setup('Technician', ticket({ technicianId: 'u1', status: 'Assigned', proofs: [proof] }));
    expect(button('Gửi nghiệm thu')).toBeUndefined();
    expect(element().querySelector('app-proof-upload')).toBeNull();
    TestBed.resetTestingModule();
    await setup('Technician', ticket({ technicianId: 'u1', status: 'InProgress', proofs: [proof] }));
    expect(button('Gửi nghiệm thu')).toBeDefined();
    expect(element().querySelector('app-proof-upload')).not.toBeNull();
  });
});

describe('buildTimeline', () => {
  it('marks done steps and the current step', () => {
    const steps = buildTimeline(ticket({ technicianId: 'u1', status: 'InProgress', startedAt: '2026-10-31T02:00:00Z' }));
    expect(steps.map((step) => step.state)).toEqual(['done', 'done', 'done', 'current', 'pending']);
  });

  it('points at assignment for an unassigned Open ticket', () => {
    expect(buildTimeline(ticket()).map((step) => step.state)).toEqual(['done', 'current', 'pending', 'pending', 'pending']);
  });

  it('completes every step for a closed ticket', () => {
    const steps = buildTimeline(ticket({ technicianId: 'u1', status: 'Closed', resolvedAt: '2026-11-01T00:00:00Z' }));
    expect(steps.every((step) => step.state === 'done')).toBe(true);
  });
});
