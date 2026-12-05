import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import { EMPTY, expand, map, Observable, reduce } from 'rxjs';
import { environment } from '../../../../environments/environment';
import { unwrapApiData } from '../../../models/api.models';
import { CreateUserRequest, CreatedUserResponse, TrustedDevice, UserGeographicScopes, UserRecord, UserStatus } from '../../../models/users.models';
import { UserRole } from '../../../models/auth.models';
import { asRecord, readArray, readBoolean, readFirstString, readOptionalString, readString } from '../../../shared/utils';

const MAX_PAGE_SIZE = 100;

function normalizeScopes(value: unknown, userId: string): UserGeographicScopes {
  const source = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  const regions = Array.isArray(source['regions']) ? source['regions'] : [];
  return {
    userId: String(source['userId'] ?? userId),
    regions: regions
      .map((item) => {
        const region = item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
        return {
          regionId: String(region['regionId'] ?? region['id'] ?? ''),
          code: String(region['code'] ?? ''),
          name: String(region['name'] ?? region['regionName'] ?? ''),
          type: String(region['type'] ?? ''),
        };
      })
      .filter((region) => region.regionId),
  };
}

function normalizeRole(rawRole?: string): UserRole | 'Unknown' {
  const trimmed = rawRole?.trim();
  if (!trimmed) return 'Unknown';
  switch (trimmed.replace(/[\s_-]/g, '').toLowerCase()) {
    case 'systemadmin':
    case 'admin':
    case 'administrator':
      return 'SystemAdmin';
    case 'manager':
    case 'supervisor':
      return 'Manager';
    case 'inspector':
    case 'pilot':
    case 'viewer':
      return 'Inspector';
    case 'analyst':
      return 'Analyst';
    case 'technician':
    case 'maintenancetechnician':
      return 'Technician';
    default:
      return trimmed as UserRole;
  }
}

function mapBackendUser(raw: unknown): UserRecord {
  const item = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  let roles: (UserRole | 'Unknown')[] = [];
  if (Array.isArray(item['roles']) && item['roles'].length > 0) {
    roles = Array.from(new Set(item['roles'].map((entry) => normalizeRole(String(entry)))));
  } else if (item['role']) {
    const single = normalizeRole(String(item['role']));
    roles = single === 'Unknown' ? [] : [single];
  }
  const role: UserRole | 'Unknown' = roles[0] ?? 'Unknown';

  const rawStatus = item['status'] !== undefined && item['status'] !== null ? String(item['status']).trim() : '';

  return {
    id: String(item['id'] ?? ''),
    username: String(item['username'] ?? item['email'] ?? ''),
    fullName: String(item['fullName'] ?? ''),
    email: String(item['email'] ?? ''),
    phone: String(item['phone'] ?? ''),
    role,
    roles,
    status: (rawStatus || 'Unknown') as UserStatus,
    createdAt: item['createdAt'] ? String(item['createdAt']) : undefined,
  };
}

function normalizeTrustedDevices(raw: unknown): readonly TrustedDevice[] {
  const data = unwrapApiData<unknown>(raw);
  const record = asRecord(data);
  const list = Array.isArray(data) ? data : readArray(record?.['items'] ?? record?.['devices']);
  return list
    .map((entry): TrustedDevice => {
      const item = asRecord(entry);
      return {
        id: readString(item, 'id'),
        deviceName: readString(item, 'deviceName'),
        userAgent: readString(item, 'userAgent'),
        ipAddress: readString(item, 'ipAddress'),
        lastUsedAt: readOptionalString(item, 'lastUsedAt'),
        createdAt: readOptionalString(item, 'createdAt'),
        isCurrentDevice: readBoolean(item, 'isCurrentDevice'),
      };
    })
    .filter((device) => device.id.length > 0);
}

/** Returns true when the backend has not implemented trusted-device endpoints yet. */
export function isTrustedDeviceEndpointUnavailable(error: unknown): boolean {
  return error instanceof HttpErrorResponse && (error.status === 404 || error.status === 501);
}

@Injectable({ providedIn: 'root' })
export class UsersApi {
  private readonly http = inject(HttpClient);
  private readonly url = `${environment.apiBaseUrl}/users`;
  private readonly authUrl = `${environment.apiBaseUrl}/auth`;

  /** Every user (GET /users is paged, max 100 per page; SystemAdmin only). */
  getAll(): Observable<readonly UserRecord[]> {
    const page = (number: number) =>
      this.http.get<unknown>(this.url, { params: { page: number, pageSize: MAX_PAGE_SIZE } }).pipe(
        map((value) => {
          const root = asRecord(value);
          const data = unwrapApiData<Record<string, unknown>>(value);
          const list = Array.isArray(data)
            ? data
            : Array.isArray(data?.['items'])
              ? (data['items'] as unknown[])
              : [];
          const pagination = asRecord(data?.['pagination']) ?? asRecord(root?.['pagination']) ?? {};
          const totalPages = Number(pagination['totalPages'] ?? 1) || 1;
          return { page: number, totalPages, items: list.map(mapBackendUser) };
        }),
      );
    return page(1).pipe(
      expand((result) => (result.page < result.totalPages ? page(result.page + 1) : EMPTY)),
      reduce((all, result) => [...all, ...result.items], [] as UserRecord[]),
    );
  }

  getById(id: string): Observable<UserRecord> {
    return this.http.get<unknown>(`${this.url}/${id}`).pipe(
      map((value) => mapBackendUser(unwrapApiData(value))),
    );
  }

  /** GET /users/{id}/geographic-scopes (OperationsService). SystemAdmin/Manager may read anyone's scope. */
  getGeographicScopes(userId: string): Observable<UserGeographicScopes> {
    return this.http.get<unknown>(`${this.url}/${userId}/geographic-scopes`).pipe(
      map((value) => normalizeScopes(unwrapApiData(value), userId)),
    );
  }

