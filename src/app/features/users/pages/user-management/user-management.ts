import { FeedbackToast } from '../../../../shared/ui/feedback-toast.directive';
import { DatePipe } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  signal,
  ViewEncapsulation,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';
import { finalize } from 'rxjs';
import { Auth } from '../../../../core/auth/auth';
import { roleFamily } from '../../../../core/auth/roles';
import { ToastService } from '../../../../core/toast/toast.service';
import { Pagination } from '../../../../shared/components/pagination/pagination';
import { TrustedDevice, UserGeographicScopes, UserRecord, UserStatus } from '../../../../models/users.models';
import { UserRole } from '../../../../models/auth.models';
import { FacilityStore } from '../../../../core/facility/facility-store';
import { roleLabelVietnamese } from '../../../../shared/status/status';
import { describeHttpError } from '../../../../shared/errors/business-error-messages';
import { formatVietnamDateTime } from '../../../../shared/utils';
import { UserScopeDialog } from '../../components/user-scope-dialog/user-scope-dialog';
import { isTrustedDeviceEndpointUnavailable, UsersApi } from '../../data-access/users-api';

const ADMIN_ROLES = ['admin', 'systemadmin', 'administrator'];
const MANAGER_ROLES = ['manager', 'supervisor'];
const CANONICAL_ROLE_BY_FAMILY: Readonly<Partial<Record<ReturnType<typeof roleFamily>, UserRole>>> = {
  admin: 'SystemAdmin',
  manager: 'Manager',
  inspector: 'Inspector',
  analyst: 'Analyst',
  technician: 'Technician',
};

