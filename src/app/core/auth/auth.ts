import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { computed, DestroyRef, inject, Injectable, signal } from '@angular/core';
import { catchError, finalize, map, Observable, of, shareReplay, switchMap, tap, throwError } from 'rxjs';
import { environment } from '../../../environments/environment';
import { unwrapApiData } from '../../models/api.models';
import { AuthSession, AuthTokens, AuthUser, LoginResult, LogoutReason, OtpResult, OtpTiming, UserRole } from '../../models/auth.models';
import { TrustedDeviceService } from './trusted-device.service';

const SILENT_REFRESH_LEAD_MS = 60_000;
const MIN_SILENT_REFRESH_DELAY_MS = 1_000;

@Injectable({
  providedIn: 'root',
})
export class Auth {
  private readonly http = inject(HttpClient);
  private readonly trustedDevice = inject(TrustedDeviceService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly sessionKey = 'uavpms.session';
  private readonly sessionState = signal<AuthSession | null>(this.readSession());
  private readonly refreshingState = signal(false);
  private readonly lastLogoutReasonState = signal<LogoutReason | null>(null);
  private sessionExpiryTimer: ReturnType<typeof setTimeout> | null = null;
  private inFlightRefresh$: Observable<AuthTokens> | null = null;
  readonly session = this.sessionState.asReadonly();
  readonly refreshing = this.refreshingState.asReadonly();
  readonly lastLogoutReason = this.lastLogoutReasonState.asReadonly();
  readonly user = computed(() => this.sessionState()?.user ?? null);
  readonly isAuthenticated = computed(() => {
    const accessToken = this.sessionState()?.tokens.accessToken;
    return Boolean(accessToken) && !this.isJwtExpired(accessToken!);
  });

  constructor() {
    this.scheduleSessionExpiry(this.sessionState()?.tokens.accessToken);
    this.listenToAccountEvents();
    this.listenToVisibilityRecovery();
  }

  canSilentRefresh(): boolean {
    return Boolean(this.sessionState()?.tokens.refreshToken);
  }

  private listenToAccountEvents(): void {
    if (typeof window === 'undefined') return;
    const handleStorage = (event: StorageEvent) => {
      if (event.key === 'uavpms.account_event' && event.newValue) {
        try {
          const data = JSON.parse(event.newValue) as { type?: string; userId?: string };
          if ((data.type === 'suspended' || data.type === 'inactive') && data.userId && data.userId === this.user()?.id) {
            this.logout('account_status');
            window.location.href = `/login?error=${data.type === 'suspended' ? 'account_suspended' : 'account_inactive'}`;
          }
        } catch {
          // ignore parsing error
        }
      }
    };
    window.addEventListener('storage', handleStorage);
    this.destroyRef.onDestroy(() => window.removeEventListener('storage', handleStorage));
  }

  private listenToVisibilityRecovery(): void {
    if (typeof document === 'undefined') return;
    const handleVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return;
      const current = this.sessionState();
      const accessToken = current?.tokens.accessToken;
      if (!accessToken || !current?.tokens.refreshToken) return;
      const remainingMs = this.tokenRemainingMs(accessToken);
      if (remainingMs === null) return;
      if (remainingMs <= SILENT_REFRESH_LEAD_MS) {
        this.triggerSilentRefresh();
        return;
      }
      this.scheduleSessionExpiry(accessToken);
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    this.destroyRef.onDestroy(() => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      if (this.sessionExpiryTimer) {
        clearTimeout(this.sessionExpiryTimer);
        this.sessionExpiryTimer = null;
      }
    });
  }

  broadcastUserSuspended(userId: string, type: 'suspended' | 'inactive' = 'suspended'): void {
    try {
      localStorage.setItem('uavpms.account_event', JSON.stringify({ type, userId, timestamp: Date.now() }));
    } catch {
      // ignore storage error
    }
  }

