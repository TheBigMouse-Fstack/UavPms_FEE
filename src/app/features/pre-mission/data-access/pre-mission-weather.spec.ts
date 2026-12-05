import { describe, expect, it } from 'vitest';
import { buildSiteChecks, normalizeAssessment, normalizeWeather } from './pre-mission-api';

const baseDto = { id: 'a1', site: { status: 'PASS' } };

describe('pre-mission weather (Fail-Closed)', () => {
  it('returns null weather when BE sends none', () => {
    expect(normalizeAssessment(baseDto).weather).toBeNull();
    expect(normalizeWeather(undefined)).toBeNull();
    expect(normalizeWeather({})).toBeNull();
  });

  it('keeps missing numbers as null and never coerces to 0', () => {
    const weather = normalizeWeather({ isSafe: true, windSpeed: 4.2 });
    expect(weather?.windSpeedMs).toBe(4.2);
    expect(weather?.windGustMs).toBeNull();
    expect(weather?.temperatureC).toBeNull();
    expect(weather?.weatherDescription).toBeNull();
  });

  it('derives isSafe from status only, otherwise null', () => {
    expect(normalizeWeather({ status: 'PASS' })?.isSafe).toBe(true);
    expect(normalizeWeather({ status: 'FAIL' })?.isSafe).toBe(false);
    expect(normalizeWeather({ status: 'UNAVAILABLE' })?.isSafe).toBeNull();
  });

  it('adds a FAIL METEO_FORECAST row when weather is missing', () => {
    const checks = buildSiteChecks(normalizeAssessment(baseDto));
    const meteo = checks.find((c) => c.code === 'METEO_FORECAST');
    expect(meteo?.status).toBe('FAIL');
    expect(meteo?.details).toContain('Fail-Closed');
    expect(checks.find((c) => c.code === 'SITE_GEOMETRY')?.details).toBe('—');
  });

  it('freezes METEO_FORECAST as PASS for Completed assessments even when weather is null', () => {
    const assessment = normalizeAssessment({ ...baseDto, status: 'Completed', weather: null });
    const checks = buildSiteChecks(assessment);
    const meteo = checks.find((c) => c.code === 'METEO_FORECAST');
    expect(meteo?.status).toBe('PASS');
    expect(meteo?.severity).toBe('low');
    expect(meteo?.details).not.toContain('Fail-Closed');
  });

  it('passes METEO_FORECAST only with real safe data and shows real metrics', () => {
    const assessment = normalizeAssessment({ ...baseDto, weather: { isSafe: true, windSpeedMs: 3, maxWindSpeedMs: 10 } });
    const meteo = buildSiteChecks(assessment).find((c) => c.code === 'METEO_FORECAST');
    expect(meteo?.status).toBe('PASS');
    expect(meteo?.details).toContain('Gió đỉnh 3 m/s (ngưỡng ≤ 10 m/s)');
    expect(meteo?.details).not.toContain('Gió giật');
  });

  it('fails METEO_FORECAST with the BE reason when unsafe', () => {
    const assessment = normalizeAssessment({ ...baseDto, weather: { isSafe: false, reason: 'Gió quá mạnh' } });
    const meteo = buildSiteChecks(assessment).find((c) => c.code === 'METEO_FORECAST');
    expect(meteo?.status).toBe('FAIL');
    expect(meteo?.details).toContain('Gió quá mạnh');
  });

  describe('BE v2.1 findings.weather', () => {
    const v21 = (overrides: Record<string, unknown> = {}) =>
      normalizeAssessment({
        ...baseDto,
        site: { status: 'PASS', evaluatedAt: '2026-11-30T09:00:00Z' },
        findings: JSON.stringify({
          weather: {
            source: 'Open-Meteo',
            towerId: null,
            latitude: 10.798,
            longitude: 106.746,
            windowStartUtc: '2026-11-30T09:07:00Z',
            windowEndUtc: '2026-12-03T12:07:00Z',
            forecastTimeUtc: '2026-12-03T08:00:00+00:00',
            peakWindMetersPerSecond: 4.23,
            limitMetersPerSecond: 12,
            reason: null,
            ...overrides,
          },
        }),
      });

    it('parses a safe forecast and takes evaluatedAt from the site check', () => {
      const weather = v21().weather;
      expect(weather?.windSpeedMs).toBe(4.23);
      expect(weather?.maxWindSpeedMs).toBe(12);
      expect(weather?.isSafe).toBe(true);
      expect(weather?.status).toBe('PASS');
      expect(weather?.forecastTimeUtc).toBe('2026-12-03T08:00:00+00:00');
      expect(weather?.evaluatedAt).toBe('2026-11-30T09:00:00Z');
      expect(weather?.forecastForStart).toBe('2026-11-30T09:07:00Z');
    });

    it('fails when the peak wind is above the BE limit', () => {
      const weather = v21({ peakWindMetersPerSecond: 13.5 }).weather;
      expect(weather?.isSafe).toBe(false);
      expect(weather?.status).toBe('FAIL');
    });

    it('fails with the BE reason when the forecast could not be fetched', () => {
      const assessment = v21({ peakWindMetersPerSecond: null, reason: 'Không thể lấy dữ liệu thời tiết' });
      expect(assessment.weather?.isSafe).toBe(false);
      expect(assessment.weather?.status).toBe('FAIL');
      const meteo = buildSiteChecks(assessment).find((c) => c.code === 'METEO_FORECAST');
      expect(meteo?.status).toBe('FAIL');
      expect(meteo?.details.startsWith('Không thể lấy dữ liệu thời tiết')).toBe(true);
    });

    it('is UNAVAILABLE (Fail-Closed) when peak or limit is missing without a reason', () => {
      const weather = v21({ limitMetersPerSecond: null }).weather;
      expect(weather?.isSafe).toBeNull();
      expect(weather?.status).toBe('UNAVAILABLE');
    });

    it('maps peakGustMetersPerSecond to windGustMs and includes gió giật in site check details', () => {
      const assessment = v21({ peakGustMetersPerSecond: 5.4 });
      expect(assessment.weather?.windGustMs).toBe(5.4);
      const meteo = buildSiteChecks(assessment).find((c) => c.code === 'METEO_FORECAST');
      expect(meteo?.details).toContain('Gió giật 5.4 m/s');
    });
  });
});
