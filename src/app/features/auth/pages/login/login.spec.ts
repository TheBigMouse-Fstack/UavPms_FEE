import { HttpErrorResponse } from '@angular/common/http';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { of, throwError } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Auth } from '../../../../core/auth/auth';
import { Login } from './login';

describe('Login', () => {
  let fixture: ComponentFixture<Login>;
  let auth: {
    login: ReturnType<typeof vi.fn>;
    sendOtp: ReturnType<typeof vi.fn>;
  };
  let router: Router;

  const fillAndSubmit = (username: string, password: string): HTMLElement => {
    const element = fixture.nativeElement as HTMLElement;
    const usernameInput = element.querySelector<HTMLInputElement>('input[formcontrolname="username"]')!;
    const passwordInput = element.querySelector<HTMLInputElement>('input[formcontrolname="password"]')!;
    const form = element.querySelector<HTMLFormElement>('form')!;

    usernameInput.value = username;
    usernameInput.dispatchEvent(new Event('input'));
    passwordInput.value = password;
    passwordInput.dispatchEvent(new Event('input'));
    form.dispatchEvent(new Event('submit'));
    fixture.detectChanges();
    return element;
  };

  beforeEach(() => {
    auth = {
      login: vi.fn(() => of({ otpRequired: true, email: 'khanhnqse19+inspetion@gmail.com' })),
      sendOtp: vi.fn(() => of({ otpExpiresInSeconds: 300, resendCooldownSeconds: 60, deviceTrustDays: 30 })),
    };

    TestBed.configureTestingModule({
      imports: [Login],
      providers: [provideRouter([]), { provide: Auth, useValue: auth }],
    });

    router = TestBed.inject(Router);
    vi.spyOn(router, 'navigate').mockResolvedValue(true);
    vi.spyOn(router, 'navigateByUrl').mockResolvedValue(true);

    fixture = TestBed.createComponent(Login);
    fixture.detectChanges();
  });

  afterEach(() => {
    fixture?.destroy();
  });

  it('trims and lowercases username email before calling auth.login', () => {
    fillAndSubmit('  khanhnqse19+Inspetion@gmail.com  ', 'Pms@de2df5e2!');

    expect(auth.login).toHaveBeenCalledWith({
      username: 'khanhnqse19+inspetion@gmail.com',
      password: 'Pms@de2df5e2!',
    });
  });

  it('shows OTP activation button when backend reports unverified email and triggers VerifyEmail OTP flow', () => {
    auth.login.mockReturnValue(
      throwError(
        () =>
          new HttpErrorResponse({
            status: 403,
            error: { errorCode: 'EMAIL_NOT_VERIFIED', message: 'Email is not verified yet' },
          }),
      ),
    );

    const element = fillAndSubmit('khanhnqse19+Inspetion@gmail.com', 'Pms@de2df5e2!');

    expect(element.textContent).toContain(
      'Tài khoản chưa xác thực email. Vui lòng kích hoạt bằng mã OTP trước khi đăng nhập.',
    );
    const otpButton = element.querySelector<HTMLButtonElement>('[data-testid="send-activation-otp-btn"]');
    expect(otpButton).not.toBeNull();

    otpButton!.click();
    fixture.detectChanges();

    expect(auth.sendOtp).toHaveBeenCalledWith({
      email: 'khanhnqse19+inspetion@gmail.com',
      purpose: 'VerifyEmail',
    });
    expect(router.navigate).toHaveBeenCalledWith(['/otp'], {
      queryParams: { email: 'khanhnqse19+inspetion@gmail.com', purpose: 'VerifyEmail' },
      state: {
        otpExpiresInSeconds: 300,
        resendCooldownSeconds: 60,
        deviceTrustDays: 30,
      },
    });
  });

  it('does not show OTP activation button for regular 401 wrong credentials', () => {
    auth.login.mockReturnValue(
      throwError(() => new HttpErrorResponse({ status: 401, statusText: 'Unauthorized' })),
    );

    const element = fillAndSubmit('khanhnqse19+inspetion@gmail.com', 'Wrong@123');

    expect(element.textContent).toContain('Tên đăng nhập hoặc mật khẩu không chính xác.');
    expect(element.querySelector('[data-testid="send-activation-otp-btn"]')).toBeNull();
  });

  it('translates English login error messages to Vietnamese and preserves Vietnamese messages', () => {
    auth.login.mockReturnValue(
      throwError(
        () => new HttpErrorResponse({ status: 401, error: { message: 'Invalid credentials' } }),
      ),
    );
    const element = fillAndSubmit('khanhnqse19+inspetion@gmail.com', 'Wrong@123');
    expect(element.textContent).toContain('Tên đăng nhập hoặc mật khẩu không chính xác.');
    expect(element.textContent).not.toContain('Invalid credentials');

    auth.login.mockReturnValue(
      throwError(
        () => new HttpErrorResponse({ status: 423, error: { message: 'Account is locked' } }),
      ),
    );
    fillAndSubmit('khanhnqse19+inspetion@gmail.com', 'Wrong@123');
    expect(element.textContent).toContain(
      'Tài khoản tạm thời bị khóa hoặc đình chỉ. Vui lòng thử lại sau hoặc liên hệ Quản trị viên.',
    );

    auth.login.mockReturnValue(
      throwError(
        () =>
          new HttpErrorResponse({
            status: 403,
            error: { message: 'Tài khoản chưa được cấp quyền truy cập.' },
          }),
      ),
    );
    fillAndSubmit('khanhnqse19+inspetion@gmail.com', 'Wrong@123');
    expect(element.textContent).toContain('Tài khoản chưa được cấp quyền truy cập.');
  });
});
