import { HttpErrorResponse } from '@angular/common/http';
import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';
import { Auth } from '../../../../core/auth/auth';
import { ToastService } from '../../../../core/toast/toast.service';
import { AuthUser } from '../../../../models/auth.models';
import { TrustedDevice, UserRecord } from '../../../../models/users.models';
import { UsersApi } from '../../data-access/users-api';
import { UserManagement } from './user-management';

const adminUser: AuthUser = {
  id: 'admin-1',
  email: 'admin@evn.vn',
  fullName: 'Quản trị viên',
  role: 'SystemAdmin',
  mustChangePassword: false,
};

const sampleUsers: readonly UserRecord[] = [
  {
    id: 'u-1',
    username: 'inspector1',
    fullName: 'Nguyễn Văn An',
    email: 'an.nv@evn.vn',
    phone: '0912345678',
    role: 'Inspector',
    status: 'Active',
    createdAt: '2026-11-29T00:00:00Z',
  },
  {
    id: 'u-2',
    username: 'analyst1',
    fullName: 'Trần Thị Bình',
    email: 'binh.tt@evn.vn',
    phone: '',
    role: 'Analyst',
    status: 'Active',
    createdAt: '2026-11-29T00:00:00Z',
  },
];

const sampleDevices: readonly TrustedDevice[] = [
  {
    id: 'dev-1',
    deviceName: 'Chrome · Windows 11',
    userAgent: 'Mozilla/5.0',
    ipAddress: '14.232.10.22',
    lastUsedAt: '2026-11-29T03:00:00Z',
    createdAt: '2026-11-28T03:00:00Z',
    isCurrentDevice: false,
  },
];

