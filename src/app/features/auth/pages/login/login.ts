import { HttpErrorResponse } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, DestroyRef, inject, OnInit, signal, ViewEncapsulation } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { finalize } from 'rxjs';
import { Auth } from '../../../../core/auth/auth';
import { asRecord, readFirstString } from '../../../../shared/utils';
import { NgOptimizedImage } from '@angular/common';
import { NzButtonModule } from 'ng-zorro-antd/button';
import { NzDividerModule } from 'ng-zorro-antd/divider';
import { NzFormModule } from 'ng-zorro-antd/form';
import { NzInputModule } from 'ng-zorro-antd/input';

const UNVERIFIED_EMAIL_CODES = new Set([
  'EMAILNOTVERIFIED',
  'EMAILUNVERIFIED',
  'EMAILNOTCONFIRMED',
]);

const UNVERIFIED_EMAIL_PHRASES = [
  'not verified',
  'not confirmed',
  'chưa xác thực',
  'chưa được xác minh',
  'chưa xác nhận',
  'unconfirmed',
];

const VIETNAMESE_CHARS = /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;

const INVALID_CREDENTIAL_CODES = new Set([
  'INVALIDCREDENTIALS',
  'INVALIDEMAILORPASSWORD',
  'WRONGPASSWORD',
  'USERNOTFOUND',
]);

const INVALID_CREDENTIAL_PHRASES = [
  'invalid credentials',
  'invalid email',
  'invalid username',
  'invalid password',
  'wrong password',
  'incorrect password',
  'user not found',
];

const LOCKED_ACCOUNT_CODES = new Set([
  'ACCOUNTLOCKED',
  'ACCOUNTSUSPENDED',
  'TOOMANYATTEMPTS',
  'LOCKEDOUT',
]);

const LOCKED_ACCOUNT_PHRASES = ['locked', 'lockout', 'suspended', 'too many'];

const INACTIVE_ACCOUNT_CODES = new Set(['ACCOUNTINACTIVE', 'USERINACTIVE']);

const INACTIVE_ACCOUNT_PHRASES = ['inactive', 'disabled', 'deactivated'];

function isUnverifiedEmailError(errorCode: string, serverMessage: string): boolean {
  const normalizedCode = errorCode.trim().toUpperCase().replace(/[\s_-]/g, '');
  if (UNVERIFIED_EMAIL_CODES.has(normalizedCode)) {
    return true;
  }
  const msgLower = serverMessage.toLowerCase();
  return msgLower.includes('email') && UNVERIFIED_EMAIL_PHRASES.some((phrase) => msgLower.includes(phrase));
}

/** Quy đổi thông điệp lỗi tiếng Anh từ Backend sang tiếng Việt chuẩn xác, giữ nguyên câu nếu BE đã trả tiếng Việt. */
function localizeLoginError(errorCode: string, serverMessage: string, status: number): string {
  if (serverMessage && VIETNAMESE_CHARS.test(serverMessage)) {
    return serverMessage;
  }

  const normalizedCode = errorCode.trim().toUpperCase().replace(/[\s_-]/g, '');
  const lower = serverMessage.toLowerCase();

  if (
    INVALID_CREDENTIAL_CODES.has(normalizedCode) ||
    INVALID_CREDENTIAL_PHRASES.some((phrase) => lower.includes(phrase))
  ) {
    return 'Tên đăng nhập hoặc mật khẩu không chính xác.';
  }

  if (
    status === 423 ||
    LOCKED_ACCOUNT_CODES.has(normalizedCode) ||
    LOCKED_ACCOUNT_PHRASES.some((phrase) => lower.includes(phrase))
  ) {
    return 'Tài khoản tạm thời bị khóa hoặc đình chỉ. Vui lòng thử lại sau hoặc liên hệ Quản trị viên.';
  }

  if (
    INACTIVE_ACCOUNT_CODES.has(normalizedCode) ||
    INACTIVE_ACCOUNT_PHRASES.some((phrase) => lower.includes(phrase))
  ) {
    return 'Tài khoản của bạn đang tạm ngưng hoạt động. Vui lòng liên hệ Quản trị viên hệ thống.';
  }

  if (
    normalizedCode === 'OTPDELIVERYFAILED' ||
    (lower.includes('otp') && (lower.includes('smtp') || lower.includes('deliver') || lower.includes('failed')))
  ) {
    return 'Không thể gửi mã OTP xác thực qua email. Vui lòng thử lại sau.';
  }

  if (status === 0) {
    return 'Không thể kết nối đến máy chủ API. Vui lòng kiểm tra kết nối mạng và thử lại.';
  }
  if (status === 400 || status === 401) {
    return 'Tên đăng nhập hoặc mật khẩu không chính xác.';
  }
  if (status === 429) {
    return 'Bạn đã thử đăng nhập quá nhiều lần. Vui lòng chờ một lát rồi thử lại.';
  }
  return `Đăng nhập thất bại (Mã lỗi ${status || 'Không xác định'}). Vui lòng thử lại.`;
}

