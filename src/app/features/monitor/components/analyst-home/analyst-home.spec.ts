import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import { Auth } from '../../../../core/auth/auth';
import { AnomalyApi, normalizeAnomalyItem } from '../../../analyst-review/data-access/anomaly-api';
import { Mission } from '../../../../models/missions.models';
import { normalizeMission } from '../../../missions/data-access/missions-api';
import { FIELD_MISSIONS_API } from '../../data-access/field-dashboard';
import { MonitorApi } from '../../data-access/monitor-api';
import { AnalystHome } from './analyst-home';

const anomalies = Array.from({ length: 5 }, (_, i) =>
  normalizeAnomalyItem({ id: `an-${i}`, categoryName: `Ăn mòn ${i}`, towerCode: `T-0${i}`, confidenceScore: 0.9, validationStatus: 'Pending', createdAt: '2026-10-31T01:00:00Z' }),
);

async function setup(missions: readonly Mission[] = []) {
  const missionsApi = { my: vi.fn(() => of(missions)) };
  const anomalyApi = { listPending: vi.fn().mockReturnValue(of({ items: anomalies, totalCount: 17, pageIndex: 1, pageSize: 5, totalPages: 4 })) };
  const monitorApi = {
    getAlerts: vi.fn().mockReturnValue(of([])),
    getRecentDefects: vi.fn().mockReturnValue(
      of({ items: [{ id: 'd1', missionId: 'm1', missionName: 'Tuyến 110kV A', defectType: 'Ăn mòn', detectedAt: '2026-10-30T00:00:00Z' }], page: 1, pageSize: 5, totalCount: 1, totalPages: 1 }),
    ),
  };
  await TestBed.configureTestingModule({
    imports: [AnalystHome],
    providers: [
      provideRouter([]),
      provideHttpClient(),
      provideHttpClientTesting(),
      { provide: AnomalyApi, useValue: anomalyApi },
      { provide: MonitorApi, useValue: monitorApi },
      { provide: FIELD_MISSIONS_API, useValue: missionsApi },
      { provide: Auth, useValue: { user: signal({ id: 'u-analyst', email: 'analyst@evn.vn', fullName: 'Trần Thị Phân Tích', role: 'Analyst', mustChangePassword: false }) } },
    ],
  }).compileComponents();
  const fixture = TestBed.createComponent(AnalystHome);
  fixture.detectChanges();
  await fixture.whenStable();
  return { el: fixture.nativeElement as HTMLElement, anomalyApi, monitorApi, missionsApi };
}