describe('UserManagement', () => {
  let fixture: ComponentFixture<UserManagement>;
  let api: {
    getAll: ReturnType<typeof vi.fn>;
    getAssignable: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
    getUserTrustedDevices: ReturnType<typeof vi.fn>;
    revokeUserTrustedDevice: ReturnType<typeof vi.fn>;
    revokeAllUserTrustedDevices: ReturnType<typeof vi.fn>;
  };

  const setup = () => {
    TestBed.configureTestingModule({
      imports: [UserManagement],
      providers: [
        provideRouter([]),
        { provide: UsersApi, useValue: api },
        { provide: Auth, useValue: { user: signal(adminUser), logout: vi.fn(), broadcastUserSuspended: vi.fn() } },
        { provide: ToastService, useValue: { success: vi.fn(), error: vi.fn(), info: vi.fn() } },
      ],
    });
    fixture = TestBed.createComponent(UserManagement);
    fixture.detectChanges();
  };

  beforeEach(() => {
    api = {
      getAll: vi.fn(() => of(sampleUsers)),
      getAssignable: vi.fn(() => of([])),
      create: vi.fn((req: { email: string; password?: string }) =>
        of({
          user: {
            id: 'u-created',
            username: req.email,
            fullName: 'Khánh Nguyễn',
            email: req.email,
            phone: '',
            role: 'Inspector' as const,
            status: 'Active' as const,
            createdAt: '2026-12-04T00:00:00Z',
          },
          username: req.email,
          temporaryPassword: req.password,
        }),
      ),
      getUserTrustedDevices: vi.fn(() => of(sampleDevices)),
      revokeUserTrustedDevice: vi.fn(() => of(undefined)),
      revokeAllUserTrustedDevices: vi.fn(() => of(undefined)),
    };
  });

  afterEach(() => {
    fixture?.destroy();
  });

  it('renders separate Email and Số điện thoại columns', () => {
    setup();
    const element = fixture.nativeElement as HTMLElement;
    const headers = Array.from(element.querySelectorAll('thead th')).map((th) => th.textContent?.trim());
    expect(headers).toEqual(['Họ tên', 'Email', 'Số điện thoại', 'Vai trò', 'Trạng thái', 'Ngày tạo', 'Thao tác']);

    const rows = Array.from(element.querySelectorAll('tbody tr'));
    expect(rows).toHaveLength(2);
    const firstCells = Array.from(rows[0].querySelectorAll('td')).map((td) => td.textContent?.trim());
    const secondCells = Array.from(rows[1].querySelectorAll('td')).map((td) => td.textContent?.trim());
    expect(firstCells[1]).toBe('an.nv@evn.vn');
    expect(firstCells[2]).toBe('0912345678');
    expect(secondCells[1]).toBe('binh.tt@evn.vn');
    expect(secondCells[2]).toBe('—');
  });

  it('loads and revokes user trusted devices inside the SystemAdmin detail modal', () => {
    setup();
    const element = fixture.nativeElement as HTMLElement;
    const detailButtons = element.querySelectorAll<HTMLButtonElement>('tbody button.app-btn-action');
    detailButtons[0].click();
    fixture.detectChanges();

    expect(api.getUserTrustedDevices).toHaveBeenCalledWith('u-1');
    expect(element.textContent).toContain('Thiết bị đăng nhập');
    expect(element.textContent).toContain('Chrome · Windows 11');
    expect(element.textContent).toContain('14.232.10.22');

    const revokeButton = Array.from(element.querySelectorAll<HTMLButtonElement>('.device-row button')).find((btn) =>
      btn.textContent?.includes('Thu hồi'),
    );
    expect(revokeButton).toBeTruthy();
    revokeButton!.click();
    fixture.detectChanges();

    expect(api.revokeUserTrustedDevice).toHaveBeenCalledWith('u-1', 'dev-1');
    expect(element.textContent).toContain('Chưa có dữ liệu thiết bị đăng nhập');
  });

  it('handles 404 from trusted-devices endpoint safely without crashing or showing an error banner', () => {
    api.getUserTrustedDevices.mockReturnValue(
      throwError(() => new HttpErrorResponse({ status: 404, statusText: 'Not Found' })),
    );
    setup();
    const element = fixture.nativeElement as HTMLElement;
    const detailButtons = element.querySelectorAll<HTMLButtonElement>('tbody button.app-btn-action');
    detailButtons[0].click();
    fixture.detectChanges();

    expect(element.textContent).toContain('Chưa có dữ liệu thiết bị đăng nhập');
    expect(element.querySelector('.app-error-banner')).toBeNull();
  });

  it('matches SystemAdmin, legacy Admin, and multi-role users when filtering by Quản trị hệ thống and preselects SystemAdmin in edit mode', () => {
    api.getAll.mockReturnValue(
      of([
        ...sampleUsers,
        {
          id: 'u-sys',
          username: 'sysadmin',
          fullName: 'Quản trị 1',
          email: 'sys@evn.vn',
          role: 'SystemAdmin',
          roles: ['SystemAdmin'],
          status: 'Active',
        },
        {
          id: 'u-legacy-admin',
          username: 'legacyadmin',
          fullName: 'Quản trị cũ',
          email: 'legacy@evn.vn',
          role: 'Admin',
          roles: ['Admin'],
          status: 'Active',
        },
        {
          id: 'u-multi',
          username: 'multiadmin',
          fullName: 'Kiêm nhiệm Admin',
          email: 'multi@evn.vn',
          role: 'Manager',
          roles: ['Manager', 'SystemAdmin'],
          status: 'Active',
        },
      ]),
    );
    setup();
    const element = fixture.nativeElement as HTMLElement;
    const roleSelect = element.querySelector<HTMLSelectElement>('select[aria-label="Lọc theo vai trò"]')!;
    roleSelect.value = 'SystemAdmin';
    roleSelect.dispatchEvent(new Event('change'));
    fixture.detectChanges();

    const rows = Array.from(element.querySelectorAll('tbody tr'));
    expect(rows).toHaveLength(3);
    expect(rows.map((r) => r.textContent)).toEqual([
      expect.stringContaining('Quản trị 1'),
      expect.stringContaining('Quản trị cũ'),
      expect.stringContaining('Kiêm nhiệm Admin'),
    ]);

    const detailButtons = element.querySelectorAll<HTMLButtonElement>('tbody button.app-btn-action');
    detailButtons[1].click();
    fixture.detectChanges();
    const editBtn = Array.from(element.querySelectorAll<HTMLButtonElement>('.user-detail-footer button')).find(
      (btn) => btn.textContent?.trim() === 'Chỉnh sửa',
    )!;
    editBtn.click();
    fixture.detectChanges();

    const modalRoleSelect = element.querySelector<HTMLSelectElement>('.user-form-modal select[formcontrolname="role"]')!;
    expect(modalRoleSelect.value).toBe('SystemAdmin');
  });

  it('lowercases email on user creation and displays backend temporaryPassword in the credential modal', () => {
    api.create.mockReturnValue(
      of({
        user: {
          id: 'u-created',
          username: 'khanhnqse19+inspetion@gmail.com',
          fullName: 'Khánh Nguyễn',
          email: 'khanhnqse19+inspetion@gmail.com',
          phone: '',
          role: 'Inspector',
          status: 'Active',
          createdAt: '2026-12-04T00:00:00Z',
        },
        username: 'khanhnqse19+inspetion@gmail.com',
        temporaryPassword: 'Pms@BackendReal1!',
      }),
    );

    setup();
    const element = fixture.nativeElement as HTMLElement;
    const createButton = Array.from(element.querySelectorAll<HTMLButtonElement>('button.app-btn-primary')).find(
      (btn) => btn.textContent?.trim() === 'Thêm người dùng',
    )!;
    createButton.click();
    fixture.detectChanges();

    const fullNameInput = element.querySelector<HTMLInputElement>('.user-form-modal input[formcontrolname="fullName"]')!;
    const emailInput = element.querySelector<HTMLInputElement>('.user-form-modal input[formcontrolname="email"]')!;
    const form = element.querySelector<HTMLFormElement>('.user-form-modal form')!;

    fullNameInput.value = 'Khánh Nguyễn';
    fullNameInput.dispatchEvent(new Event('input'));
    emailInput.value = '  KhanhNQSE19+Inspetion@gmail.com ';
    emailInput.dispatchEvent(new Event('input'));
    form.dispatchEvent(new Event('submit'));
    fixture.detectChanges();

    expect(api.create).toHaveBeenCalledWith(
      expect.objectContaining({
        fullName: 'Khánh Nguyễn',
        email: 'khanhnqse19+inspetion@gmail.com',
      }),
    );

    const credentialModal = element.querySelector('.credential-modal');
    expect(credentialModal?.textContent).toContain('khanhnqse19+inspetion@gmail.com');
    expect(credentialModal?.textContent).toContain('Pms@BackendReal1!');
  });
});