@Component({
  selector: 'app-login',
  imports: [
    ReactiveFormsModule,
    RouterLink,
    NgOptimizedImage,
    NzButtonModule,
    NzDividerModule,
    NzFormModule,
    NzInputModule,
  ],
  templateUrl: './login.html',
  styleUrl: './login.scss',
  encapsulation: ViewEncapsulation.None,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Login implements OnInit {
  private readonly fb = inject(FormBuilder);
  private readonly auth = inject(Auth);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly destroyRef = inject(DestroyRef);
  protected readonly busy = signal(false);
  protected readonly error = signal('');
  protected readonly unverifiedEmail = signal(false);
  protected readonly sendingOtp = signal(false);
  protected readonly passwordVisible = signal(false);
  protected readonly form = this.fb.nonNullable.group({
    username: ['', [Validators.required, Validators.email]],
    password: ['', [Validators.required, Validators.minLength(3)]],
  });
  ngOnInit(): void {
    const errorParam = this.route.snapshot.queryParamMap.get('error');
    if (errorParam === 'account_suspended') {
      this.error.set('Tài khoản của bạn đã bị khóa hoặc tạm đình chỉ. Vui lòng liên hệ Quản trị viên hệ thống.');
    } else if (errorParam === 'account_inactive') {
      this.error.set('Tài khoản của bạn đang tạm ngưng hoạt động. Vui lòng liên hệ Quản trị viên hệ thống.');
    } else if (errorParam === 'session_expired') {
      this.error.set('Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.');
    }
  }

  protected usernameError(): string {
    const username = this.form.controls.username;
    if (!username.touched || !username.invalid) return '';
    if (username.hasError('required')) return 'Tên đăng nhập không được để trống';
    if (username.hasError('email')) return 'Tên đăng nhập không đúng định dạng email';
    return '';
  }
  protected togglePasswordVisibility(): void {
    this.passwordVisible.update((v) => !v);
  }
  protected submit(): void {
    this.normalizeUsername();
    if (this.form.invalid) {
      this.form.markAllAsTouched();
      return;
    }
    this.busy.set(true);
    this.error.set('');
    this.unverifiedEmail.set(false);
    this.auth
      .login(this.form.getRawValue())
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.busy.set(false)),
      )
      .subscribe({
        next: (result) => {
          if (result.otpRequired) {
            void this.router.navigate(['/otp'], {
              queryParams: { email: result.email, purpose: 'Login' },
              // Thời hạn OTP và thiết bị tin cậy đi qua router state, không đưa lên URL.
              state: {
                otpExpiresInSeconds: result.otpExpiresInSeconds,
                resendCooldownSeconds: result.resendCooldownSeconds,
                deviceTrustDays: result.deviceTrustDays,
              },
            });
            return;
          }
          void this.router.navigateByUrl(
            result.session.user.mustChangePassword
              ? '/change-password'
              : this.route.snapshot.queryParamMap.get('returnUrl') || '/dashboard',
          );
        },
        error: (error: unknown) => {
          if (error instanceof Error && !(error instanceof HttpErrorResponse) && error.message) {
            this.error.set(error.message);
            return;
          }
          const httpError = error as HttpErrorResponse;
          let serverMessage = '';
          if (httpError?.error) {
            if (typeof httpError.error === 'string') {
              serverMessage = httpError.error;
            } else if (httpError.error.errors && typeof httpError.error.errors === 'object') {
              const messages = Object.values(httpError.error.errors)
                .filter(Array.isArray)
                .flat()
                .join('. ');
              if (messages) serverMessage = messages;
            }
            if (!serverMessage) {
              serverMessage =
                httpError.error.message ||
                httpError.error.detail ||
                (httpError.error.title && httpError.error.title !== 'One or more validation errors occurred.'
                  ? httpError.error.title
                  : '');
            }
          }

          const errorBody = asRecord(httpError?.error);
          const errorCode = readFirstString(errorBody, ['errorCode', 'code']);
          if (isUnverifiedEmailError(errorCode, serverMessage)) {
            // Giữ nguyên trạng thái chưa xác thực email để người dùng bấm gửi OTP kích hoạt thay vì báo sai mật khẩu.
            this.unverifiedEmail.set(true);
            this.error.set('Tài khoản chưa xác thực email. Vui lòng kích hoạt bằng mã OTP trước khi đăng nhập.');
            return;
          }

          this.error.set(localizeLoginError(errorCode, serverMessage, httpError?.status ?? 0));
        },
      });
  }

  protected sendActivationOtp(): void {
    const email = this.form.controls.username.value.trim().toLowerCase();
    if (!email) return;
    this.sendingOtp.set(true);
    this.auth
      .sendOtp({ email, purpose: 'VerifyEmail' })
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.sendingOtp.set(false)),
      )
      .subscribe({
        next: (timing) => {
          void this.router.navigate(['/otp'], {
            queryParams: { email, purpose: 'VerifyEmail' },
            state: {
              otpExpiresInSeconds: timing.otpExpiresInSeconds,
              resendCooldownSeconds: timing.resendCooldownSeconds,
              deviceTrustDays: timing.deviceTrustDays,
            },
          });
        },
        error: () => {
          void this.router.navigate(['/otp'], {
            queryParams: { email, purpose: 'VerifyEmail' },
          });
        },
      });
  }
  protected normalizeUsername(): void {
    const normalized = this.form.controls.username.value.trim().toLowerCase();
    this.form.controls.username.setValue(normalized);
  }
}
