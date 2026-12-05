import { HttpErrorResponse, HttpInterceptorFn } from '@angular/common/http';
import { inject } from '@angular/core';
import { Router } from '@angular/router';
import { catchError, switchMap, throwError } from 'rxjs';
import { Auth } from './auth';

const PUBLIC_AUTH_PATHS = [
  '/auth/login',
  '/auth/otp',
  '/auth/verify-otp',
  '/auth/forgot-password',
  '/auth/reset-password',
  '/auth/refresh-token',
] as const;

function isChangePasswordRejection(url: string, error: HttpErrorResponse): boolean {
  if (!url.includes('/users/change-password') || error.status !== 401) {
    return false;
  }
  const raw: unknown = error.error;
  if (typeof raw === 'string') {
    return raw.trim().length > 0;
  }
  if (typeof raw === 'object' && raw !== null) {
    const body = raw as Record<string, unknown>;
    return Boolean(body['message'] || body['errorCode'] || body['code'] || body['detail']);
  }
  return false;
}

export const authInterceptor: HttpInterceptorFn = (req, next) => {
  const auth = inject(Auth);
  const router = inject(Router);
  const isPublicAuthRequest = PUBLIC_AUTH_PATHS.some((path) => req.url.includes(path));
  const sentToken = auth.session()?.tokens.accessToken;
  const request =
    sentToken && !isPublicAuthRequest ? req.clone({ setHeaders: { Authorization: `Bearer ${sentToken}` } }) : req;

  return next(request).pipe(
    catchError((error: HttpErrorResponse) => {
      if (isChangePasswordRejection(req.url, error)) {
        // 401 từ API đổi mật khẩu kèm message/errorCode là lỗi từ chối mật khẩu hiện tại, không phải hết hạn JWT.
        return throwError(() => error);
      }
      if (error.status === 401 && !isPublicAuthRequest && (sentToken || auth.canSilentRefresh?.())) {
        const reason = auth.lastLogoutReason?.();
        if (reason === 'manual' || reason === 'account_status') {
          return throwError(() => error);
        }
        const latestToken = auth.session()?.tokens.accessToken;
        if (latestToken && sentToken && latestToken !== sentToken && !auth.refreshing()) {
          return next(req.clone({ setHeaders: { Authorization: `Bearer ${latestToken}` } }));
        }
        return auth.refresh().pipe(
          catchError((refreshError) => {
            auth.logout('expired');
            void router.navigate(['/login'], { queryParams: { error: 'session_expired' } });
            return throwError(() => refreshError);
          }),
          switchMap((tokens) => next(req.clone({ setHeaders: { Authorization: `Bearer ${tokens.accessToken}` } }))),
        );
      }

      // 403 Forbidden handling:
      // Route access is strictly enforced by route-level roleGuard.
      // Component-level API errors are handled gracefully via catchError, avoiding kicking user out of permitted routes.

      return throwError(() => error);
    }),
  );
};