  /** PUT /users/{id}/geographic-scopes — replaces the whole scope (empty list removes all). SystemAdmin/Manager only. */
  setGeographicScopes(userId: string, regionIds: readonly string[]): Observable<UserGeographicScopes> {
    return this.http.put<unknown>(`${this.url}/${userId}/geographic-scopes`, { regionIds }).pipe(
      map((value) => normalizeScopes(unwrapApiData(value), userId)),
    );
  }

  getAssignable(): Observable<readonly UserRecord[]> {
    return this.http.get<unknown>(`${this.url}/assignable`).pipe(
      map((value) => {
        const data = unwrapApiData<Record<string, unknown>>(value);
        const list = Array.isArray(data)
          ? data
          : Array.isArray(data?.['items'])
            ? (data['items'] as unknown[])
            : [];
        return list.map(mapBackendUser);
      }),
    );
  }

  create(request: CreateUserRequest): Observable<CreatedUserResponse> {
    const roleValue = request.role === 'Admin' ? 'SystemAdmin' : request.role;
    const email = request.email.trim().toLowerCase();
    const password = request.password || 'Pms@2026!';
    const payload = {
      fullName: request.fullName,
      email,
      phone: request.phone || '',
      password,
      role: roleValue,
      roles: [roleValue],
      emailConfirmed: true,
      isEmailVerified: true,
      emailVerified: true,
      mustChangePassword: true,
      status: 'Active',
    };
    return this.http.post<unknown>(this.url, payload).pipe(
      map((value) => {
        const root = asRecord(value);
        const data = asRecord(unwrapApiData<unknown>(value));
        const userSource = data && 'user' in data ? data['user'] : (data ?? value);
        const user = mapBackendUser(userSource);
        // Nếu Backend tự sinh mật khẩu tạm thời khác với giá trị client gửi lên, ưu tiên hiển thị mật khẩu từ Backend.
        const temporaryPassword =
          readFirstString(data, ['temporaryPassword', 'tempPassword', 'generatedPassword']) ||
          readFirstString(root, ['temporaryPassword', 'tempPassword', 'generatedPassword']);
        const username = readFirstString(data, ['username', 'email']) || user.email;
        return {
          user,
          ...(username ? { username } : {}),
          ...(temporaryPassword ? { temporaryPassword } : {}),
        };
      }),
    );
  }

  update(id: string, request: { role?: UserRecord['role']; status?: UserStatus; fullName?: string; phone?: string }): Observable<UserRecord> {
    const payload: Record<string, unknown> = { ...request };
    if (request.role) {
      const roleValue = request.role === 'Admin' ? 'SystemAdmin' : request.role;
      payload['role'] = roleValue;
      payload['roles'] = [roleValue];
    }
    return this.http.patch<unknown>(`${this.url}/${id}`, payload).pipe(
      map((value) => {
        const data = unwrapApiData(value);
        return mapBackendUser(data);
      }),
    );
  }

  suspend(id: string): Observable<unknown> {
    return this.http.post<unknown>(`${this.url}/${id}/suspend`, {});
  }

  resetPassword(id: string): Observable<{ username: string; temporaryPassword: string }> {
    return this.http.post<unknown>(`${this.url}/${id}/reset-password`, {}).pipe(
      map((value) => unwrapApiData<{ username: string; temporaryPassword: string }>(value)),
    );
  }

  delete(id: string): Observable<unknown> {
    return this.http.delete(`${this.url}/${id}`);
  }

  /** GET /api/v1/auth/trusted-devices — danh sách thiết bị tin cậy của người dùng đang đăng nhập. */
  getMyTrustedDevices(): Observable<readonly TrustedDevice[]> {
    return this.http.get<unknown>(`${this.authUrl}/trusted-devices`).pipe(map(normalizeTrustedDevices));
  }

  /** DELETE /api/v1/auth/trusted-devices/{deviceId} — thu hồi thiết bị tin cậy và phiên đăng nhập tương ứng. */
  revokeMyTrustedDevice(deviceId: string): Observable<void> {
    return this.http
      .delete<unknown>(`${this.authUrl}/trusted-devices/${encodeURIComponent(deviceId)}`)
      .pipe(map(() => undefined));
  }

  /** DELETE /api/v1/auth/trusted-devices — đăng xuất tất cả thiết bị khác. */
  revokeAllOtherMyTrustedDevices(): Observable<void> {
    return this.http.delete<unknown>(`${this.authUrl}/trusted-devices`).pipe(map(() => undefined));
  }

  /** GET /api/v1/users/{id}/trusted-devices (SystemAdmin). */
  getUserTrustedDevices(userId: string): Observable<readonly TrustedDevice[]> {
    return this.http
      .get<unknown>(`${this.url}/${encodeURIComponent(userId)}/trusted-devices`)
      .pipe(map(normalizeTrustedDevices));
  }

  /** DELETE /api/v1/users/{id}/trusted-devices/{deviceId} (SystemAdmin). */
  revokeUserTrustedDevice(userId: string, deviceId: string): Observable<void> {
    return this.http
      .delete<unknown>(`${this.url}/${encodeURIComponent(userId)}/trusted-devices/${encodeURIComponent(deviceId)}`)
      .pipe(map(() => undefined));
  }

  /** DELETE /api/v1/users/{id}/trusted-devices (SystemAdmin). */
  revokeAllUserTrustedDevices(userId: string): Observable<void> {
    return this.http
      .delete<unknown>(`${this.url}/${encodeURIComponent(userId)}/trusted-devices`)
      .pipe(map(() => undefined));
  }
}
