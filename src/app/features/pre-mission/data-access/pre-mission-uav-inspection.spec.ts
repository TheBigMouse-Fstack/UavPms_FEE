import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { environment } from '../../../../environments/environment';
import { normalizeAssessment, PreMissionApi } from './pre-mission-api';

describe('Pre-mission UAV technical inspection rule (no 7-day ValidUntil expiry)', () => {
  let api: PreMissionApi;
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting(), PreMissionApi],
    });
    api = TestBed.inject(PreMissionApi);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    http.verify();
  });

  it('keeps UAV ready in getRegionDrones when status is Passed even with past validUntil', () => {
    let drones: readonly { id: string; readiness: string; reasonCode?: string | null }[] = [];
    api.getRegionDrones('r1').subscribe((list) => {
      drones = list;
    });

    const req = http.expectOne((r) => r.url === `${environment.apiBaseUrl}/drones`);
    req.flush([
      {
        id: 'd-pass-old',
        regionId: 'r1',
        code: 'UAV-01',
        name: 'Drone Passed Old Date',
        model: 'M300',
        technicalHealth: 'Healthy',
        operationalStatus: 'Available',
        hasActiveFlightController: true,
        lastTechnicalInspection: { status: 'Passed', validUntil: '2020-01-01T00:00:00Z' },
      },
      {
        id: 'd-fail',
        regionId: 'r1',
        code: 'UAV-02',
        name: 'Drone Failed',
        model: 'M300',
        technicalHealth: 'Healthy',
        operationalStatus: 'Available',
        hasActiveFlightController: true,
        lastTechnicalInspection: { status: 'Failed', validUntil: '2099-01-01T00:00:00Z' },
      },
    ]);

    expect(drones).toEqual([
      expect.objectContaining({ id: 'd-pass-old', readiness: 'Ready', reasonCode: null }),
      expect.objectContaining({
        id: 'd-fail',
        readiness: 'MaintenanceRequired',
        reasonCode: 'NO_VALID_TECHNICAL_INSPECTION',
      }),
    ]);
  });

  it('keeps UAV candidate eligible in normalizeAssessment when status is Passed even with past validUntil', () => {
    const assessment = normalizeAssessment({
      id: 'a-1',
      regionId: 'r1',
      plannedStart: '2026-12-10T09:00:00Z',
      droneCandidates: [
        {
          id: 'cand-1',
          droneId: 'd-pass-old',
          regionId: 'r1',
          uavCode: 'UAV-01',
          model: 'M300',
          isEligible: true,
          isAvailable: true,
          operationalStatus: 'Available',
          technicalHealth: 'Healthy',
          technicalEligibilityStatus: 'Eligible',
          hasActiveFlightController: true,
          lastTechnicalInspection: { status: 'Passed', validUntil: '2020-01-01T00:00:00Z' },
        },
        {
          id: 'cand-2',
          droneId: 'd-failed',
          regionId: 'r1',
          uavCode: 'UAV-02',
          model: 'M300',
          isEligible: true,
          isAvailable: true,
          operationalStatus: 'Available',
          technicalHealth: 'Healthy',
          technicalEligibilityStatus: 'Eligible',
          hasActiveFlightController: true,
          lastTechnicalInspection: { status: 'Failed', validUntil: '2099-01-01T00:00:00Z' },
        },
      ],
    });

    expect(assessment.uavCandidates).toEqual([
      expect.objectContaining({
        id: 'd-pass-old',
        isEligible: true,
        technicalEligibility: 'ELIGIBLE',
        readiness: 'Ready',
        reasonCode: null,
      }),
      expect.objectContaining({
        id: 'd-failed',
        isEligible: false,
        technicalEligibility: 'REQUIRES_INSPECTION',
        readiness: 'MaintenanceRequired',
        reasonCode: 'NO_VALID_TECHNICAL_INSPECTION',
      }),
    ]);
  });
});