describe('AnalystHome', () => {
  it('shows the pending AI detections count and the top 5 with review links', async () => {
    const { el, anomalyApi } = await setup();
    expect(anomalyApi.listPending).toHaveBeenCalledWith({ pageIndex: 1, pageSize: 5 });
    expect(el.textContent).toContain('Chuyên viên phân tích');

    const pending = el.querySelector('[aria-labelledby="analyst-pending-title"]') as HTMLElement;
    expect(pending.querySelector('.group-count')?.textContent?.trim()).toBe('17');
    const links = Array.from(pending.querySelectorAll('a.action-link')).map((a) => a.getAttribute('href'));
    expect(links).toEqual(['/ai-review/an-0', '/ai-review/an-1', '/ai-review/an-2', '/ai-review/an-3', '/ai-review/an-4']);
    expect(pending.querySelector('header a')?.getAttribute('href')).toBe('/ai-review');
    expect(pending.textContent).toContain('Còn 12 phát hiện khác');
  });

  it('does not render removed emergency alerts panel or links', async () => {
    const { el } = await setup();
    expect(el.querySelector('[aria-labelledby="analyst-emergency-title"]')).toBeNull();
    expect(el.querySelector('a[href="/emergency-alerts"]')).toBeNull();
    expect(el.querySelector('[aria-label="Chờ tôi xác nhận"]')).toBeNull();
  });

  it('lists only my pending mission assignments and links directly to the mission', async () => {
    const pending = (id: string, userId: string, responseStatus: string) => normalizeMission({
      id, title: id, status: 'PendingAcceptance',
      team: [{ userId, status: 'Active', assignmentRole: 'Analyst', responseStatus }],
    });
    const { el, missionsApi } = await setup([
      pending('mine', 'u-analyst', 'Pending'),
      pending('accepted', 'u-analyst', 'Accepted'),
      pending('other', 'another-user', 'Pending'),
    ]);
    expect(missionsApi.my).toHaveBeenCalledOnce();
    const panel = el.querySelector('[aria-label="Chờ tôi xác nhận"]');
    expect([...panel?.querySelectorAll('a') ?? []].map((link) => link.getAttribute('href'))).toEqual(['/missions/mine']);
  });

  it('keeps the system recent-defects table', async () => {
    const { el, monitorApi } = await setup();
    expect(monitorApi.getRecentDefects).toHaveBeenCalledWith(1, 5);
    expect(el.querySelector('app-recent-defects-table')?.textContent).toContain('Tuyến 110kV A');
  });

  it('renders 4 KPI tiles and empty my-missions panel when no missions are assigned', async () => {
    const { el } = await setup();
    const tiles = Array.from(el.querySelectorAll('.count-strip .count-tile'));
    expect(tiles).toHaveLength(4);
    expect(tiles.map((t) => t.querySelector('.tile-label')?.textContent?.trim())).toEqual([
      'Phát hiện AI chờ duyệt',
      'Nhiệm vụ của tôi',
      'Nhiệm vụ đang vận hành',
      'Sự cố ghi nhận hệ thống',
    ]);
    const missionPanel = el.querySelector('[aria-labelledby="analyst-missions-title"]');
    expect(missionPanel?.textContent).toContain('Bạn chưa được phân công nhiệm vụ nào.');
  });

  it('renders active mission KPI counts and up to 5 assigned missions in the right panel', async () => {
    const sampleMissions = [
      { id: 'm-1', missionCode: 'NV-01', title: 'Khảo sát tuyến A', status: 'InProgress', regionName: 'Thủ Đức', plannedStart: '2026-12-06T08:00:00Z', createdAt: '2026-12-01T00:00:00Z' },
      { id: 'm-2', missionCode: 'NV-02', title: 'Khảo sát tuyến B', status: 'Ready', regionName: 'Quận 9', plannedStart: '2026-12-05T08:00:00Z', createdAt: '2026-12-01T00:00:00Z' },
      { id: 'm-3', missionCode: 'NV-03', title: 'Khảo sát tuyến C', status: 'Confirmed', createdAt: '2026-12-04T08:00:00Z' },
      { id: 'm-4', missionCode: 'NV-04', title: 'Khảo sát tuyến D', status: 'PendingAcceptance', createdAt: '2026-12-03T08:00:00Z' },
      { id: 'm-5', missionCode: 'NV-05', title: 'Khảo sát tuyến E', status: 'Completed', createdAt: '2026-12-02T08:00:00Z' },
      { id: 'm-6', missionCode: 'NV-06', title: 'Khảo sát tuyến F', status: 'Cancelled', createdAt: '2026-12-01T08:00:00Z' },
    ] as unknown as readonly Mission[];

    const { el } = await setup(sampleMissions);
    const tileValues = Array.from(el.querySelectorAll('.count-strip .tile-value')).map((n) => n.textContent?.trim());
    expect(tileValues[1]).toBe('6');
    expect(tileValues[2]).toBe('4');

    const missionPanel = el.querySelector('[aria-labelledby="analyst-missions-title"]');
    expect(missionPanel?.querySelector('.group-count')?.textContent?.trim()).toBe('6');
    const items = missionPanel?.querySelectorAll('.item') ?? [];
    expect(items).toHaveLength(5);
    expect(items[0].textContent).toContain('Khảo sát tuyến A');
    expect(items[0].textContent).toContain('NV-01');
    expect(items[0].textContent).toContain('Thủ Đức');
    expect(items[0].querySelector('.mission-status-text')?.textContent?.trim()).toBeTruthy();
    expect(items[0].querySelector('.badge')).toBeNull();
    expect(items[4].querySelector('.mission-status-text')?.textContent?.trim()).toBe('Hoàn thành');
    expect(items[0].querySelector('a[href="/missions/m-1"]')).not.toBeNull();
    expect(missionPanel?.textContent).toContain('Còn 1 nhiệm vụ khác.');
  });
});