  login(credentials: { username: string; password: string }) {
    const rawUsername = this.normalizeUsername(credentials.username);
    const deviceId = this.trustedDevice.getDeviceId();
    const deviceTrustToken = this.trustedDevice.getTrustToken(rawUsername, deviceId);
    const isTrusted = Boolean(deviceTrustToken);
    const normalizedCredentials = {
      username: rawUsername,
      email: rawUsername,
      password: credentials.password,
      deviceId,
      deviceFingerprint: deviceId,
      isTrustedDevice: isTrusted,
      trustDevice: isTrusted,
      ...(deviceTrustToken ? { deviceTrustToken } : {}),
    };
    return this.http.post<unknown>(`${environment.apiBaseUrl}/auth/login`, normalizedCredentials).pipe(
      switchMap((response) => {
        const payload = unwrapApiData<Record<string, unknown>>(response);
        const nested = (payload['authResult'] ?? payload) as Record<string, unknown>;
        const requiresOtp = Boolean(nested['otpRequired'] ?? nested['requiresOtp']) || !this.hasTokens(nested);

        if (!requiresOtp) {
          const rawUser = (nested['user'] ?? {}) as Record<string, unknown>;
          const userStatus = String(rawUser['status'] ?? nested['status'] ?? payload['status'] ?? '').toLowerCase();
          if (userStatus === 'locked' || userStatus === 'suspended') {
            throw new Error('Tài khoản của bạn đã bị khóa hoặc tạm đình chỉ. Vui lòng liên hệ Quản trị viên hệ thống.');
          }
          if (userStatus === 'inactive') {
            throw new Error('Tài khoản của bạn đang tạm ngưng hoạt động. Vui lòng liên hệ Quản trị viên hệ thống.');
          }

          const session = this.normalizeSession(payload);
          return of({ otpRequired: false, session } as LoginResult);
        }

        const emailTarget = this.normalizeEmail(String(nested['email'] ?? normalizedCredentials.username));
        return of({ otpRequired: true, email: emailTarget, ...this.readOtpTiming(nested, payload) } as LoginResult);
      }),
      tap((result) => {
        if (!result.otpRequired) this.setSession(result.session);
      }),
    );
  }

  sendOtp(request: { email: string; purpose: string }) {
    const purpose = this.normalizeOtpPurpose(request.purpose);
    return this.http.post<unknown>(`${environment.apiBaseUrl}/auth/otp/send`, {
      ...request,
      purpose,
      email: this.normalizeEmail(request.email),
    }).pipe(
      map((response): OtpTiming => {
        const payload = response && typeof response === 'object' ? unwrapApiData<Record<string, unknown>>(response) : {};
        return this.readOtpTiming(payload ?? {});
      }),
    );
  }

  /**
   * Đọc thời hạn OTP / thời gian chờ gửi lại từ phản hồi BE. Thử lần lượt các tên field BE có thể dùng,
   * và chỉ trả về field nào có giá trị hợp lệ (> 0) để UI biết khi nào BE chưa cung cấp.
   */
  private readOtpTiming(...sources: Record<string, unknown>[]): OtpTiming {
    const readNumber = (key: string): number | null => {
      for (const source of sources) {
        const value = Number(source[key]);
        if (source[key] != null && Number.isFinite(value) && value > 0) return value;
      }
      return null;
    };
    const readText = (key: string): string => {
      for (const source of sources) {
        if (typeof source[key] === 'string' && source[key]) return source[key] as string;
      }
      return '';
    };

    let expiresIn = readNumber('otpExpiresInSeconds') ?? readNumber('expiresInSeconds');
    if (expiresIn === null) {
      const minutes = readNumber('otpExpiryMinutes');
      if (minutes !== null) expiresIn = minutes * 60;
    }
    if (expiresIn === null) {
      const expiresAt = Date.parse(readText('otpExpiresAt') || readText('expiresAt'));
      const secondsLeft = Math.round((expiresAt - Date.now()) / 1000);
      if (Number.isFinite(secondsLeft) && secondsLeft > 0) expiresIn = secondsLeft;
    }
    const cooldown = readNumber('resendCooldownSeconds') ?? readNumber('cooldownSeconds');
    const deviceTrustDays =
      readNumber('deviceTrustDays') ?? readNumber('trustedDeviceDays') ?? readNumber('deviceTrustDurationDays');

    return {
      ...(expiresIn !== null ? { otpExpiresInSeconds: Math.round(expiresIn) } : {}),
      ...(cooldown !== null ? { resendCooldownSeconds: Math.round(cooldown) } : {}),
      ...(deviceTrustDays !== null ? { deviceTrustDays: Math.round(deviceTrustDays) } : {}),
    };
  }
  verifyOtp(request: { email: string; otp: string; purpose: string; trustDevice?: boolean; deviceId?: string }): Observable<OtpResult> {
    const deviceId = request.deviceId || this.trustedDevice.getDeviceId();
    const purpose = this.normalizeOtpPurpose(request.purpose);
    const body = {
      ...request,
      otpCode: request.otp,
      purpose,
      deviceId,
      deviceFingerprint: deviceId,
      trustDevice: Boolean(request.trustDevice),
      isTrustedDevice: Boolean(request.trustDevice),
      email: this.normalizeEmail(request.email),
    };

    return this.http.post<unknown>(`${environment.apiBaseUrl}/auth/otp/verify`, body).pipe(
      catchError((err: unknown) => {
        if (err instanceof HttpErrorResponse && err.status === 404) {
          return this.http.post<unknown>(`${environment.apiBaseUrl}/auth/verify-otp`, body);
        }
        return throwError(() => err);
      }),
      map((response): OtpResult => {
        const payload = unwrapApiData<Record<string, unknown>>(response);
        const authPayload = (payload['authResult'] ?? payload) as Record<string, unknown> | null | undefined;
        if (authPayload && this.hasTokens(authPayload)) {
          const session = this.normalizeSession(authPayload);
          this.setSession(session);
          const token = payload['deviceTrustToken'] ?? authPayload['deviceTrustToken'] ?? payload['trustToken'];
          if (request.trustDevice === true && typeof token === 'string' && token.trim()) {
            const user = authPayload['user'] as Record<string, unknown> | undefined;
            const username = typeof user?.['username'] === 'string' ? user['username'] : undefined;
            const trustedUntil = payload['trustedUntil'] ?? authPayload['trustedUntil'];
            this.trustedDevice.trustDevice(session.user.email || body.email, deviceId, token, trustedUntil, username);
          }
          return { authenticated: true };
        }
        return {
          authenticated: false,
          verificationToken:
            String(
              payload['verificationToken'] ?? payload['token'] ?? payload['resetToken'] ?? '',
            ) || undefined,
        };
      }),
    );
  }

