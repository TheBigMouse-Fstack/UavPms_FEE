import '@angular/compiler';
import { HttpClient, HttpErrorResponse, provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { environment } from '../../../environments/environment';
import { Auth } from './auth';
import { authInterceptor } from './auth-interceptor';

describe('authInterceptor', () => {
  let http: HttpTestingController;
  let client: HttpClient;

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
    localStorage.setItem(
      'uavpms.session',
      JSON.stringify({
        user: { id: 'u1', email: 'operator@evn.vn', fullName: 'Operator', role: 'Inspector', mustChangePassword: false },
        tokens: { accessToken: 'stale-token', refreshToken: 'refresh-token' },
      }),
    );

    TestBed.configureTestingModule({
      providers: [
        Auth,
        provideRouter([]),
        provideHttpClient(withInterceptors([authInterceptor])),
        provideHttpClientTesting(),
      ],
    });

    client = TestBed.inject(HttpClient);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    http.verify();
    localStorage.clear();
  });

  it('does not attach stale bearer tokens to auth requests', () => {
    client.post(`${environment.apiBaseUrl}/auth/login`, { username: 'operator@evn.vn', password: 'secret12' }).subscribe();

    const request = http.expectOne(`${environment.apiBaseUrl}/auth/login`);
    expect(request.request.headers.has('Authorization')).toBe(false);
    request.flush({ data: { otpRequired: true, email: 'operator@evn.vn' } });
  });

  it('attaches bearer tokens to protected API requests including trusted-devices', () => {
    client.get(`${environment.apiBaseUrl}/monitor/summary`).subscribe();
    const summaryReq = http.expectOne(`${environment.apiBaseUrl}/monitor/summary`);
    expect(summaryReq.request.headers.get('Authorization')).toBe('Bearer stale-token');
    summaryReq.flush({ data: {} });

    client.get(`${environment.apiBaseUrl}/auth/trusted-devices`).subscribe();
    const devicesReq = http.expectOne(`${environment.apiBaseUrl}/auth/trusted-devices`);
    expect(devicesReq.request.headers.get('Authorization')).toBe('Bearer stale-token');
    devicesReq.flush({ data: [] });
  });

  it('uses single-flight refresh for 3 concurrent 401 requests and retries all 3 with the new token', () => {
    const results: string[] = [];
    client.get<{ ok: string }>(`${environment.apiBaseUrl}/monitor/summary`).subscribe((r) => results.push(r.ok));
    client.get<{ ok: string }>(`${environment.apiBaseUrl}/missions`).subscribe((r) => results.push(r.ok));
    client.get<{ ok: string }>(`${environment.apiBaseUrl}/drones`).subscribe((r) => results.push(r.ok));

    const req1 = http.expectOne(`${environment.apiBaseUrl}/monitor/summary`);
    const req2 = http.expectOne(`${environment.apiBaseUrl}/missions`);
    const req3 = http.expectOne(`${environment.apiBaseUrl}/drones`);

    req1.flush({ message: 'Unauthorized' }, { status: 401, statusText: 'Unauthorized' });
    req2.flush({ message: 'Unauthorized' }, { status: 401, statusText: 'Unauthorized' });
    req3.flush({ message: 'Unauthorized' }, { status: 401, statusText: 'Unauthorized' });

    const refreshReqs = http.match(`${environment.apiBaseUrl}/auth/refresh-token`);
    expect(refreshReqs).toHaveLength(1);
    refreshReqs[0].flush({
      data: { accessToken: 'fresh-access-token', refreshToken: 'fresh-refresh-token' },
    });

    const retry1 = http.expectOne(`${environment.apiBaseUrl}/monitor/summary`);
    const retry2 = http.expectOne(`${environment.apiBaseUrl}/missions`);
    const retry3 = http.expectOne(`${environment.apiBaseUrl}/drones`);
    expect(retry1.request.headers.get('Authorization')).toBe('Bearer fresh-access-token');
    expect(retry2.request.headers.get('Authorization')).toBe('Bearer fresh-access-token');
    expect(retry3.request.headers.get('Authorization')).toBe('Bearer fresh-access-token');

    retry1.flush({ ok: 'summary' });
    retry2.flush({ ok: 'missions' });
    retry3.flush({ ok: 'drones' });

    expect(results).toEqual(['summary', 'missions', 'drones']);
  });

  it('keeps the refreshed session when the retried request fails with a business 409 error', () => {
    let capturedError: HttpErrorResponse | null = null;
    client
      .post(`${environment.apiBaseUrl}/missions/m1/check-in`, { latitude: 10.7, longitude: 106.6 })
      .subscribe({
        error: (err: HttpErrorResponse) => {
          capturedError = err;
        },
      });

    const initialReq = http.expectOne(`${environment.apiBaseUrl}/missions/m1/check-in`);
    initialReq.flush({ message: 'Unauthorized' }, { status: 401, statusText: 'Unauthorized' });

    const refreshReq = http.expectOne(`${environment.apiBaseUrl}/auth/refresh-token`);
    refreshReq.flush({
      data: { accessToken: 'fresh-access-token', refreshToken: 'fresh-refresh-token' },
    });

    const retriedReq = http.expectOne(`${environment.apiBaseUrl}/missions/m1/check-in`);
    expect(retriedReq.request.headers.get('Authorization')).toBe('Bearer fresh-access-token');
    retriedReq.flush(
      { errorCode: 'CHECKIN_OUT_OF_RANGE', message: 'Cách Cột 1 quá 50m.' },
      { status: 409, statusText: 'Conflict' },
    );

    expect(capturedError).toBeTruthy();
    expect((capturedError as HttpErrorResponse | null)?.status).toBe(409);
    expect(TestBed.inject(Auth).session()?.tokens.accessToken).toBe('fresh-access-token');
  });

  it('ignores stale 401 responses after manual logout without redirecting to session_expired', () => {
    const auth = TestBed.inject(Auth);
    const router = TestBed.inject(Router);
    const navigateSpy = vi.spyOn(router, 'navigate').mockResolvedValue(true);

    let capturedStatus = 0;
    client.get(`${environment.apiBaseUrl}/monitor/summary`).subscribe({
      error: (err: HttpErrorResponse) => (capturedStatus = err.status),
    });
    const req = http.expectOne(`${environment.apiBaseUrl}/monitor/summary`);

    auth.logout('manual');
    req.flush({ message: 'Unauthorized' }, { status: 401, statusText: 'Unauthorized' });

    http.expectNone(`${environment.apiBaseUrl}/auth/refresh-token`);
    expect(capturedStatus).toBe(401);
    expect(navigateSpy).not.toHaveBeenCalled();
  });

  it('does not refresh token or log out when /users/change-password returns 401 with rejection message', () => {
    const auth = TestBed.inject(Auth);
    const logoutSpy = vi.spyOn(auth, 'logout');
    let capturedStatus = 0;

    client
      .post(`${environment.apiBaseUrl}/users/change-password`, {
        oldPassword: 'wrong',
        currentPassword: 'wrong',
        newPassword: 'NewPass@123!',
      })
      .subscribe({
        error: (err: HttpErrorResponse) => {
          capturedStatus = err.status;
        },
      });

    const req = http.expectOne(`${environment.apiBaseUrl}/users/change-password`);
    req.flush(
      { message: 'Invalid current password' },
      { status: 401, statusText: 'Unauthorized' },
    );

    http.expectNone(`${environment.apiBaseUrl}/auth/refresh-token`);
    expect(logoutSpy).not.toHaveBeenCalled();
    expect(capturedStatus).toBe(401);
    expect(auth.isAuthenticated()).toBe(true);
  });
});
