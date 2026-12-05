import { TestBed } from '@angular/core/testing';
import { MissionTelemetryService, parseTelemetryPayload } from './mission-telemetry.service';

describe('parseTelemetryPayload', () => {
  it('reads the real drone payload captured from the broker', () => {
    // Gói thật trên topic drone/DRONE_01/telemetry (2026-12-05).
    const raw =
      '{"drone_id": "DRONE_01", "latitude": 10.8414489, "longitude": 106.8100321, "altitude": 13.25, ' +
      '"speed": 0.45, "battery_voltage": 16.6, "battery_remaining": 87, "flight_mode": "RTL", "roll": -13.56, ' +
      '"pitch": 6.63, "yaw": 216.11, "gps_satellites": 9, "timestamp": "2026-12-05T10:22:40.136982+00:00"}';

    expect(parseTelemetryPayload(raw)).toEqual({
      droneId: 'DRONE_01',
      lat: 10.8414489,
      lng: 106.8100321,
      alt: 13.25,
      speed: 0.45,
      batteryVoltage: 16.6,
      batteryRemaining: 87,
      timestamp: '2026-12-05T10:22:40.136982+00:00',
    });
  });

  it('ignores field names the drone does not send (lat/lng, nested gps, battery object)', () => {
    const raw = JSON.stringify({
      lat: 10.5,
      lng: 106.6,
      alt: 30,
      gps: { latitude: 10.5, longitude: 106.6 },
      battery: { voltage: 11.4 },
      batteryVoltage: 11.4,
    });

    expect(parseTelemetryPayload(raw)).toEqual({
      droneId: null,
      lat: null,
      lng: null,
      alt: null,
      speed: null,
      batteryVoltage: null,
      batteryRemaining: null,
      timestamp: null,
    });
  });

  it('keeps empty or missing fields as null without inventing default values', () => {
    const raw = JSON.stringify({ drone_id: '', latitude: 10.5, longitude: 106.6 });

    expect(parseTelemetryPayload(raw)).toEqual({
      droneId: null,
      lat: 10.5,
      lng: 106.6,
      alt: null,
      speed: null,
      batteryVoltage: null,
      batteryRemaining: null,
      timestamp: null,
    });
  });

  it('converts numeric timestamps to string and rejects out-of-range or non-numeric coordinates', () => {
    const raw = JSON.stringify({
      latitude: 95,
      longitude: '106.6',
      altitude: 30,
      timestamp: 1764687600,
    });

    expect(parseTelemetryPayload(raw)).toEqual({
      droneId: null,
      lat: null,
      lng: null,
      alt: 30,
      speed: null,
      batteryVoltage: null,
      batteryRemaining: null,
      timestamp: '1764687600',
    });
  });

  it('returns null for invalid JSON or non-object JSON payloads', () => {
    expect(parseTelemetryPayload('{invalid')).toBeNull();
    expect(parseTelemetryPayload('null')).toBeNull();
    expect(parseTelemetryPayload('[1, 2, 3]')).toBeNull();
    expect(parseTelemetryPayload('"hello"')).toBeNull();
  });
});

describe('MissionTelemetryService', () => {
  it('starts in disconnected state with null telemetry and errorMessage, and disconnects cleanly', () => {
    TestBed.configureTestingModule({});
    const service = TestBed.inject(MissionTelemetryService);

    expect(service.status()).toBe('disconnected');
    expect(service.telemetry()).toBeNull();
    expect(service.errorMessage()).toBeNull();

    service.disconnect();
    expect(service.status()).toBe('disconnected');
  });

  it('refuses to connect when the mission UAV has no identifier instead of listening to a fixed drone', () => {
    TestBed.configureTestingModule({});
    const service = TestBed.inject(MissionTelemetryService);

    service.connect(['   ', '']);

    expect(service.status()).toBe('error');
    expect(service.errorMessage()).toBe('Nhiệm vụ chưa gán UAV nên chưa nhận được telemetry.');
  });
});
