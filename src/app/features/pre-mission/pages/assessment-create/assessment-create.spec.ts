import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import { AssessmentTowerOption, PreMissionAssessment } from '../../../../models/pre-mission.models';
import { LocalMapMode } from '../../../../shared/gis/local-gis';
import { MissionTargetSelection } from '../../../missions/data-access/mission-target-selection';
import { PreMissionApi } from '../../data-access/pre-mission-api';
import {
  addCalendarDays,
  AssessmentCreate,
  buildPlannedEndIso,
  buildPlannedStartIso,
  toVietnamIsoDate,
} from './assessment-create';

function makeTower(overrides: Partial<AssessmentTowerOption> = {}): AssessmentTowerOption {
  return {
    id: 'syn-t1',
    regionId: 'r1',
    towerCode: 'SYN-01',
    latitude: 10.5,
    longitude: 106.5,
    poleType: 'Cột thép',
    ...overrides,
  };
}

describe('AssessmentCreate local-only GIS (FE-REQ-004 PR-1b2)', () => {
  const createComponent = (edit?: Partial<PreMissionAssessment>) => {
    const api = {
      getRegions: vi.fn(() => of([{ id: 'r1', name: 'Khu vực thử nghiệm' }])),
      getRegionTowers: vi.fn(() => of([makeTower()])),
      get: vi.fn(() => of(edit)),
      reEvaluate: vi.fn(() => of(edit)),
      create: vi.fn(),
    };

    TestBed.configureTestingModule({
      imports: [AssessmentCreate],
      providers: [
        provideRouter([]),
        { provide: PreMissionApi, useValue: api },
        {
          provide: MissionTargetSelection,
          useValue: { selected: signal([]), clear: vi.fn() },
        },
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: { queryParamMap: convertToParamMap(edit?.id ? { editId: edit.id } : {}) },
          },
        },
      ],
    });

    const fixture = TestBed.createComponent(AssessmentCreate);
    fixture.detectChanges();
    return {
      fixture,
      api,
      instance: fixture.componentInstance as unknown as Record<string, unknown>,
    };
  };

  it('uses the local schematic fallback without exposing a map mode switch', () => {
    const { fixture, instance } = createComponent();
    const currentMapType = instance['currentMapType'] as () => LocalMapMode;

    // Trong môi trường jsdom không có WebGL, createLocalGisMap tự hạ cấp an toàn sang schematic.
    expect(currentMapType()).toBe('schematic');

    expect((fixture.nativeElement as HTMLElement).querySelector('.map-type-btn')).toBeNull();
  });

  it('lets all four quota inputs stay blank or large until blur and resets nonpositive values to one', () => {
    const { fixture } = createComponent();
    const root = fixture.nativeElement as HTMLElement;
    for (const id of ['inspectorCount', 'analystCount', 'technicianCount', 'maxDronesLimit']) {
      const input = root.querySelector<HTMLInputElement>(`#${id}`)!;
      for (const value of ['', '123', '0', '-3']) {
        input.value = value;
        input.dispatchEvent(new Event('input'));
        fixture.detectChanges();
        expect(input.value).toBe(value);
        input.dispatchEvent(new Event('blur'));
        fixture.detectChanges();
        expect(input.value).toBe(value === '123' ? '123' : '1');
      }
    }
  });

  it('filters malformed coordinates safely without dropping valid synthetic towers or logging', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const { instance } = createComponent();
    const towersSignal = instance['towers'] as { set: (v: readonly AssessmentTowerOption[]) => void };
    const getValidTowers = (instance['getValidTowers'] as () => AssessmentTowerOption[]).bind(instance);

    towersSignal.set([
      makeTower({ id: 'syn-1', towerCode: 'SYN-01', latitude: 10.25, longitude: 106.25 }),
      makeTower({ id: 'bad-nan', towerCode: 'BAD-NAN', latitude: Number.NaN, longitude: 106.25 }),
      makeTower({ id: 'bad-null', towerCode: 'BAD-NULL', latitude: null as unknown as number, longitude: 106.25 }),
      makeTower({ id: 'bad-range', towerCode: 'BAD-RANGE', latitude: 999, longitude: 106.25 }),
      makeTower({ id: 'syn-2', towerCode: 'SYN-02', latitude: 11.25, longitude: 107.25 }),
    ]);

    const valid = getValidTowers();
    expect(valid.map((t) => t.id)).toEqual(['syn-1', 'syn-2']);
    expect(logSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();

    logSpy.mockRestore();
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('switches to local schematic mode automatically when synthetic towers fall outside PMTiles coverage', () => {
    const { instance } = createComponent();
    const towersSignal = instance['towers'] as { set: (v: readonly AssessmentTowerOption[]) => void };
    const setMapType = (instance['setMapType'] as (mode: LocalMapMode) => void).bind(instance);
    const renderMap = (instance['renderMap'] as (fit?: boolean) => void).bind(instance);
    const currentMapType = instance['currentMapType'] as () => LocalMapMode;

    setMapType('pmtiles');
    towersSignal.set([makeTower({ id: 'syn-north', towerCode: 'SYN-N1', latitude: 21.0, longitude: 105.5 })]);
    renderMap(false);

    expect(currentMapType()).toBe('schematic');
  });

  it('builds marker DOM elements with textContent and aria-label without HTML injection', () => {
    const { instance } = createComponent();
    const createMarkerEl = (
      instance['createTowerMarkerElement'] as (tower: AssessmentTowerOption, seq: number | null) => HTMLButtonElement
    ).bind(instance);

    const el = createMarkerEl(makeTower({ towerCode: '<img src=x>', poleType: 'Thép' }), 2);
    expect(el.tagName).toBe('BUTTON');
    expect(el.getAttribute('aria-label')).toContain('Thứ tự #2: <img src=x>');
    expect(el.querySelector('img')).toBeNull();
    expect(el.textContent).toBe('2');
  });

  it('prevents Enter key inside form inputs and selects from submitting the form', () => {
    const { fixture, instance } = createComponent();
    const submitSpy = vi.spyOn(instance as { submit: () => void }, 'submit');
    const root = fixture.nativeElement as HTMLElement;

    const regionSelect = root.querySelector<HTMLSelectElement>('#regionId')!;
    const selectEnter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    regionSelect.dispatchEvent(selectEnter);
    expect(selectEnter.defaultPrevented).toBe(true);

    const quotaInput = root.querySelector<HTMLInputElement>('#inspectorCount')!;
    const inputEnter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    quotaInput.dispatchEvent(inputEnter);
    expect(inputEnter.defaultPrevented).toBe(true);

    expect(submitSpy).not.toHaveBeenCalled();
  });

  it('allows same-day date-only range and validates past, reversed, and invalid dates', () => {
    const { fixture } = createComponent();
    const root = fixture.nativeElement as HTMLElement;
    const startInput = root.querySelector<HTMLInputElement>('#plannedStart')!;
    const endInput = root.querySelector<HTMLInputElement>('#plannedEnd')!;

    startInput.value = '10/12/2099';
    startInput.dispatchEvent(new Event('input'));
    endInput.value = '10/12/2099';
    endInput.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(root.textContent).not.toContain('Ngày kết thúc không được trước ngày bắt đầu.');
    expect(root.textContent).not.toContain('Ngày bắt đầu không được ở trong quá khứ.');

    endInput.value = '09/12/2099';
    endInput.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(root.textContent).toContain('Ngày kết thúc không được trước ngày bắt đầu.');

    startInput.value = '01/01/2020';
    startInput.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(root.textContent).toContain('Ngày bắt đầu không được ở trong quá khứ.');

    startInput.value = '31/02/2099';
    startInput.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(root.textContent).toContain('Ngày bắt đầu không hợp lệ (dd/mm/yyyy).');
  });

  it('requires at least one selected tower in edit mode before calling reEvaluate', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const { fixture, api, instance } = createComponent({
      id,
      regionId: 'r1',
      status: 'Ready',
      assessmentCode: 'PMA-09',
      plannedStart: '2099-11-28T00:00:00Z',
      plannedEnd: '2099-11-28T16:59:59Z',
      towers: [{ id: 'row-1', towerId: 'syn-t1', towerCode: 'SYN-01', sequence: 1 }],
      site: { status: 'PASS' },
    });

    const root = fixture.nativeElement as HTMLElement;
    const clearBtn = Array.from(root.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Bỏ chọn')!;
    clearBtn.click();
    fixture.detectChanges();

    const submitBtn = root.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(submitBtn.disabled).toBe(true);

    (instance['submit'] as () => void)();
    fixture.detectChanges();
    expect(api.reEvaluate).not.toHaveBeenCalled();
  });

  it('locks plannedEnd within 7 days of plannedStart via picker [max], validation, and auto-clamping', () => {
    const { fixture, api, instance } = createComponent();
    const root = fixture.nativeElement as HTMLElement;

    const regionSelect = root.querySelector<HTMLSelectElement>('#regionId')!;
    regionSelect.value = 'r1';
    regionSelect.dispatchEvent(new Event('change'));
    fixture.detectChanges();
    const towerCheckbox = root.querySelector<HTMLInputElement>('.tower-pick-list input[type="checkbox"]')!;
    towerCheckbox.click();
    fixture.detectChanges();

    const startInput = root.querySelector<HTMLInputElement>('#plannedStart')!;
    const endInput = root.querySelector<HTMLInputElement>('#plannedEnd')!;
    const endWrapper = endInput.closest('app-date-input')!;
    const endNativePicker = endWrapper.querySelector<HTMLInputElement>('input[type="date"]')!;

    startInput.value = '10/12/2099';
    startInput.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    expect(endNativePicker.getAttribute('min')).toBe('2099-12-10');
    expect(endNativePicker.getAttribute('max')).toBe('2099-12-17');

    endInput.value = '17/12/2099';
    endInput.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(root.textContent).not.toContain('Ngày kết thúc dự kiến không được vượt quá 7 ngày kể từ ngày bắt đầu.');

    endInput.value = '18/12/2099';
    endInput.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(root.textContent).toContain('Ngày kết thúc dự kiến không được vượt quá 7 ngày kể từ ngày bắt đầu.');
    const form = instance['form'] as { invalid: boolean; hasError: (code: string) => boolean };
    expect(form.invalid).toBe(true);
    expect(form.hasError('endExceedsMaxRange')).toBe(true);
    const submitBtn = root.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    submitBtn.click();
    fixture.detectChanges();
    expect(api.create).not.toHaveBeenCalled();

    // Khi đổi ngày bắt đầu, ngày kết thúc ngoài khung [start, start + 7] được tự co lại trong giới hạn 7 ngày.
    startInput.value = '05/12/2099';
    startInput.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(endInput.value).toBe('12/12/2099');
    expect(root.textContent).not.toContain('Ngày kết thúc dự kiến không được vượt quá 7 ngày kể từ ngày bắt đầu.');

    startInput.value = '15/12/2099';
    startInput.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(endInput.value).toBe('15/12/2099');
  });
});

