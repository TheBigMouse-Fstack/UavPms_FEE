import { describe, expect, it } from 'vitest';
import { canAccess, ROUTE_ROLES } from './route-access';

describe('canAccess', () => {
  it('applies the same aliases as roleGuard', () => {
    expect(canAccess('SystemAdmin', ['Admin'])).toBe(true);
    expect(canAccess('Administrator', ['SystemAdmin'])).toBe(true);
    expect(canAccess('Supervisor', ['Manager'])).toBe(true);
    expect(canAccess('Pilot', ['Inspector'])).toBe(true);
    expect(canAccess('MaintenanceTechnician', ['Technician'])).toBe(true);
    expect(canAccess('Inspector', ['Inspector'])).toBe(true);
    expect(canAccess('Inspector', ['Admin', 'Manager'])).toBe(false);
    expect(canAccess(undefined, ['Admin'])).toBe(false);
  });

  it('opens GIS to every backend role and keeps pre-mission away from analysts', () => {
    for (const role of ['SystemAdmin', 'Manager', 'Inspector', 'Analyst', 'Technician', 'MaintenanceTechnician']) {
      expect(canAccess(role, ROUTE_ROLES.gis)).toBe(true);
    }
    expect(canAccess('Technician', ROUTE_ROLES.preMission)).toBe(true);
    expect(canAccess('Inspector', ROUTE_ROLES.preMission)).toBe(true);
    expect(canAccess('Analyst', ROUTE_ROLES.preMission)).toBe(false);
  });

  it('opens review and maintenance pages to every backend role', () => {
    for (const role of ['SystemAdmin', 'Manager', 'Analyst', 'Inspector', 'Technician', 'MaintenanceTechnician']) {
      expect(canAccess(role, ROUTE_ROLES.aiReview)).toBe(true);
      expect(canAccess(role, ROUTE_ROLES.maintenance)).toBe(true);
    }
  });

  it('limits Reports to SystemAdmin and Manager', () => {
    for (const role of ['SystemAdmin', 'Manager']) expect(canAccess(role, ROUTE_ROLES.reports)).toBe(true);
    for (const role of ['Analyst', 'Inspector', 'Technician', 'MaintenanceTechnician']) expect(canAccess(role, ROUTE_ROLES.reports)).toBe(false);
  });
});