  private normalizeOtpPurpose(purpose?: string): string {
    const p = (purpose || '').toLowerCase();
    if (p === 'verifyemail' || p === 'emailverification') {
      return 'EmailVerification';
    }
    if (p === 'forgotpassword') return 'ForgotPassword';
    if (p === 'changepassword') return 'ChangePassword';
    if (p === 'changeemail') return 'ChangeEmail';
    if (p === 'deleteaccount') return 'DeleteAccount';
    return purpose || 'Login';
  }
  resetPassword(request: { verificationToken: string; newPassword: string }) {
    return this.http.post(`${environment.apiBaseUrl}/auth/reset-password`, request);
  }
  changePassword(newPassword: string, oldPassword?: string) {
    // Gửi kèm cả oldPassword và currentPassword để tương thích tên trường DTO của IdentityService.
    const body = oldPassword
      ? {
          oldPassword,
          currentPassword: oldPassword,
          newPassword,
          confirmPassword: newPassword,
          confirmNewPassword: newPassword,
        }
      : {
          newPassword,
          confirmPassword: newPassword,
          confirmNewPassword: newPassword,
        };
    return this.http.post(`${environment.apiBaseUrl}/users/change-password`, body).pipe(
      tap(() => {
        const current = this.sessionState();
        if (current && current.user.mustChangePassword) {
          this.setSession({
            ...current,
            user: { ...current.user, mustChangePassword: false },
          });
        }
      }),
    );
  }
  getProfile() {
    return this.http.get<unknown>(`${environment.apiBaseUrl}/users/me`).pipe(
      map((response) => unwrapApiData<Record<string, unknown>>(response)),
    );
  }

  refresh(): Observable<AuthTokens> {
    if (this.inFlightRefresh$) {
      return this.inFlightRefresh$;
    }
    const refreshToken = this.sessionState()?.tokens.refreshToken;
    if (!refreshToken) {
      this.logout('expired');
      return throwError(() => new Error('Missing refresh token.'));
    }

    this.refreshingState.set(true);
    const request$ = this.http
      .post<unknown>(`${environment.apiBaseUrl}/auth/refresh-token`, { refreshToken })
      .pipe(
        map((response) => this.extractRefreshedTokens(response, refreshToken)),
        tap((tokens) => {
          const current = this.sessionState();
          if (current) this.setSession({ ...current, tokens });
        }),
        catchError((err: unknown) => {
          this.logout('expired');
          return throwError(() => err);
        }),
        finalize(() => {
          this.inFlightRefresh$ = null;
          this.refreshingState.set(false);
        }),
        shareReplay({ bufferSize: 1, refCount: true }),
      );
    this.inFlightRefresh$ = request$;
    return request$;
  }

