import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter, Router } from '@angular/router';
import {
  AimOutline,
  DownOutline,
  EnvironmentOutline,
  LoadingOutline,
  SearchOutline,
  WarningOutline,
} from '@ant-design/icons-angular/icons';
import { provideNzIcons } from 'ng-zorro-antd/icon';
import { Observable, Subject, of } from 'rxjs';
import { vi } from 'vitest';
import { Auth } from '../../../../core/auth/auth';
import { ActiveLearningGateway } from '../../active-learning/active-learning-gateway';
import { AnomalyApi, AnomalyItem, normalizeAnomalyItem } from '../../data-access/anomaly-api';
import { DetectionReview } from './detection-review';

describe('DetectionReview', () => {
  const setup = (response: Observable<AnomalyItem | null>, role: string) => {
    const paramMap = convertToParamMap({ id: 'anomaly-1' });
    TestBed.configureTestingModule({
      imports: [DetectionReview],
      providers: [
        provideRouter([]),
        provideNzIcons([AimOutline, DownOutline, EnvironmentOutline, LoadingOutline, SearchOutline, WarningOutline]),
        { provide: ActivatedRoute, useValue: { paramMap: of(paramMap), snapshot: { queryParamMap: convertToParamMap({}) } } },
        { provide: Auth, useValue: { user: signal({ role }) } },
        { provide: ActiveLearningGateway, useValue: { enabled: true, statusFor: () => null } },
        {
          provide: AnomalyApi,
          useValue: {
            getAnomalyById: () => response,
            listPending: () => of({ items: [] }),
            validate: () => of(undefined),
            getMissionTargets: () =>
              of([
                { id: 'mt-1', towerId: 'tower-1', towerCode: 'COT-01', sequence: 1, inspectionStatus: 'Pending' },
                { id: 'mt-2', towerId: 'tower-2', towerCode: 'COT-02', sequence: 2, inspectionStatus: 'Pending' },
              ]),
            assignTower: (_id: string, towerId: string) =>
              of({ anomalyId: 'anomaly-1', towerId, towerCode: towerId === 'tower-2' ? 'COT-02' : 'COT-01' }),
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(DetectionReview);
    fixture.detectChanges();
    return fixture;
  };

  const item = (validationStatus: string, missionCode: string | null = 'mission-1') =>
    normalizeAnomalyItem({ id: 'anomaly-1', categoryName: 'Sứ nứt', missionCode, validationStatus });

  const render = (status: string, role = 'Analyst', missionCode: string | null = 'mission-1'): HTMLElement =>
    setup(of(item(status, missionCode)), role).nativeElement;

  it.each(['Confirmed', 'Rejected'])('renders %s as read-only', (status) => {
    const host = render(status);
    expect(host.querySelector('.reviewed-status-text')).toBeTruthy();
    expect(host.querySelector('.review-actions-panel textarea')).toBeNull();
    expect(host.querySelector('.review-actions-panel button')).toBeNull();
    expect(host.textContent).not.toContain('Thẩm định lại');
    expect(host.textContent).not.toContain('Sửa nhãn');
  });

  it('still offers the first review for a pending result in a mission', () => {
    expect(render('Pending').querySelector('.review-actions-panel textarea')).toBeTruthy();
  });

  it('does not offer to review a pending result without a mission', () => {
    expect(render('Pending', 'Analyst', null).querySelector('.review-actions-panel textarea')).toBeNull();
  });

  it('waits for the server when the navigation snapshot still says Pending', () => {
    const previousState: unknown = history.state;
    const response = new Subject<AnomalyItem>();
    history.replaceState({ anomaly: item('Pending') }, '');
    try {
      const fixture = setup(response, 'Analyst');
      const host = fixture.nativeElement as HTMLElement;
      expect(host.querySelector('.review-loading-card')).toBeTruthy();
      expect(host.querySelector('.review-actions-panel textarea')).toBeNull();

      response.next(item('Rejected'));
      response.complete();
      fixture.detectChanges();
      expect(host.querySelector('.reviewed-status-text')).toBeTruthy();
      expect(host.querySelector('.review-actions-panel textarea')).toBeNull();
    } finally {
      history.replaceState(previousState, '');
    }
  });

  it('strips legacy English bracket prefixes from displayed analystNotes', () => {
    const legacy = normalizeAnomalyItem({
      id: 'anomaly-1',
      categoryName: 'Bát cách điện vỡ',
      missionCode: 'mission-1',
      validationStatus: 'Rejected',
      analystNotes: '[False Positive] Bác bỏ nhận diện AI.',
    });
    const host = setup(of(legacy), 'Analyst').nativeElement as HTMLElement;
    const notesText = host.querySelector('.notes-body-text')?.textContent?.trim();
    expect(notesText).toBe('Bác bỏ nhận diện AI.');
    expect(notesText).not.toContain('[False Positive]');
  });

  it('sends clean default Vietnamese reject note without [False Positive] prefix', () => {
    const fixture = setup(of(item('Pending')), 'Analyst');
    vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    const validateSpy = vi.spyOn(TestBed.inject(AnomalyApi), 'validate').mockReturnValue(of(undefined));
    const component = fixture.componentInstance as unknown as {
      openRejectModal(): void;
      confirmReject(): void;
    };

    component.openRejectModal();
    fixture.detectChanges();
    component.confirmReject();

    expect(validateSpy).toHaveBeenCalledWith('anomaly-1', {
      status: 'Rejected',
      analystNotes: 'Bác bỏ nhận diện AI.',
    });
  });

  it('sends custom reject detail verbatim without bracket prefixes', () => {
    const fixture = setup(of(item('Pending')), 'Analyst');
    vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    const validateSpy = vi.spyOn(TestBed.inject(AnomalyApi), 'validate').mockReturnValue(of(undefined));
    const component = fixture.componentInstance as unknown as {
      openRejectModal(): void;
      rejectDetailNotes: { set(v: string): void };
      confirmReject(): void;
    };

    component.openRejectModal();
    component.rejectDetailNotes.set('Bóng đổ từ xà cột.');
    component.confirmReject();

    expect(validateSpy).toHaveBeenCalledWith('anomaly-1', {
      status: 'Rejected',
      analystNotes: 'Bóng đổ từ xà cột.',
    });
  });

  it('renders manual tower assignment panel for Pending anomaly without a tower so analyst can update it', () => {
    const host = setup(of(item('Pending')), 'Analyst').nativeElement as HTMLElement;
    const panel = host.querySelector('app-anomaly-tower-assignment');
    expect(panel).not.toBeNull();
    expect(panel?.textContent).toContain('Chưa gắn cột điện');
    expect(panel?.textContent).not.toContain('Gợi ý cột gần nhất');
  });

  it('filters mission towers inside searchable dropdown and assigns immediately on click', () => {
    const fixture = setup(of(item('Pending')), 'Analyst');
    const assignSpy = vi.spyOn(TestBed.inject(AnomalyApi), 'assignTower');
    const host = fixture.nativeElement as HTMLElement;

    const trigger = host.querySelector('#tower-mission-select-trigger') as HTMLButtonElement | null;
    expect(trigger).not.toBeNull();
    trigger?.click();
    fixture.detectChanges();

    const searchInput = host.querySelector('#tower-mission-search-input') as HTMLInputElement | null;
    expect(searchInput).not.toBeNull();
    if (searchInput) {
      searchInput.value = 'COT-02';
      searchInput.dispatchEvent(new Event('input'));
    }
    fixture.detectChanges();

    const options = host.querySelectorAll('.tower-dropdown-option');
    expect(options.length).toBe(1);
    expect(options[0].textContent).toContain('COT-02');
    (options[0] as HTMLButtonElement).click();
    fixture.detectChanges();

    expect(assignSpy).toHaveBeenCalledWith('anomaly-1', 'tower-2');
    expect(host.querySelector('.tower-current')?.textContent).toContain('COT-02');
  });

  it('renders separate latitude and longitude rows and extracted frame + timestamp for video anomaly without <video>', () => {
    const videoAnomaly = normalizeAnomalyItem({
      id: 'anomaly-1',
      categoryName: 'Rỉ sét bulong',
      missionCode: 'mission-1',
      validationStatus: 'Pending',
      mediaUrl: 'https://cdn.example.com/flight.mp4',
      frameImageUrl: 'https://cdn.example.com/frame-12.jpg',
      timestampSeconds: 75,
      gps: '{"lat":20.844912,"lng":106.688084}',
    });
    const host = setup(of(videoAnomaly), 'Analyst').nativeElement as HTMLElement;

    expect(host.querySelector('video')).toBeNull();
    const img = host.querySelector('.image-canvas-wrapper img') as HTMLImageElement | null;
    expect(img?.getAttribute('src')).toBe('https://cdn.example.com/frame-12.jpg');
    expect(host.textContent).toContain('Vĩ độ (Lat):');
    expect(host.textContent).toContain('20.844912');
    expect(host.textContent).toContain('Kinh độ (Lng):');
    expect(host.textContent).toContain('106.688084');
    expect(host.textContent).toContain('Thời điểm trong video:');
    expect(host.textContent).toContain('75 giây (01:15)');
    expect(host.textContent).not.toContain('Mô hình AI');
  });

  it('labels coordinates with (Tọa độ cột điện) when falling back to assigned tower GPS', () => {
    const missingGps = normalizeAnomalyItem({
      id: 'anomaly-1',
      categoryName: 'Nứt sứ',
      missionCode: 'mission-1',
      validationStatus: 'Pending',
    });
    const fixture = setup(of(missingGps), 'Analyst');
    const component = fixture.componentInstance as unknown as {
      onTowerAssigned(result: { towerId: string; towerCode: string; latitude: number; longitude: number }): void;
    };
    component.onTowerAssigned({
      towerId: 'tower-1',
      towerCode: 'HCM-BT-T01',
      latitude: 10.8105,
      longitude: 106.7091,
    });
    fixture.detectChanges();

    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('10.810500');
    expect(text).toContain('106.709100');
    expect(text).toContain('(Tọa độ cột điện)');
  });
});
