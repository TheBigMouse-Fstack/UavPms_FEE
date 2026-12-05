import { TestBed } from '@angular/core/testing';
import { FormBuilder } from '@angular/forms';
import { describe, expect, it } from 'vitest';
import { droneTechnicalState, inspectionForm, inspectionPayload } from './drone-technical-check';

describe('BIST inspection payload', () => {
  it('marks all 8 metrics as critical', () => {
    const form = inspectionForm(TestBed.inject(FormBuilder));
    form.patchValue({
      batteryPercent: 90,
      batteryVoltage: 24,
      gpsSatelliteCount: 14,
      rfSignalQuality: 90,
      framePassed: true,
      propellersPassed: true,
      motorsPassed: true,
      cameraPassed: true,
    });
    const payload = inspectionPayload(form);
    expect(payload?.metrics).toHaveLength(8);
    expect(payload?.metrics.every((metric) => metric.critical === true)).toBe(true);
  });
});

describe('droneTechnicalState (no 7-day validUntil expiry)', () => {
  const activeFc = { isActive: true, flightControllerUid: 'FC-01' } as Parameters<typeof droneTechnicalState>[0];

  it('marks UAV as ready when latest inspection Passed even if validUntil is past or null', () => {
    expect(
      droneTechnicalState(activeFc, { status: 'Passed', validUntil: '2020-01-01T00:00:00Z' }),
    ).toEqual({ ready: true, label: 'Đạt chuẩn', reason: '' });

    expect(
      droneTechnicalState(activeFc, { status: 'Passed', validUntil: null }),
    ).toEqual({ ready: true, label: 'Đạt chuẩn', reason: '' });
  });

  it('marks UAV as not ready when latest inspection Failed or missing', () => {
    expect(droneTechnicalState(activeFc, { status: 'Failed', validUntil: '2099-01-01T00:00:00Z' }).ready).toBe(false);
    expect(droneTechnicalState(activeFc, null)).toMatchObject({ ready: false, label: 'Chưa kiểm định' });
  });
});
