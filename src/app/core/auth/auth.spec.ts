import '@angular/compiler';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { environment } from '../../../environments/environment';
import { Auth } from './auth';
import { TrustedDeviceService } from './trusted-device.service';

describe('Auth', () => {
  let auth: Auth;
  let http: HttpTestingController;

  beforeAll(() => {
    if (!globalThis.localStorage) {
      let store = new Map<string, string>();
      Object.defineProperty(globalThis, 'localStorage', {
        value: {
          getItem: (key: string) => store.get(key) ?? null,
          setItem: (key: string, value: string) => store.set(key, value),
          removeItem: (key: string) => store.delete(key),
          clear: () => { store = new Map<string, string>(); },
        },
      });
    }
  });

  beforeEach(() => {
    localStorage.clear();
    TestBed.configureTestingModule({ providers: [provideHttpClient(), provideHttpClientTesting()] });
    auth = TestBed.inject(Auth);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    vi.useRealTimers();
    http.verify();
    localStorage.clear();
  });

  it('routes tokenless login responses into OTP verification', () => {
    let result: { otpRequired: boolean; email?: string } | undefined;
    auth.login({ username: 'operator@evn.vn', password: 'secret12' }).subscribe((value) => result = value);
    http.expectOne(`${environment.apiBaseUrl}/auth/login`).flush({ data: { otpRequired: true, email: 'operator@evn.vn' } });
    expect(result).toEqual({ otpRequired: true, email: 'operator@evn.vn' });
    expect(auth.isAuthenticated()).toBe(false);
  });

  it('reads the real OTP lifetime and resend cooldown returned by login', () => {
    let result: { otpRequired: boolean; otpExpiresInSeconds?: number; resendCooldownSeconds?: number } | undefined;
    auth.login({ username: 'operator@evn.vn', password: 'secret12' }).subscribe((value) => result = value);
    http.expectOne(`${environment.apiBaseUrl}/auth/login`).flush({
      data: { otpRequired: true, email: 'operator@evn.vn', otpExpiryMinutes: 5, cooldownSeconds: 45 },
    });
    expect(result).toEqual({ otpRequired: true, email: 'operator@evn.vn', otpExpiresInSeconds: 300, resendCooldownSeconds: 45 });
  });

  it('derives OTP lifetime from an absolute expiry timestamp and returns timing from sendOtp', () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-11-30T10:00:00Z'));
    let timing: { otpExpiresInSeconds?: number } | undefined;
    auth.sendOtp({ email: 'operator@evn.vn', purpose: 'Login' }).subscribe((value) => timing = value);
    http.expectOne(`${environment.apiBaseUrl}/auth/otp/send`).flush({ data: { expiresAt: '2026-11-30T10:05:00Z' } });
    expect(timing).toEqual({ otpExpiresInSeconds: 300 });
  });

  it('normalizes login username email before sending credentials', () => {
    auth.login({ username: '  OPERATOR@EVN.VN  ', password: 'secret12' }).subscribe();
    const request = http.expectOne(`${environment.apiBaseUrl}/auth/login`);
    expect(request.request.body).toMatchObject({ username: 'OPERATOR@EVN.VN', email: 'OPERATOR@EVN.VN', password: 'secret12' });
    request.flush({ data: { otpRequired: true, email: 'OPERATOR@EVN.VN' } });
  });

  it('normalizes OTP send email before sending request', () => {
    auth.sendOtp({ email: '  OPERATOR@EVN.VN ', purpose: 'ForgotPassword' }).subscribe();
    const request = http.expectOne(`${environment.apiBaseUrl}/auth/otp/send`);
    expect(request.request.body).toEqual({ email: 'OPERATOR@EVN.VN', purpose: 'ForgotPassword' });
    request.flush({ success: true });
  });

  it('persists authentication returned by login OTP verification', () => {
    auth.verifyOtp({ email: 'operator@evn.vn', otp: '123456', purpose: 'Login' }).subscribe();
    http.expectOne(`${environment.apiBaseUrl}/auth/otp/verify`).flush({ data: { authResult: { accessToken: 'access', refreshToken: 'refresh', user: { id: 'u1', email: 'operator@evn.vn', fullName: 'Operator', role: 'Inspector' } } } });
    expect(auth.isAuthenticated()).toBe(true);
    expect(auth.user()?.role).toBe('Inspector');
  });

  it('reuses the OTP device token only for the bound account, device and expiry', () => {
    vi.useFakeTimers();
    const now = Date.parse('2026-11-30T10:00:00Z');
    vi.setSystemTime(now);
    const email = 'field@example.test';
    const devices = TestBed.inject(TrustedDeviceService);
    auth.verifyOtp({ email, otp: '654321', purpose: 'Login', trustDevice: true }).subscribe();
    const verify = http.expectOne(`${environment.apiBaseUrl}/auth/otp/verify`);
    const deviceId = devices.getDeviceId();
    expect(verify.request.body).toMatchObject({ deviceId, trustDevice: true });
    verify.flush({ data: {
      trustedUntil: new Date(now + 60_000).toISOString(),
      authResult: {
        deviceTrustToken: 'synthetic-trust-proof', accessToken: 'access', refreshToken: 'refresh',
        user: { id: 'u1', email, username: 'field-user', role: 'Inspector' },
      },
    } });
    expect(devices.getTrustToken(email, 'different-device')).toBeUndefined();
    for (const [identity, expected] of [[email, true], ['field-user', true], ['field@other.test', false]] as const) {
      auth.login({ username: identity, password: 'fixture-password' }).subscribe();
      const login = http.expectOne(`${environment.apiBaseUrl}/auth/login`);
      expect(login.request.body.deviceTrustToken).toBe(expected ? 'synthetic-trust-proof' : undefined);
      expect(login.request.body).toMatchObject({ deviceId, isTrustedDevice: expected });
      login.flush({ data: { otpRequired: true, email: identity } });
    }
    vi.setSystemTime(now + 60_000);
    auth.login({ username: email, password: 'fixture-password' }).subscribe();
    const expired = http.expectOne(`${environment.apiBaseUrl}/auth/login`);
    expect(expired.request.body).not.toHaveProperty('deviceTrustToken');
    expired.flush({ data: { otpRequired: true, email } });
  });

  it('does not treat an expired JWT as an authenticated session', () => {
    localStorage.setItem('uavpms.session', JSON.stringify({
      user: { id: 'u1', email: 'operator@evn.vn', fullName: 'Operator', role: 'Inspector', mustChangePassword: false },
      tokens: { accessToken: jwtWithExpiry(Math.floor(Date.now() / 1000) - 60), refreshToken: 'refresh' },
    }));
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({ providers: [provideHttpClient(), provideHttpClientTesting()] });
    auth = TestBed.inject(Auth);
    http = TestBed.inject(HttpTestingController);
    expect(auth.isAuthenticated()).toBe(false);
  });

  it('exposes refresh activity so protected content can be hidden', () => {
    auth.verifyOtp({ email: 'operator@evn.vn', otp: '123456', purpose: 'Login' }).subscribe();
    http.expectOne(`${environment.apiBaseUrl}/auth/otp/verify`).flush({ data: { authResult: { accessToken: 'access', refreshToken: 'refresh', user: { id: 'u1', role: 'Inspector' } } } });

    auth.refresh().subscribe();
    expect(auth.refreshing()).toBe(true);
    http.expectOne(`${environment.apiBaseUrl}/auth/refresh-token`).flush({ data: { accessToken: 'new-access', refreshToken: 'new-refresh' } });
    expect(auth.refreshing()).toBe(false);
  });

  it('rejects login when user status is Locked', () => {
    let errorMessage = '';
    auth.login({ username: 'locked@evn.vn', password: 'secret12' }).subscribe({
      error: (err: Error) => (errorMessage = err.message),
    });
    http.expectOne(`${environment.apiBaseUrl}/auth/login`).flush({
      data: {
        accessToken: 'access',
        refreshToken: 'refresh',
        user: { id: 'u-locked', email: 'locked@evn.vn', status: 'Locked', role: 'Inspector' },
      },
    });
    expect(errorMessage).toContain('bị khóa hoặc tạm đình chỉ');
    expect(auth.isAuthenticated()).toBe(false);
  });

  it('rejects login when user status is Inactive', () => {
    let errorMessage = '';
    auth.login({ username: 'inactive@evn.vn', password: 'secret12' }).subscribe({
      error: (err: Error) => (errorMessage = err.message),
    });
    http.expectOne(`${environment.apiBaseUrl}/auth/login`).flush({
      data: {
        accessToken: 'access',
        refreshToken: 'refresh',
        user: { id: 'u-inactive', email: 'inactive@evn.vn', status: 'Inactive', role: 'Inspector' },
      },
    });
    expect(errorMessage).toContain('tạm ngưng hoạt động');
    expect(auth.isAuthenticated()).toBe(false);
  });

  it('never auto-submits hardcoded OTP even when device is trusted, removes loginDemo, and rejects bypass OTP 123456', () => {
    expect('loginDemo' in auth).toBe(false);

    const trustedDevice = TestBed.inject(TrustedDeviceService);
    trustedDevice.trustDevice('operator@evn.vn', trustedDevice.getDeviceId(), 'synthetic-trust-proof');
    expect(trustedDevice.isDeviceTrusted('operator@evn.vn')).toBe(true);

    let result: { otpRequired?: boolean; email?: string } | undefined;
    auth.login({ username: 'operator@evn.vn', password: 'secret12' }).subscribe((val) => (result = val));

    const loginReq = http.expectOne(`${environment.apiBaseUrl}/auth/login`);
    expect(loginReq.request.body.isTrustedDevice).toBe(true);
    loginReq.flush({ data: { otpRequired: true, email: 'operator@evn.vn' } });

    http.expectNone(`${environment.apiBaseUrl}/auth/otp/verify`);
    expect(result).toEqual({ otpRequired: true, email: 'operator@evn.vn' });
    expect(auth.isAuthenticated()).toBe(false);

    let verifyStatus = 0;
    auth.verifyOtp({ email: 'operator@evn.vn', otp: '123456', purpose: 'Login' }).subscribe({
      error: (err: { status: number }) => (verifyStatus = err.status),
    });
    http.expectOne(`${environment.apiBaseUrl}/auth/otp/verify`).flush(
      { message: 'Invalid OTP' },
      { status: 400, statusText: 'Bad Request' },
    );
    expect(verifyStatus).toBe(400);
    expect(auth.isAuthenticated()).toBe(false);
  });

  it('proactively refreshes token 60s before expiry and only logs out when refresh fails', () => {
    vi.useFakeTimers();
    const baseNow = new Date('2026-11-30T10:00:00Z').getTime();
    vi.setSystemTime(baseNow);

    const expSeconds = Math.floor((baseNow + 120_000) / 1000);
    const nextExpSeconds = Math.floor((baseNow + 600_000) / 1000);
    auth.verifyOtp({ email: 'operator@evn.vn', otp: '654321', purpose: 'Login' }).subscribe();
    http.expectOne(`${environment.apiBaseUrl}/auth/otp/verify`).flush({
      data: {
        authResult: {
          accessToken: jwtWithExpiry(expSeconds),
          refreshToken: 'refresh-1',
          user: { id: 'u1', email: 'operator@evn.vn', role: 'Inspector' },
        },
      },
    });

    vi.advanceTimersByTime(59_000);
    http.expectNone(`${environment.apiBaseUrl}/auth/refresh-token`);
    expect(auth.isAuthenticated()).toBe(true);

    vi.advanceTimersByTime(1_000);
    const firstRefresh = http.expectOne(`${environment.apiBaseUrl}/auth/refresh-token`);
    firstRefresh.flush({
      data: { accessToken: jwtWithExpiry(nextExpSeconds), refreshToken: 'refresh-2' },
    });
    expect(auth.isAuthenticated()).toBe(true);
    expect(auth.session()?.tokens.refreshToken).toBe('refresh-2');

    // Khi refresh thất bại ở lần hết hạn kế tiếp, mới thực hiện logout().
    vi.advanceTimersByTime(540_000);
    const failingRefresh = http.expectOne(`${environment.apiBaseUrl}/auth/refresh-token`);
    failingRefresh.flush({ message: 'Refresh expired' }, { status: 401, statusText: 'Unauthorized' });
    expect(auth.isAuthenticated()).toBe(false);
    expect(auth.session()).toBeNull();
  });

  it('refreshes expiring token when tab becomes visible again', () => {
    vi.useFakeTimers();
    const baseNow = new Date('2026-11-30T10:00:00Z').getTime();
    vi.setSystemTime(baseNow);

    const expSeconds = Math.floor((baseNow + 180_000) / 1000);
    const freshExpSeconds = Math.floor((baseNow + 900_000) / 1000);
    auth.verifyOtp({ email: 'operator@evn.vn', otp: '654321', purpose: 'Login' }).subscribe();
    http.expectOne(`${environment.apiBaseUrl}/auth/otp/verify`).flush({
      data: {
        authResult: {
          accessToken: jwtWithExpiry(expSeconds),
          refreshToken: 'refresh-tab-1',
          user: { id: 'u1', email: 'operator@evn.vn', role: 'Inspector' },
        },
      },
    });

    // Giả lập máy sleep quá hạn JWT rồi mở lại tab.
    vi.setSystemTime(baseNow + 200_000);
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));

    const refreshReq = http.expectOne(`${environment.apiBaseUrl}/auth/refresh-token`);
    expect(refreshReq.request.body).toEqual({ refreshToken: 'refresh-tab-1' });
    refreshReq.flush({
      data: { accessToken: jwtWithExpiry(freshExpSeconds), refreshToken: 'refresh-tab-2' },
    });
    expect(auth.isAuthenticated()).toBe(true);
    expect(auth.session()?.tokens.refreshToken).toBe('refresh-tab-2');
  });

  it('reads deviceTrustDays from login and sendOtp responses when provided by BE', () => {
    let loginTiming: { otpRequired: boolean; deviceTrustDays?: number } | undefined;
    auth.login({ username: 'operator@evn.vn', password: 'secret12' }).subscribe((v) => (loginTiming = v));
    http.expectOne(`${environment.apiBaseUrl}/auth/login`).flush({
      data: { otpRequired: true, email: 'operator@evn.vn', otpExpiryMinutes: 5, cooldownSeconds: 30, deviceTrustDays: 30 },
    });
    expect(loginTiming).toEqual({
      otpRequired: true,
      email: 'operator@evn.vn',
      otpExpiresInSeconds: 300,
      resendCooldownSeconds: 30,
      deviceTrustDays: 30,
    });

    let sendTiming: { deviceTrustDays?: number } | undefined;
    auth.sendOtp({ email: 'operator@evn.vn', purpose: 'Login' }).subscribe((v) => (sendTiming = v));
    http.expectOne(`${environment.apiBaseUrl}/auth/otp/send`).flush({
      data: { otpExpiresInSeconds: 300, resendCooldownSeconds: 30, trustedDeviceDays: 14 },
    });
    expect(sendTiming).toEqual({ otpExpiresInSeconds: 300, resendCooldownSeconds: 30, deviceTrustDays: 14 });
  });

  it('records manual vs expired logout reasons and resets the reason upon new login session', () => {
    auth.verifyOtp({ email: 'operator@evn.vn', otp: '123456', purpose: 'Login' }).subscribe();
    http.expectOne(`${environment.apiBaseUrl}/auth/otp/verify`).flush({
      data: { authResult: { accessToken: 'access', refreshToken: 'refresh', user: { id: 'u1', email: 'a@b.c', role: 'Inspector' } } },
    });
    expect(auth.lastLogoutReason()).toBeNull();

    auth.logout('manual');
    expect(auth.lastLogoutReason()).toBe('manual');
    expect(auth.isAuthenticated()).toBe(false);

    auth.verifyOtp({ email: 'operator@evn.vn', otp: '654321', purpose: 'Login' }).subscribe();
    http.expectOne(`${environment.apiBaseUrl}/auth/otp/verify`).flush({
      data: { authResult: { accessToken: 'access-2', refreshToken: 'refresh-2', user: { id: 'u1', email: 'a@b.c', role: 'Inspector' } } },
    });
    expect(auth.lastLogoutReason()).toBeNull();

    auth.refresh().subscribe({ error: () => undefined });
    http.expectOne(`${environment.apiBaseUrl}/auth/refresh-token`).flush({ message: 'Expired' }, { status: 401, statusText: 'Unauthorized' });
    expect(auth.lastLogoutReason()).toBe('expired');
  });

  it('sends both oldPassword and currentPassword on changePassword and clears mustChangePassword on success', () => {
    auth.verifyOtp({ email: 'analyst@evn.vn', otp: '123456', purpose: 'Login' }).subscribe();
    http.expectOne(`${environment.apiBaseUrl}/auth/otp/verify`).flush({
      data: {
        authResult: {
          accessToken: 'access',
          refreshToken: 'refresh',
          user: { id: 'u1', email: 'analyst@evn.vn', role: 'Analyst', mustChangePassword: true },
        },
      },
    });
    expect(auth.user()?.mustChangePassword).toBe(true);

    auth.changePassword('NewPass@123!', 'Pms@907f6990!').subscribe();
    const req = http.expectOne(`${environment.apiBaseUrl}/users/change-password`);
    expect(req.request.method).toBe('POST');
    expect(req.request.body).toEqual({
      oldPassword: 'Pms@907f6990!',
      currentPassword: 'Pms@907f6990!',
      newPassword: 'NewPass@123!',
      confirmPassword: 'NewPass@123!',
      confirmNewPassword: 'NewPass@123!',
    });
    req.flush({ success: true });

    expect(auth.user()?.mustChangePassword).toBe(false);
  });
});

const jwtWithExpiry = (expiresAtSeconds: number): string => {
  const encoded = btoa(JSON.stringify({ exp: expiresAtSeconds })).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
  return `header.${encoded}.signature`;
};