@Component({
  selector: 'app-user-management',
  imports: [FeedbackToast, DatePipe, ReactiveFormsModule, RouterLink, UserScopeDialog, Pagination],
  templateUrl: './user-management.html',
  styleUrl: './user-management.scss',
  encapsulation: ViewEncapsulation.None,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class UserManagement {
  private readonly api = inject(UsersApi);
  private readonly auth = inject(Auth);
  private readonly router = inject(Router);
  private readonly fb = inject(FormBuilder);
  private readonly destroyRef = inject(DestroyRef);
  private readonly toast = inject(ToastService);
  private readonly facilityStore = inject(FacilityStore, { optional: true });

  protected readonly users = signal<readonly UserRecord[]>([]);
  protected readonly initialLoading = signal(true);
  protected readonly fetching = signal(false);
  protected readonly loading = computed(() => this.initialLoading() || this.fetching());
  protected readonly skeletonRows = Array.from({ length: 10 }, (_, i) => i + 1);
  protected readonly busy = signal(false);
  protected readonly error = signal('');
  protected readonly notice = signal('');
  protected readonly search = signal('');
  protected readonly roleFilter = signal<UserRole | ''>('');
  protected readonly statusFilter = signal<UserStatus | ''>('');
  protected readonly hasActiveFilters = computed(() =>
    Boolean(this.search().trim() || this.roleFilter() || this.statusFilter()),
  );
  protected readonly modalOpen = signal(false);
  protected readonly editing = signal<UserRecord | null>(null);
  protected readonly detailUser = signal<UserRecord | null>(null);
  protected readonly detailDevices = signal<readonly TrustedDevice[]>([]);
  protected readonly detailDevicesLoading = signal(false);
  protected readonly revokingDeviceId = signal<string | null>(null);
  protected readonly revokingAllDevices = signal(false);
  protected readonly credential = signal<{ username: string; temporaryPassword: string } | null>(null);
  protected readonly scopeUser = signal<UserRecord | null>(null);

  protected readonly page = signal(1);
  protected readonly pageSize = signal(10);

  protected readonly roles: readonly UserRole[] = ['SystemAdmin', 'Manager', 'Inspector', 'Technician', 'Analyst'];
  protected readonly statuses: readonly UserStatus[] = ['Active', 'Inactive', 'Locked'];

  protected readonly generatedPassword = signal('');
  protected readonly copied = signal(false);
  protected readonly formError = signal('');

  /** GET/POST/PATCH /users are SystemAdmin-only in IdentityService. */
  readonly isAdmin = computed(() => ADMIN_ROLES.includes((this.auth.user()?.role ?? '').toLowerCase()));

  /** PUT /users/{id}/geographic-scopes is allowed for SystemAdmin and Manager (UserRoles.AdminAndManager). */
  readonly canManageScopes = computed(() => this.isAdmin() || MANAGER_ROLES.includes((this.auth.user()?.role ?? '').toLowerCase()));

  readonly stats = computed(() => {
    const all = this.users();
    return {
      total: all.length,
      active: all.filter((u) => u.status === 'Active').length,
      inactive: all.filter((u) => u.status === 'Inactive').length,
      locked: all.filter((u) => u.status === 'Locked').length,
    };
  });

  protected readonly filteredUsers = computed(() => {
    const term = this.search().trim().toLowerCase();
    const selectedRole = this.roleFilter();
    const selectedStatus = this.statusFilter();
    return this.users().filter((user) => {
      const matchSearch = !term || `${user.fullName} ${user.email} ${user.username} ${user.phone ?? ''}`.toLowerCase().includes(term);
      const matchRole = !selectedRole || this.userMatchesRole(user, selectedRole);
      const matchStatus = !selectedStatus || user.status === selectedStatus;
      return matchSearch && matchRole && matchStatus;
    });
  });

  protected readonly totalPages = computed(() =>
    Math.max(1, Math.ceil(this.filteredUsers().length / this.pageSize())),
  );

  protected readonly paginatedUsers = computed(() => {
    const p = this.page();
    const s = this.pageSize();
    return this.filteredUsers().slice((p - 1) * s, p * s);
  });

  protected readonly form = this.fb.nonNullable.group({
    fullName: ['', Validators.required],
    email: ['', [Validators.required, Validators.email]],
    phone: '',
    role: ['Inspector' as UserRole, Validators.required],
    status: ['Active' as UserStatus, Validators.required],
  });

  constructor() {
    this.load();
  }

  protected generateSecurePassword(): string {
    const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
    const lower = 'abcdefghijkmnpqrstuvwxyz';
    const digits = '23456789';
    const specials = '!@#$%&*';
    const all = upper + lower + digits + specials;
    const chars = [
      upper[Math.floor(Math.random() * upper.length)],
      lower[Math.floor(Math.random() * lower.length)],
      digits[Math.floor(Math.random() * digits.length)],
      specials[Math.floor(Math.random() * specials.length)],
    ];
    for (let i = 0; i < 6; i++) {
      chars.push(all[Math.floor(Math.random() * all.length)]);
    }
    return chars.sort(() => 0.5 - Math.random()).join('');
  }

  protected regeneratePassword(): void {
    this.generatedPassword.set(this.generateSecurePassword());
    this.copied.set(false);
  }

  protected copyPassword(): void {
    const pwd = this.generatedPassword();
    if (pwd && navigator.clipboard) {
      void navigator.clipboard.writeText(pwd);
      this.copied.set(true);
      this.toast.info('Đã sao chép mật khẩu vào bộ nhớ tạm.');
      setTimeout(() => this.copied.set(false), 2000);
    }
  }

  /** Admins see every user; Managers only get the active Inspectors from /users/assignable (the full list is admin-only). */
  protected load(): void {
    this.fetching.set(true);
    this.error.set('');
    const request$ = this.isAdmin() ? this.api.getAll() : this.api.getAssignable();
    request$
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => {
          this.initialLoading.set(false);
          this.fetching.set(false);
        }),
      )
      .subscribe({
        next: (users) => this.users.set(users),
        error: () => {
          this.error.set('Không thể tải danh sách người dùng.');
        },
      });
  }

  protected onSearchEvent(event: Event): void {
    const target = event.target as HTMLInputElement | null;
    this.onSearchChange(target?.value ?? '');
  }

  protected onRoleEvent(event: Event): void {
    const target = event.target as HTMLSelectElement | null;
    this.onRoleFilterChange((target?.value ?? '') as UserRole | '');
  }

  protected onStatusEvent(event: Event): void {
    const target = event.target as HTMLSelectElement | null;
    this.onStatusFilterChange((target?.value ?? '') as UserStatus | '');
  }

  protected userStatusColorClass(status: UserStatus): string {
    if (status === 'Active') return 'text-emerald-600 font-medium';
    if (status === 'Inactive') return 'text-amber-700 font-medium';
    return 'text-rose-600 font-medium';
  }

  protected clearFilters(): void {
    this.search.set('');
    this.roleFilter.set('');
    this.statusFilter.set('');
    this.page.set(1);
  }

  protected onSearchChange(term: string): void {
    this.search.set(term);
    this.page.set(1);
  }

  protected onRoleFilterChange(role: UserRole | ''): void {
    this.roleFilter.set(role);
    this.page.set(1);
  }

  protected onStatusFilterChange(status: UserStatus | ''): void {
    this.statusFilter.set(status);
    this.page.set(1);
  }

  protected openDetail(user: UserRecord): void {
    this.detailUser.set(user);
    this.detailDevices.set([]);
    if (this.isAdmin()) {
      this.loadUserTrustedDevices(user.id);
    }
  }

  protected closeDetail(): void {
    this.detailUser.set(null);
    this.detailDevices.set([]);
    this.detailDevicesLoading.set(false);
    this.revokingDeviceId.set(null);
    this.revokingAllDevices.set(false);
  }

  private loadUserTrustedDevices(userId: string): void {
    this.detailDevicesLoading.set(true);
    this.api
      .getUserTrustedDevices(userId)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.detailDevicesLoading.set(false)),
      )
      .subscribe({
        next: (devices) => {
          if (this.detailUser()?.id === userId) {
            this.detailDevices.set(devices);
          }
        },
        error: (err: unknown) => {
          if (this.detailUser()?.id === userId) {
            this.detailDevices.set([]);
          }
          if (!isTrustedDeviceEndpointUnavailable(err)) {
            this.toast.error(describeHttpError(err, 'Không thể tải danh sách thiết bị của người dùng.'));
          }
        },
      });
  }

  protected revokeUserDevice(device: TrustedDevice): void {
    const user = this.detailUser();
    if (!user || !this.isAdmin() || this.revokingDeviceId()) return;
    this.revokingDeviceId.set(device.id);
    this.api
      .revokeUserTrustedDevice(user.id, device.id)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.revokingDeviceId.set(null)),
      )
      .subscribe({
        next: () => {
          this.detailDevices.update((items) => items.filter((item) => item.id !== device.id));
          this.toast.success(`Đã thu hồi thiết bị ${device.deviceName || device.ipAddress || ''}.`.trim());
        },
        error: (err: unknown) => {
          if (isTrustedDeviceEndpointUnavailable(err)) {
            this.toast.info('API thu hồi thiết bị chưa sẵn sàng trên máy chủ.');
            return;
          }
          this.toast.error('Không thể thu hồi thiết bị đăng nhập.');
        },
      });
  }

  protected revokeAllUserDevices(): void {
    const user = this.detailUser();
    if (!user || !this.isAdmin() || this.revokingAllDevices() || !this.detailDevices().length) return;
    this.revokingAllDevices.set(true);
    this.api
      .revokeAllUserTrustedDevices(user.id)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.revokingAllDevices.set(false)),
      )
      .subscribe({
        next: () => {
          this.detailDevices.set([]);
          this.toast.success('Đã thu hồi toàn bộ thiết bị đăng nhập của người dùng.');
        },
        error: (err: unknown) => {
          if (isTrustedDeviceEndpointUnavailable(err)) {
            this.toast.info('API thu hồi thiết bị chưa sẵn sàng trên máy chủ.');
            return;
          }
          this.toast.error('Không thể thu hồi tất cả thiết bị đăng nhập.');
        },
      });
  }

  protected formatDeviceTime(value: string | null | undefined): string {
    return formatVietnamDateTime(value, '—');
  }

  protected openCreate(): void {
    this.editing.set(null);
    this.formError.set('');
    this.form.reset({ fullName: '', email: '', phone: '', role: 'Inspector', status: 'Active' });
    this.regeneratePassword();
    this.modalOpen.set(true);
  }

  protected openEdit(user: UserRecord): void {
    this.editing.set(user);
    this.formError.set('');
    this.form.reset({
      fullName: user.fullName,
      email: user.email,
      phone: user.phone ?? '',
      role: this.toEditableRole(user.role),
      status: user.status,
    });
    this.modalOpen.set(true);
  }

  private userMatchesRole(user: UserRecord, selectedRole: UserRole): boolean {
    const targetFamily = roleFamily(selectedRole);
    const userRoles = user.roles?.length ? user.roles : [user.role];
    return userRoles.some((role) => roleFamily(role) === targetFamily);
  }

  private toEditableRole(role: UserRole | 'Unknown'): UserRole {
    if (role === 'Unknown') return '' as UserRole;
    return CANONICAL_ROLE_BY_FAMILY[roleFamily(role)] ?? (role as UserRole);
  }

  protected isDuplicateEmail(): boolean {
    if (this.editing()) return false;
    const email = this.form.controls.email.value.trim().toLowerCase();
    if (!email) return false;
    return this.users().some((u) => u.email.trim().toLowerCase() === email);
  }

  protected isPhoneInvalid(): boolean {
    const phone = this.form.controls.phone.value.trim();
    if (!phone) return false;
    return !/^(0|\+84)[0-9]{8,10}$/.test(phone.replace(/\s+/g, ''));
  }

  protected closeModal(): void {
    this.modalOpen.set(false);
    this.editing.set(null);
  }

  protected save(): void {
    const current = this.editing();
    if (current) {
      this.changeUser(current);
    } else {
      this.create();
    }
  }

  private create(): void {
    this.formError.set('');
    const raw = this.form.getRawValue();
    const fullName = raw.fullName.trim();
    const email = raw.email.trim().toLowerCase();
    const phone = raw.phone.trim();

    if (this.form.invalid || fullName.length < 2 || this.isDuplicateEmail() || this.isPhoneInvalid()) {
      this.form.markAllAsTouched();
      if (!fullName || fullName.length < 2) {
        this.formError.set('Họ và tên phải có ít nhất 2 ký tự.');
      } else if (!email || this.form.controls.email.invalid) {
        this.formError.set('Vui lòng nhập địa chỉ email đúng định dạng (ví dụ: ten@donvi.vn).');
      } else if (this.isDuplicateEmail()) {
        this.formError.set(`Email "${email}" đã tồn tại trong hệ thống. Vui lòng dùng địa chỉ email khác.`);
      } else if (this.isPhoneInvalid()) {
        this.formError.set('Số điện thoại không hợp lệ (cần 9–11 chữ số, bắt đầu bằng 0 hoặc +84).');
      } else {
        this.formError.set('Vui lòng kiểm tra lại các trường thông tin bắt buộc.');
      }
      return;
    }

    this.busy.set(true);
    const temporaryPassword = this.generatedPassword() || this.generateSecurePassword();
    this.api
      .create({
        fullName,
        email,
        phone,
        role: raw.role,
        password: temporaryPassword,
      })
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.busy.set(false)),
      )
      .subscribe({
        next: (created) => {
          const { user } = created;
          this.users.update((users) => [user, ...users]);
          this.closeModal();
          this.credential.set({
            username: created.username || user.email,
            temporaryPassword: created.temporaryPassword || temporaryPassword,
          });
          this.toast.success(`Đã tạo tài khoản ${user.fullName || user.email} thành công.`);
        },
        error: (err: unknown) => {
          const msg = describeHttpError(err, 'Không thể tạo người dùng mới. Vui lòng kiểm tra email có bị trùng hoặc dữ liệu chưa hợp lệ.');
          this.formError.set(msg);
        },
      });
  }

  private changeUser(user: UserRecord): void {
    const raw = this.form.getRawValue();
    this.busy.set(true);
    const newStatus = raw.status;
    this.api
      .update(user.id, {
        fullName: raw.fullName,
        phone: raw.phone,
        role: raw.role,
        status: newStatus,
      })
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.busy.set(false)),
      )
      .subscribe({
        next: (updated) => {
          this.users.update((users) => users.map((item) => (item.id === updated.id ? updated : item)));
          this.closeModal();
          this.toast.success(`Đã cập nhật thông tin người dùng ${updated.fullName || updated.email}.`);

          if (newStatus === 'Locked' || newStatus === 'Inactive') {
            this.auth.broadcastUserSuspended(user.id, newStatus === 'Locked' ? 'suspended' : 'inactive');
            if (user.id === this.auth.user()?.id) {
              this.auth.logout('account_status');
              void this.router.navigate(['/login'], {
                queryParams: { error: newStatus === 'Locked' ? 'account_suspended' : 'account_inactive' },
              });
            }
          }
        },
        error: () => this.toast.error('Không thể cập nhật người dùng.'),
      });
  }

  protected changeStatus(user: UserRecord, status: UserStatus): void {
    if (!this.isAdmin()) return;
    const isSuspending = status === 'Locked';
    const request$ = isSuspending ? this.api.suspend(user.id) : this.api.update(user.id, { status });

    request$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (response) => {
        const updatedUser: UserRecord =
          response && typeof response === 'object' && 'id' in response
            ? (response as UserRecord)
            : { ...user, status };

        this.users.update((users) => users.map((item) => (item.id === user.id ? updatedUser : item)));
        const msg =
          status === 'Active'
            ? `Đã kích hoạt tài khoản ${user.fullName || user.email}.`
            : status === 'Locked'
            ? `Đã khóa (đình chỉ) tài khoản ${user.fullName || user.email}.`
            : `Đã vô hiệu hóa tài khoản ${user.fullName || user.email}.`;
        this.toast.success(msg);

        if (status === 'Locked' || status === 'Inactive') {
          this.auth.broadcastUserSuspended(user.id, status === 'Locked' ? 'suspended' : 'inactive');
          if (user.id === this.auth.user()?.id) {
            this.auth.logout('account_status');
            void this.router.navigate(['/login'], {
              queryParams: { error: status === 'Locked' ? 'account_suspended' : 'account_inactive' },
            });
          }
        }
      },
      error: () => this.toast.error('Không thể cập nhật trạng thái người dùng.'),
    });
  }

  protected resetPassword(user: UserRecord): void {
    if (!this.isAdmin()) return;
    this.api
      .resetPassword(user.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (value) => {
          this.credential.set(value);
          this.toast.success(`Đã tạo mật khẩu tạm thời cho ${user.fullName || user.email}`);
        },
        error: () => this.toast.error('Không thể đặt lại mật khẩu.'),
      });
  }

  protected openScopes(user: UserRecord): void {
    this.scopeUser.set(user);
  }

  protected closeScopes(): void {
    this.scopeUser.set(null);
  }

  protected onScopesSaved(scopes: UserGeographicScopes): void {
    const user = this.scopeUser();
    this.scopeUser.set(null);
    try {
      localStorage.setItem(`uavpms.scopes.${scopes.userId}`, JSON.stringify(scopes));
    } catch {
      // ignore
    }
    if (scopes.userId === this.auth.user()?.id) {
      this.facilityStore?.loadFacilities();
    }
    this.toast.success(
      `Đã cập nhật phạm vi ${scopes.regions.length} khu vực cho ${user?.fullName || user?.email || 'người dùng'}.`,
    );
  }

  protected roleClass(role: UserRole | string): string {
    const key = String(role ?? '').toLowerCase().replace(/[\s_-]/g, '');
    if (key.includes('admin')) return 'role-admin';
    if (key.includes('manager') || key.includes('supervisor')) return 'role-manager';
    if (key.includes('inspector') || key.includes('pilot')) return 'role-inspector';
    if (key.includes('technician')) return 'role-technician';
    if (key.includes('analyst')) return 'role-analyst';
    return `role-${key}`;
  }

  protected statusClass(status: UserStatus): string {
    return `status-${status.toLowerCase()}`;
  }

  protected roleLabel(role: UserRole | string): string {
    return roleLabelVietnamese(role);
  }

  protected statusLabel(status: UserStatus): string {
    return ({ Active: 'Hoạt động', Inactive: 'Tạm ngưng', Locked: 'Đã khóa', Unknown: 'Thiếu dữ liệu' } as const)[status];
  }

  protected getInitials(name: string): string {
    if (!name) return 'U';
    const parts = name.trim().split(/\s+/);
    if (parts.length === 1) return parts[0].substring(0, 2).toUpperCase();
    return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
  }

  protected roleTone(role: UserRole | string): string {
    const key = String(role ?? '').toLowerCase().replace(/[\s_-]/g, '');
    if (key.includes('admin') || key.includes('manager') || key.includes('supervisor')) return 'info';
    if (key.includes('technician')) return 'warning';
    if (key.includes('analyst')) return 'success';
    return 'neutral';
  }

  protected statusTone(status: UserStatus): string {
    switch (status) {
      case 'Active':
        return 'success';
      case 'Inactive':
        return 'warning';
      case 'Locked':
        return 'danger';
      default:
        return 'neutral';
    }
  }
}

