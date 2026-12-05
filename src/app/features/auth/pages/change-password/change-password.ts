import { HttpErrorResponse } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, signal, ViewEncapsulation } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';
import { finalize } from 'rxjs';
import { Auth } from '../../../../core/auth/auth';
import { isAdminRole, roleLabel } from '../../../../core/auth/roles';
import { ALL_REGIONS, FacilityItem, FacilityStore } from '../../../../core/facility/facility-store';
import { ToastService } from '../../../../core/toast/toast.service';
import { businessErrorMessage, describeHttpError, readBackendError } from '../../../../shared/errors/business-error-messages';
import { checkPasswordComplexity, passwordComplexityValidator } from '../../../../shared/utils/password-validator';
import { asRecord, formatVietnamDateTime } from '../../../../shared/utils';
import { TrustedDevice } from '../../../../models/users.models';
import { isTrustedDeviceEndpointUnavailable, UsersApi } from '../../../users/data-access/users-api';

type AccountSettingsTab = 'profile' | 'regions' | 'devices' | 'password';

const VIETNAMESE_CHARS = /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;
const WRONG_OLD_PASSWORD_CODES = new Set([
  'INVALID_OLD_PASSWORD',
  'INVALID_CURRENT_PASSWORD',
  'WRONG_OLD_PASSWORD',
  'WRONG_PASSWORD',
  'INVALID_PASSWORD',
]);

function extractValidationMessages(rawError: unknown): string {
  const errors = asRecord(rawError)?.['errors'];
  if (Array.isArray(errors)) {
    return errors
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .map((item) => item.trim())
      .join('. ');
  }
  const errorMap = asRecord(errors);
  if (!errorMap) return '';
  return Object.values(errorMap)
    .flat()
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map((item) => item.trim())
    .join('. ');
}

function isWrongOldPasswordError(code: string | null, detail: string): boolean {
  if (code && WRONG_OLD_PASSWORD_CODES.has(code.trim().toUpperCase())) {
    return true;
  }
  const lower = detail.toLowerCase();
  const mentionsOldPassword =
    lower.includes('old password') ||
    lower.includes('current password') ||
    lower.includes('mật khẩu hiện tại') ||
    lower.includes('mật khẩu cũ');
  const indicatesMismatch = ['invalid', 'incorrect', 'wrong', 'mismatch', 'không đúng', 'không chính xác', 'sai'].some(
    (word) => lower.includes(word),
  );
  return mentionsOldPassword && indicatesMismatch;
}

function describeChangePasswordError(err: unknown): string {
  if (!(err instanceof HttpErrorResponse)) {
    return 'Không thể đổi mật khẩu. Vui lòng thử lại.';
  }
  if (err.status === 0) {
    return 'Không thể kết nối đến máy chủ API. Vui lòng kiểm tra kết nối mạng và thử lại.';
  }

  const { status, code, message } = readBackendError(err);
  const known = businessErrorMessage(code);
  if (known) return known;

  const validationText = extractValidationMessages(err.error);
  const genericTitle = 'One or more validation errors occurred.';
  const detail = validationText || (message && message !== genericTitle ? message : '');

  if (isWrongOldPasswordError(code, detail)) {
    return VIETNAMESE_CHARS.test(detail) ? detail : 'Mật khẩu hiện tại không chính xác.';
  }
  if (detail) {
    return VIETNAMESE_CHARS.test(detail) ? detail : `Không thể đổi mật khẩu (HTTP ${status}): ${detail}`;
  }

  switch (status) {
    case 401:
      return 'Không thể đổi mật khẩu (HTTP 401): Xác thực thất bại hoặc mật khẩu hiện tại không đúng.';
    case 400:
      return 'Không thể đổi mật khẩu (HTTP 400): Dữ liệu gửi lên không hợp lệ.';
    case 403:
      return 'Bạn không có quyền đổi mật khẩu cho tài khoản này (HTTP 403).';
    case 404:
      return 'Không tìm thấy API đổi mật khẩu trên máy chủ (HTTP 404).';
    default:
      return `Không thể đổi mật khẩu (Mã lỗi ${status}). Vui lòng thử lại.`;
  }
}