  logout(reason: LogoutReason = 'manual'): void {
    this.lastLogoutReasonState.set(reason);
    if (this.sessionExpiryTimer) clearTimeout(this.sessionExpiryTimer);
    this.sessionExpiryTimer = null;
    this.inFlightRefresh$ = null;
    localStorage.removeItem(this.sessionKey);
    localStorage.removeItem('uav_pms_missions_data_v2');
    localStorage.removeItem('uav_pms_notifications_v1');
    sessionStorage.removeItem('uav_pms_missions_data_v2');
    sessionStorage.removeItem('uav_pms_notifications_v1');
    this.sessionState.set(null);
    this.refreshingState.set(false);
  }

  private setSession(session: AuthSession): void {
    this.lastLogoutReasonState.set(null);
    localStorage.setItem(this.sessionKey, JSON.stringify(session));
    this.sessionState.set(session);
    this.scheduleSessionExpiry(session.tokens.accessToken);
  }
  private readSession(): AuthSession | null {
    try {
      const value = localStorage.getItem(this.sessionKey);
      if (!value) return null;
      const session = JSON.parse(value) as AuthSession;
      if (session?.tokens?.accessToken) {
        const tokenRole = this.parseRoleFromToken(session.tokens.accessToken);
        if (tokenRole && session.user?.role !== tokenRole) {
          const updatedSession: AuthSession = {
            ...session,
            user: { ...session.user, role: tokenRole },
          };
          localStorage.setItem(this.sessionKey, JSON.stringify(updatedSession));
          return updatedSession;
        }
      }
      return session;
    } catch {
      return null;
    }
  }

  private normalizeSession(payload: unknown): AuthSession {
    const source = payload as Record<string, unknown>;
    const nested = (source['authResult'] ?? source) as Record<string, unknown>;
    const rawUser = (nested['user'] ?? {}) as Record<string, unknown>;
    const rawTokens = (nested['tokens'] ?? nested) as Record<string, unknown>;
    const accessToken = String(
      rawTokens['accessToken'] ?? nested['accessToken'] ?? nested['token'] ?? '',
    );
    const refreshToken = String(rawTokens['refreshToken'] ?? nested['refreshToken'] ?? '');
    if (!accessToken || !refreshToken)
      throw new Error('Authentication response did not include tokens.');

    const rawRoles = rawUser['roles'] ?? rawUser['roleNames'];
    const stringRoles = Array.isArray(rawRoles) ? rawRoles.map(String) : [];
    const complexRoles = rawUser['userRoles'] as readonly { role?: { roleName?: string }; roleName?: string }[] | undefined;
    const tokenRole = this.parseRoleFromToken(accessToken);

    const extractedRole =
      stringRoles[0] ??
      complexRoles?.[0]?.role?.roleName ??
      complexRoles?.[0]?.roleName ??
      (rawUser['role'] as string | undefined) ??
      tokenRole ??
      'Inspector';

    const normalizedRole: UserRole =
      extractedRole.toLowerCase() === 'systemadmin' || extractedRole.toLowerCase() === 'admin' || extractedRole.toLowerCase() === 'administrator'
        ? 'Admin'
        : extractedRole.toLowerCase() === 'supervisor' || extractedRole.toLowerCase() === 'manager'
        ? 'Manager'
        : extractedRole.toLowerCase() === 'maintenancetechnician' || extractedRole.toLowerCase() === 'technician'
        ? 'Technician'
        : extractedRole.toLowerCase() === 'inspector' || extractedRole.toLowerCase() === 'pilot'
        ? 'Inspector'
        : extractedRole.toLowerCase() === 'analyst'
        ? 'Analyst'
        : 'Inspector';

    const user: AuthUser = {
      id: String(rawUser['id'] ?? ''),
      email: String(rawUser['email'] ?? ''),
      fullName: String(rawUser['fullName'] ?? rawUser['email'] ?? 'Operator'),
      role: normalizedRole,
      mustChangePassword: Boolean(rawUser['mustChangePassword']),
    };
    return { user, tokens: { accessToken, refreshToken } };
  }

