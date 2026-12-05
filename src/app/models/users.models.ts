import { BaseAuditableEntity } from './api.models';
import { UserRole } from './auth.models';

export type UserStatus = 'Active' | 'Inactive' | 'Locked' | 'Unknown';

export interface UserRecord extends BaseAuditableEntity {
  readonly id: string;
  readonly username: string;
  readonly fullName: string;
  readonly email: string;
  readonly phone?: string;
  readonly role: UserRole | 'Unknown';
  readonly roles?: readonly (UserRole | 'Unknown')[];
  readonly status: UserStatus;
  readonly createdAt?: string;
  readonly updatedAt?: string | null;
  readonly createdBy?: string | null;
  readonly updatedBy?: string | null;
}

export interface CreateUserRequest {
  readonly fullName: string;
  readonly email: string;
  readonly phone?: string;
  readonly role: UserRole;
  readonly password?: string;
}

export interface CreatedUserResponse {
  readonly user: UserRecord;
  readonly username?: string;
  readonly temporaryPassword?: string;
}

/** A region in a user's default geographic scope (UserGeographicScopeRegionDto). */
export interface UserScopeRegion {
  readonly regionId: string;
  readonly code: string;
  readonly name: string;
  readonly type: string;
}

/** GET/PUT /users/{id}/geographic-scopes (UserGeographicScopesDto). */
export interface UserGeographicScopes {
  readonly userId: string;
  readonly regions: readonly UserScopeRegion[];
}

/** Trusted device session record for self-service and SystemAdmin revocation. */
export interface TrustedDevice {
  readonly id: string;
  readonly deviceName: string;
  readonly userAgent: string;
  readonly ipAddress: string;
  readonly lastUsedAt: string | null;
  readonly createdAt: string | null;
  readonly isCurrentDevice: boolean;
}

