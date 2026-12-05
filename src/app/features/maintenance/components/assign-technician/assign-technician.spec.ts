import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { MaintenanceTicket } from '../../../../models/maintenance.models';
import { MaintenanceApi } from '../../data-access/maintenance-api';
import { AssignTechnician } from './assign-technician';

const ticket = (overrides: Partial<MaintenanceTicket> = {}): MaintenanceTicket => ({
  id: 't1',
  ticketCode: 'TKT-1',
  anomalyId: 'a1',
  managerId: 'm1',
  status: 'Open',
  priority: 'High',
  description: 'Nứt sứ',
  createdAt: '2026-10-31T00:00:00Z',
  proofs: [],
  materials: [],
  ...overrides,
});

const TECHNICIANS = [
  { id: 'tech1', fullName: 'Nguyễn Văn Thợ (Technician)', email: 'a@x.vn', activeTicketCount: 2 },
  { id: 'tech2', fullName: 'Trần Thị Bảo', email: 'b@x.vn', activeTicketCount: 0 },
];

describe('AssignTechnician', () => {
  let fixture: ComponentFixture<AssignTechnician>;
  let api: { technicians: ReturnType<typeof vi.fn>; assign: ReturnType<typeof vi.fn> };

  const host = () => fixture.nativeElement as HTMLElement;
  const dialog = () => host().querySelector('app-tower-confirm-dialog');
  const select = () => host().querySelector<HTMLSelectElement>('#assign-technician')!;
  const dueInput = () => host().querySelector<HTMLInputElement>('#assign-due-date')!;

  const setup = (data: MaintenanceTicket) => {
    TestBed.configureTestingModule({
      imports: [AssignTechnician],
      providers: [{ provide: MaintenanceApi, useValue: api }],
    });
    fixture = TestBed.createComponent(AssignTechnician);
    fixture.componentRef.setInput('ticket', data);
    fixture.detectChanges();
  };

  const choose = (technicianId: string) => {
    select().value = technicianId;
    select().dispatchEvent(new Event('change'));
    fixture.detectChanges();
  };

  const clickDialogButton = (label: string) => {
    const button = Array.from(dialog()!.querySelectorAll('footer button')).find(
      (b) => b.textContent?.trim() === label,
    );
    (button as HTMLButtonElement).click();
    fixture.detectChanges();
  };

  beforeEach(() => {
    api = {
      technicians: vi.fn().mockReturnValue(of(TECHNICIANS)),
      assign: vi.fn().mockReturnValue(of(ticket({ technicianId: 'tech2' }))),
    };
  });

  it('has no submit button and strips role suffixes from technician names', () => {
    setup(ticket());
    expect(host().querySelector('button[type="submit"]')).toBeNull();
    const labels = Array.from(select().options).map((option) => option.textContent?.trim());
    expect(labels).toContain('Nguyễn Văn Thợ — 2 phiếu chưa đóng');
    expect(labels.join(' ')).not.toContain('(Technician)');
    expect(dueInput().placeholder).toBe('dd/mm/yyyy');
    expect(host().querySelector('input[type="date"]')).not.toBeNull();
  });

  it('asks before assigning an unassigned ticket, then calls assign on confirm', () => {
    setup(ticket());
    choose('tech2');
    expect(dialog()?.textContent).toContain('Giao phiếu bảo trì cho Trần Thị Bảo?');
    expect(api.assign).not.toHaveBeenCalled();

    clickDialogButton('Xác nhận');
    expect(api.assign).toHaveBeenCalledWith('t1', { technicianId: 'tech2', dueDate: undefined });
    expect(dialog()).toBeNull();
  });

  it('asks before changing the technician and restores the old one on Hủy', () => {
    setup(ticket({ technicianId: 'tech1', status: 'Assigned' }));
    choose('tech2');
    expect(dialog()?.textContent).toContain('Đổi kỹ thuật viên phụ trách sang Trần Thị Bảo?');

    clickDialogButton('Hủy');
    expect(api.assign).not.toHaveBeenCalled();
    expect(select().value).toBe('tech1');
    expect(dialog()).toBeNull();
  });

  it('does not open a dialog when the same technician is selected again', () => {
    setup(ticket({ technicianId: 'tech1', status: 'Assigned' }));
    choose('tech1');
    expect(dialog()).toBeNull();
  });

  it('confirms a due date change on an assigned ticket and reverts it on Hủy', () => {
    setup(ticket({ technicianId: 'tech1', status: 'Assigned' }));
    dueInput().value = '31/12/2999';
    dueInput().dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(dialog()?.textContent).toContain('Cập nhật hạn xử lý thành 31/12/2999?');

    clickDialogButton('Hủy');
    expect(api.assign).not.toHaveBeenCalled();
    expect(dueInput().value).toBe('');

    dueInput().value = '31/12/2999';
    dueInput().dispatchEvent(new Event('input'));
    fixture.detectChanges();
    clickDialogButton('Xác nhận');
    expect(api.assign).toHaveBeenCalledWith('t1', { technicianId: 'tech1', dueDate: '2999-12-31' });
  });

  it('rejects a past due date without opening the confirmation', () => {
    setup(ticket({ technicianId: 'tech1', status: 'Assigned' }));
    dueInput().value = '01/01/2000';
    dueInput().dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(dialog()).toBeNull();
    expect(host().textContent).toContain('Hạn xử lý không được ở trong quá khứ.');
  });

  it('filters technicians by tower region, labels mission participants with [Trong nhiệm vụ], and applies count deltas', () => {
    api.technicians.mockReturnValue(
      of([
        {
          id: 'tech-an',
          fullName: 'Nguyễn Nhật An',
          email: 'an@x.vn',
          activeTicketCount: 6,
          regionId: 'reg-hcm',
        },
        {
          id: 'tech-dn',
          fullName: 'Trần Văn Đà Nẵng',
          email: 'dn@x.vn',
          activeTicketCount: 1,
          regionId: 'reg-dn',
        },
      ]),
    );
    TestBed.configureTestingModule({
      imports: [AssignTechnician],
      providers: [{ provide: MaintenanceApi, useValue: api }],
    });
    fixture = TestBed.createComponent(AssignTechnician);
    fixture.componentRef.setInput(
      'ticket',
      ticket({ tower: { id: 'tw1', towerCode: 'HCM-01', regionId: 'reg-hcm' } }),
    );
    fixture.componentRef.setInput('regionId', 'reg-hcm');
    fixture.componentRef.setInput('missionTechnicianIds', ['tech-an']);
    fixture.componentRef.setInput('ticketCountDeltas', new Map([['tech-an', 1]]));
    fixture.detectChanges();

    // Số phiếu và nhãn nhiệm vụ nằm trong lựa chọn của dropdown, không lặp lại thành danh sách bên ngoài.
    const optionLabels = Array.from(host().querySelectorAll('#assign-technician option')).map(
      (option) => option.textContent?.trim() ?? '',
    );
    expect(optionLabels).toContain('Nguyễn Nhật An — 7 phiếu chưa đóng [Trong nhiệm vụ]');
    expect(optionLabels.join(' ')).not.toContain('Trần Văn Đà Nẵng');
    expect(host().querySelector('.mt-tech-workload-list')).toBeNull();
  });

  it('shows the real backend error inside the dialog when assign fails', () => {
    api.assign.mockReturnValue(
      throwError(() => ({ status: 400, error: { message: 'Lỗi thật từ BE.' } })),
    );
    setup(ticket());
    choose('tech2');
    clickDialogButton('Xác nhận');
    expect(dialog()?.textContent).toContain('Lỗi thật từ BE.');
  });
});