  private extractRefreshedTokens(response: unknown, fallbackRefreshToken: string): AuthTokens {
    const raw = unwrapApiData<Record<string, unknown>>(response);
    const nested = (raw?.['authResult'] ?? raw?.['tokens'] ?? raw) as Record<string, unknown>;
    const accessToken = String(nested?.['accessToken'] ?? nested?.['token'] ?? '');
    const refreshToken = String(nested?.['refreshToken'] ?? fallbackRefreshToken);
    if (!accessToken) {
      throw new Error('Refresh response did not include an access token.');
    }
    return { accessToken, refreshToken };
  }

  private parseRoleFromToken(token: string): UserRole | undefined {
    try {
      const parts = token.split('.');
      if (parts.length < 2) return undefined;
      const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
      const jsonPayload = decodeURIComponent(
        atob(base64)
          .split('')
          .map((c) => '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2))
          .join(''),
      );
      const payload = JSON.parse(jsonPayload) as Record<string, unknown>;
      const roleClaim =
        payload['role'] ??
        payload['http://schemas.microsoft.com/ws/2008/06/identity/claims/role'] ??
        (Array.isArray(payload['roles']) ? payload['roles'][0] : undefined);

      if (typeof roleClaim === 'string') {
        const lower = roleClaim.toLowerCase();
        if (lower === 'systemadmin' || lower === 'admin' || lower === 'administrator') return 'Admin';
        if (lower === 'supervisor' || lower === 'manager') return 'Manager';
        if (lower === 'maintenancetechnician' || lower === 'technician') return 'Technician';
        if (lower === 'inspector' || lower === 'pilot') return 'Inspector';
        if (lower === 'analyst') return 'Analyst';
        return roleClaim as UserRole;
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  private isJwtExpired(token: string): boolean {
    try {
      const payload = this.parseTokenPayload(token);
      const expiresAtSeconds = Number(payload['exp']);
      return Number.isFinite(expiresAtSeconds) && expiresAtSeconds * 1000 <= Date.now();
    } catch {
      return false;
    }
  }

  private scheduleSessionExpiry(token?: string): void {
    if (this.sessionExpiryTimer) clearTimeout(this.sessionExpiryTimer);
    this.sessionExpiryTimer = null;
    if (!token || !this.sessionState()?.tokens.refreshToken) return;
    const remainingMs = this.tokenRemainingMs(token);
    if (remainingMs === null || remainingMs <= 0) return;
    const delayMs = Math.max(MIN_SILENT_REFRESH_DELAY_MS, remainingMs - SILENT_REFRESH_LEAD_MS);
    // Chủ động làm mới token trước khi hết hạn 60 giây; chỉ logout khi refresh() thất bại.
    this.sessionExpiryTimer = setTimeout(() => this.triggerSilentRefresh(), delayMs);
  }

  private triggerSilentRefresh(): void {
    if (!this.canSilentRefresh()) return;
    this.refresh().subscribe({
      error: () => {
        // refresh() đã gọi logout() khi làm mới thất bại.
      },
    });
  }

  private tokenRemainingMs(token: string): number | null {
    try {
      const expiresAtMs = Number(this.parseTokenPayload(token)['exp']) * 1000;
      return Number.isFinite(expiresAtMs) ? expiresAtMs - Date.now() : null;
    } catch {
      return null;
    }
  }

  private parseTokenPayload(token: string): Record<string, unknown> {
    const parts = token.split('.');
    if (parts.length < 2) throw new Error('Invalid JWT');
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=');
    const jsonPayload = decodeURIComponent(
      atob(padded)
        .split('')
        .map((character) => `%${character.charCodeAt(0).toString(16).padStart(2, '0')}`)
        .join(''),
    );
    return JSON.parse(jsonPayload) as Record<string, unknown>;
  }

  private hasTokens(payload: Record<string, unknown>): boolean {
    const tokens = (payload['tokens'] ?? payload) as Record<string, unknown>;
    return (
      Boolean(tokens['accessToken'] ?? payload['accessToken'] ?? payload['token']) &&
      Boolean(tokens['refreshToken'] ?? payload['refreshToken'])
    );
  }
  private normalizeEmail(email: string): string {
    return email.trim();
  }

  private normalizeUsername(username: string): string {
    return username.trim();
  }
}
