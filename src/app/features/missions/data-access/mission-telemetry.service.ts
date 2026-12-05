import { DestroyRef, Injectable, inject, signal } from '@angular/core';
import mqtt, { type MqttClient } from 'mqtt';
import { environment } from '../../../../environments/environment';

/**
 * Các trường FE hiển thị từ gói drone gửi qua MQTT (topic `drone/{droneCode}/telemetry`), ví dụ:
 * `{ drone_id, latitude, longitude, altitude, speed, battery_voltage, battery_remaining, flight_mode, roll, pitch,
 * yaw, gps_satellites, timestamp }`. Trường thiếu hoặc sai kiểu để `null`.
 */
export interface DroneTelemetry {
  /** `drone_id` */
  readonly droneId: string | null;
  /** `latitude` */
  readonly lat: number | null;
  /** `longitude` */
  readonly lng: number | null;
  /** `altitude` (m) */
  readonly alt: number | null;
  /** `speed` (m/s) */
  readonly speed: number | null;
  /** `battery_voltage` (V) */
  readonly batteryVoltage: number | null;
  /** `battery_remaining` (%) */
  readonly batteryRemaining: number | null;
  /** `timestamp` */
  readonly timestamp: string | null;
}

export type TelemetryConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'error';

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed || null;
}

function readFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function readTimestamp(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  return null;
}

/**
 * Đọc gói telemetry đúng tên trường drone gửi (`drone_id`, `latitude`, `longitude`, `altitude`, `speed`,
 * `battery_voltage`, `battery_remaining`, `timestamp`). Tên trường khác bị bỏ qua; trường thiếu, sai kiểu
 * hoặc tọa độ ngoài phạm vi để `null`.
 */
export function parseTelemetryPayload(raw: string): DroneTelemetry | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  const record = asObject(parsed);
  if (!record) return null;

  const rawLat = readFiniteNumber(record['latitude']);
  const rawLng = readFiniteNumber(record['longitude']);
  const lat = rawLat !== null && rawLat >= -90 && rawLat <= 90 ? rawLat : null;
  const lng = rawLng !== null && rawLng >= -180 && rawLng <= 180 ? rawLng : null;

  return {
    droneId: readText(record['drone_id']),
    lat,
    lng,
    alt: readFiniteNumber(record['altitude']),
    speed: readFiniteNumber(record['speed']),
    batteryVoltage: readFiniteNumber(record['battery_voltage']),
    batteryRemaining: readFiniteNumber(record['battery_remaining']),
    timestamp: readTimestamp(record['timestamp']),
  };
}

@Injectable({ providedIn: 'root' })
export class MissionTelemetryService {
  private readonly destroyRef = inject(DestroyRef);
  private client: MqttClient | null = null;

  private readonly statusState = signal<TelemetryConnectionStatus>('disconnected');
  private readonly telemetryState = signal<DroneTelemetry | null>(null);
  private readonly errorMessageState = signal<string | null>(null);

  readonly status = this.statusState.asReadonly();
  readonly telemetry = this.telemetryState.asReadonly();
  readonly errorMessage = this.errorMessageState.asReadonly();

  constructor() {
    this.destroyRef.onDestroy(() => this.disconnect());
  }

  /**
   * Kết nối thẳng MQTT broker (không qua BE) và nghe topic `drone/{id}/telemetry` cho từng mã định danh thật
   * của UAV trong nhiệm vụ (mã UAV, serial, UID Flight Controller). Gói có `drone_id` không thuộc UAV này bị bỏ qua.
   */
  connect(deviceIds: readonly string[]): void {
    const { brokerUrl, topicTemplate, username, password } = environment.mqttTelemetry;
    if (!brokerUrl) {
      this.statusState.set('error');
      this.errorMessageState.set('Chưa cấu hình MQTT broker.');
      return;
    }
    const expectedIds = deviceIds.map((id) => id.trim()).filter((id) => id.length > 0);
    if (expectedIds.length === 0) {
      this.disconnect();
      this.statusState.set('error');
      this.errorMessageState.set('Nhiệm vụ chưa gán UAV nên chưa nhận được telemetry.');
      return;
    }

    this.disconnect();
    this.statusState.set('connecting');
    this.errorMessageState.set(null);

    const expectedUpperIds = expectedIds.map((id) => id.toUpperCase());
    const targetTopics = expectedIds.map((id) => topicTemplate.replace('{droneCode}', id));
    const client = mqtt.connect(brokerUrl, {
      username: username || undefined,
      password: password || undefined,
      clean: true,
      reconnectPeriod: 5000,
      connectTimeout: 10000,
    });
    this.client = client;

    client.on('connect', () => {
      if (this.client !== client) return;
      this.statusState.set('connected');
      this.errorMessageState.set(null);

      client.subscribe(targetTopics, (err) => {
        if (this.client !== client || !err) return;
        this.statusState.set('error');
        this.errorMessageState.set(err.message || 'Không thể đăng ký topic MQTT.');
      });
    });

    client.on('message', (_topic, payload) => {
      if (this.client !== client) return;
      const normalized = parseTelemetryPayload(payload.toString());
      if (!normalized) return;
      // Không hiển thị vị trí của drone khác lên nhiệm vụ này nếu thiết bị publish nhầm topic.
      const otherDrone =
        normalized.droneId !== null && !expectedUpperIds.includes(normalized.droneId.toUpperCase());
      if (otherDrone) return;
      this.telemetryState.set(normalized);
    });

    client.on('error', (err) => {
      if (this.client !== client) return;
      this.statusState.set('error');
      this.errorMessageState.set(err.message || 'Lỗi kết nối MQTT.');
    });

    client.on('reconnect', () => {
      if (this.client !== client) return;
      this.statusState.set('connecting');
    });

    client.on('close', () => {
      if (this.client !== client) return;
      if (this.statusState() !== 'error') {
        this.statusState.set('disconnected');
      }
    });
  }

  disconnect(): void {
    if (this.client) {
      const activeClient = this.client;
      this.client = null;
      activeClient.end(true);
    }
    this.statusState.set('disconnected');
    this.telemetryState.set(null);
    this.errorMessageState.set(null);
  }
}