@Component({
  selector: 'app-change-password',
  imports: [ReactiveFormsModule, RouterLink],
  templateUrl: './change-password.html',
  styleUrl: './change-password.scss',
  encapsulation: ViewEncapsulation.None,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ChangePassword {
  private readonly fb = inject(FormBuilder);
  private readonly auth = inject(Auth);
  private readonly router = inject(Router);
  private readonly destroyRef = inject(DestroyRef);
  private readonly toast = inject(ToastService);
  private readonly usersApi = inject(UsersApi, { optional: true });
  protected readonly facilityStore = inject(FacilityStore);

  protected readonly activeTab = signal<AccountSettingsTab>(this.auth.user()?.mustChangePassword ? 'password' : 'profile');
  protected readonly user = this.auth.user;
  protected readonly userRoleLabel = computed(() => roleLabel(this.user()?.role));
  protected readonly isFullSystemAccess = computed(() => isAdminRole(this.user()?.role));

  protected readonly scopesLoading = signal(false);
  protected readonly assignedRegions = signal<readonly FacilityItem[]>([]);
  protected readonly displayRegions = computed<readonly FacilityItem[]>(() => {
    const explicit = this.assignedRegions();
    if (explicit.length > 0) return explicit;
    return this.facilityStore.facilities().filter((item) => item.id !== ALL_REGIONS.id);
  });

  protected readonly busy = signal(false);
  protected readonly oldPasswordVisible = signal(false);
  protected readonly newPasswordVisible = signal(false);
  protected readonly confirmPasswordVisible = signal(false);
  protected readonly newPassword = signal('');
  protected readonly complexity = computed(() => checkPasswordComplexity(this.newPassword()));
  protected readonly trustedDevices = signal<readonly TrustedDevice[]>([]);
  protected readonly devicesLoading = signal(false);
  protected readonly revokingDeviceId = signal<string | null>(null);
  protected readonly revokingAllDevices = signal(false);
  protected readonly hasOtherDevices = computed(() => this.trustedDevices().some((item) => !item.isCurrentDevice));

  protected readonly form = this.fb.nonNullable.group({
    oldPassword: ['', Validators.required],
    password: ['', [Validators.required, Validators.minLength(8), passwordComplexityValidator()]],
    confirm: ['', Validators.required],
  });

  constructor() {
    this.loadAssignedScopes();
  }

  protected setTab(tab: AccountSettingsTab): void {
    this.activeTab.set(tab);
    if (tab === 'devices') {
      this.loadMyTrustedDevices();
    }
  }

  private loadMyTrustedDevices(): void {
    if (!this.usersApi) return;
    this.devicesLoading.set(true);
    this.usersApi
      .getMyTrustedDevices()
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.devicesLoading.set(false)),
      )
      .subscribe({
        next: (devices) => this.trustedDevices.set(devices),
        error: (err: unknown) => {
          this.trustedDevices.set([]);
          if (!isTrustedDeviceEndpointUnavailable(err)) {
            this.toast.error(describeHttpError(err, 'Không thể tải danh sách thiết bị đăng nhập.'));
          }
        },
      });
  }

  protected revokeDevice(device: TrustedDevice): void {
    if (!this.usersApi || this.revokingDeviceId()) return;
    this.revokingDeviceId.set(device.id);
    this.usersApi
      .revokeMyTrustedDevice(device.id)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.revokingDeviceId.set(null)),
      )
      .subscribe({
        next: () => {
          this.trustedDevices.update((items) => items.filter((item) => item.id !== device.id));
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

  protected revokeAllOtherDevices(): void {
    if (!this.usersApi || this.revokingAllDevices() || !this.hasOtherDevices()) return;
    this.revokingAllDevices.set(true);
    this.usersApi
      .revokeAllOtherMyTrustedDevices()
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.revokingAllDevices.set(false)),
      )
      .subscribe({
        next: () => {
          this.trustedDevices.update((items) => items.filter((item) => item.isCurrentDevice));
          this.toast.success('Đã đăng xuất tất cả thiết bị khác.');
        },
        error: (err: unknown) => {
          if (isTrustedDeviceEndpointUnavailable(err)) {
            this.toast.info('API đăng xuất thiết bị chưa sẵn sàng trên máy chủ.');
            return;
          }
          this.toast.error('Không thể đăng xuất các thiết bị khác.');
        },
      });
  }

  protected formatDeviceTime(value: string | null | undefined): string {
    return formatVietnamDateTime(value, '—');
  }

  private loadAssignedScopes(): void {
    const current = this.user();
    if (!current || !this.usersApi || this.isFullSystemAccess()) return;
    this.scopesLoading.set(true);
    this.usersApi
      .getGeographicScopes(current.id)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.scopesLoading.set(false)),
      )
      .subscribe({
        next: (scopes) => {
          const mapped = (scopes.regions ?? []).map(
            (r: { regionId?: string; id?: string; name?: string; code?: string }): FacilityItem => ({
              id: String(r.regionId ?? r.id ?? ''),
              name: String(r.name ?? 'Khu vực được phân quyền'),
              code: r.code,
            }),
          );
          this.assignedRegions.set(mapped.filter((item) => item.id));
        },
        error: (err: unknown) => {
          this.assignedRegions.set([]);
          this.toast.error(describeHttpError(err, 'Không thể tải phạm vi khu vực được phân quyền.'));
        },
      });
  }

  protected toggleOldPasswordVisibility(): void {
    this.oldPasswordVisible.update((v) => !v);
  }

  protected toggleNewPasswordVisibility(): void {
    this.newPasswordVisible.update((v) => !v);
  }

  protected toggleConfirmPasswordVisibility(): void {
    this.confirmPasswordVisible.update((v) => !v);
  }

  protected onPasswordInput(event: Event): void {
    const val = (event.target as HTMLInputElement).value;
    this.newPassword.set(val);
  }

  protected submit(): void {
    const value = this.form.getRawValue();
    if (!value.oldPassword) {
      this.toast.error('Vui lòng nhập mật khẩu hiện tại.');
      return;
    }
    if (value.password !== value.confirm) {
      this.toast.error('Mật khẩu xác nhận không khớp.');
      return;
    }
    if (value.password === value.oldPassword) {
      this.toast.error('Mật khẩu mới phải khác mật khẩu hiện tại.');
      return;
    }
    if (this.form.invalid) {
      this.toast.error('Mật khẩu mới chưa đáp ứng đầy đủ yêu cầu về độ phức tạp.');
      return;
    }
    this.busy.set(true);
    // Truyền nguyên văn mật khẩu hiện tại (không trim) để giữ đúng ký tự nếu có khoảng trắng.
    this.auth
      .changePassword(value.password, value.oldPassword)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.busy.set(false)),
      )
      .subscribe({
        next: () => {
          this.toast.success('Đổi mật khẩu thành công.');
          this.form.reset();
          this.newPassword.set('');
          void this.router.navigate(['/dashboard']);
        },
        error: (err: unknown) => {
          // Hiển thị đúng mã lỗi/thông điệp thật từ Backend thay vì gộp mọi lỗi thành sai mật khẩu hiện tại.
          this.toast.error(describeChangePasswordError(err));
        },
      });
  }
}
