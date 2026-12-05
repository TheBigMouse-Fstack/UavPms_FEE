import { HttpErrorResponse } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { Observable, of, Subject, throwError } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import { MissionReport } from '../../../../models/reports.models';
import { ReportsApi } from '../../data-access/reports-api';
import { MissionReportPage } from './mission-report-page';

function setup(response: Observable<MissionReport>) {
  const getMissionReport = vi.fn(() => response);
  TestBed.configureTestingModule({
    imports: [MissionReportPage],
    providers: [
      provideRouter([]),
      { provide: ActivatedRoute, useValue: { paramMap: of(convertToParamMap({ id: 'mission-1' })) } },
      { provide: ReportsApi, useValue: { getMissionReport } },
    ],
  });
  const fixture = TestBed.createComponent(MissionReportPage);
  fixture.detectChanges();
  return { fixture, host: fixture.nativeElement as HTMLElement, getMissionReport };
}

describe('MissionReportPage', () => {
  it('loads the requested mission and renders the backend finding outcome', () => {
    const report = new Subject<MissionReport>();
    const { fixture, host, getMissionReport } = setup(report);
    expect(getMissionReport).toHaveBeenCalledWith('mission-1');
    expect(host.querySelector('[role="status"]')?.textContent).toContain('Đang tải');

    report.next({
      missionCode: 'MS-TEST', title: 'Khảo sát mẫu', findingStatus: 'NoAnomalyDetected',
      sections: [{ title: 'Khí tượng', entries: [{ label: 'Đánh giá', value: 'Đủ điều kiện' }] }],
    });
    report.complete();
    fixture.detectChanges();
    expect(host.textContent).toContain('Không phát hiện bất thường');
    expect(host.textContent).toContain('Đủ điều kiện');
  });

  it.each([
    [403, 'Bạn không có quyền'],
    [501, 'Máy chủ chưa hỗ trợ báo cáo nhiệm vụ.'],
  ])('shows a clear error for HTTP %i and withholds exports', (status, message) => {
    const { host } = setup(throwError(() => new HttpErrorResponse({ status })));
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(message);
    expect(host.textContent).not.toContain('Tải PDF');
    expect(host.textContent).not.toContain('Không phát hiện bất thường');
  });
});