describe('AssessmentCreate Vietnam date-only ISO helpers', () => {
  it('converts future and same-day dates to UTC boundaries while keeping UTC+7 calendar day intact', () => {
    const morningNow = Date.parse('2026-12-04T02:00:00.000Z'); // 09:00 UTC+7
    expect(buildPlannedStartIso('2026-12-10', morningNow)).toBe('2026-12-10T00:00:00.000Z');
    expect(buildPlannedStartIso('2026-12-04', Date.parse('2026-12-03T22:00:00.000Z'))).toBe(
      '2026-12-04T00:00:00.000Z',
    );
    expect(buildPlannedStartIso('2026-12-04', morningNow)).toBe('2026-12-04T02:15:00.000Z');
    expect(buildPlannedStartIso('2026-12-04', Date.parse('2026-12-04T16:56:00.000Z'))).toBe(
      '2026-12-04T16:59:00.000Z',
    );

    const endIso = buildPlannedEndIso('04/12/2026');
    expect(endIso).toBe('2026-12-04T16:59:59.000Z');
    expect(toVietnamIsoDate(endIso)).toBe('2026-12-04');
    expect(toVietnamIsoDate('2026-12-04T00:00:00.000Z')).toBe('2026-12-04');
    expect(addCalendarDays('28/12/2099', 7)).toBe('2100-01-04');
  });
});
