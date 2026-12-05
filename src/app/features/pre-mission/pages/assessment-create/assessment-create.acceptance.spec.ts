import { HttpErrorResponse } from '@angular/common/http';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter, Router } from '@angular/router';
import { of, throwError } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import { ToastService } from '../../../../core/toast/toast.service';
import { AssessmentTowerOption, PreMissionAssessment } from '../../../../models/pre-mission.models';
import { MissionTargetSelection } from '../../../missions/data-access/mission-target-selection';
import { PreMissionApi } from '../../data-access/pre-mission-api';
import { AssessmentCreate } from './assessment-create';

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

function setupCreate(
  createResult?: ReturnType<typeof of> | ReturnType<typeof throwError>,
  edit?: Partial<PreMissionAssessment>,
  options?: {
    regions?: readonly { id: string; name: string }[];
    towersByRegion?: Readonly<Record<string, readonly AssessmentTowerOption[]>>;
  },
) {
  const defaultTowers = [makeTower()];
  const api = {
    getRegions: vi.fn(() => of(options?.regions ?? [{ id: 'r1', name: 'Khu vực thử nghiệm' }])),
    getRegionTowers: vi.fn((regionId: string) => of(options?.towersByRegion?.[regionId] ?? defaultTowers)),
    get: vi.fn(() => of(edit)),
    reEvaluate: vi.fn(() => of(edit)),
    create: vi.fn(() => createResult ?? of({ id: 'pma-created' })),
  };

  TestBed.configureTestingModule({
    imports: [AssessmentCreate],
    providers: [
      provideRouter([]),
      { provide: PreMissionApi, useValue: api },
      { provide: MissionTargetSelection, useValue: { selected: signal([]), clear: vi.fn() } },
      { provide: ActivatedRoute, useValue: { snapshot: { queryParamMap: convertToParamMap(edit ? { editId: edit.id } : {}) } } },
    ],
  });

  const router = TestBed.inject(Router);
  vi.spyOn(router, 'navigate').mockResolvedValue(true);

  const fixture = TestBed.createComponent(AssessmentCreate);
  fixture.detectChanges();
  return { fixture, api };
}

describe('AssessmentCreate Acceptance (MF01 Count-Only UAV)', () => {
  it('shows the same validation error again after its toast closes', () => {
    const { fixture } = setupCreate();
    const toast = TestBed.inject(ToastService);
    fixture.componentInstance['submit']();
    fixture.detectChanges();
    const first = toast.toasts()[0];
    expect(first?.type).toBe('error');

    toast.dismiss(first.id);
    fixture.componentInstance['submit']();
    fixture.detectChanges();
    expect(toast.toasts()).toHaveLength(1);
    expect(toast.toasts()[0].message).toBe(first.message);
  });

  it('prefills the saved scope with date-only inputs and enables editing region, dates, towers, and quotas', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const { fixture, api } = setupCreate(undefined, {
      id,
      regionId: 'r1',
      status: 'Ready',
      assessmentCode: 'PMA-01',
      plannedStart: '2099-11-28T01:00:00Z',
      plannedEnd: '2099-11-28T05:00:00Z',
      inspectorCount: 2,
      analystCount: 3,
      technicianCount: 1,
      maxDronesLimit: 2,
      towers: [{ id: 'row-1', towerId: 'syn-t1', towerCode: 'SYN-01', sequence: 1 }],
      site: { status: 'PASS', reason: 'Điều kiện phù hợp.' },
    });
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('input[type="datetime-local"]')).toBeNull();

    const regionSelect = el.querySelector<HTMLSelectElement>('#regionId');
    const startInput = el.querySelector<HTMLInputElement>('#plannedStart');
    const endInput = el.querySelector<HTMLInputElement>('#plannedEnd');
    const towerCheckbox = el.querySelector<HTMLInputElement>('.tower-pick-item input[type="checkbox"]');
    const maxDronesInput = el.querySelector<HTMLInputElement>('#maxDronesLimit');

    expect(regionSelect?.value).toBe('r1');
    expect(regionSelect?.disabled).toBe(false);
    expect(startInput?.value).toBe('28/11/2099');
    expect(startInput?.disabled).toBe(false);
    expect(endInput?.value).toBe('28/11/2099');
    expect(endInput?.disabled).toBe(false);
    expect(towerCheckbox?.checked).toBe(true);
    expect(towerCheckbox?.disabled).toBe(false);
    expect(maxDronesInput?.value).toBe('2');
    expect(maxDronesInput?.disabled).toBe(false);
    expect(el.textContent).toContain('Điều kiện phù hợp.');

    el.querySelector<HTMLButtonElement>('button[type="submit"]')?.click();
    expect(api.reEvaluate).toHaveBeenCalledWith(id, {
      regionId: 'r1',
      plannedStart: '2099-11-28T00:00:00.000Z',
      plannedEnd: '2099-11-28T16:59:59.000Z',
      towerIds: ['syn-t1'],
      inspectorCount: 2,
      analystCount: 3,
      technicianCount: 1,
      maxDronesLimit: 2,
    });
    expect(api.create).not.toHaveBeenCalled();
  });

  it('allows updating maxDronesLimit count during edit mode and forwards it to re-evaluate', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const { fixture, api } = setupCreate(undefined, {
      id,
      regionId: 'r1',
      status: 'Ready',
      plannedStart: '2099-11-28T01:00:00Z',
      plannedEnd: '2099-11-28T05:00:00Z',
      maxDronesLimit: 1,
      towers: [{ id: 'row-1', towerId: 'syn-t1', towerCode: 'SYN-01', sequence: 1 }],
      site: { status: 'PASS' },
    });
    const el = fixture.nativeElement as HTMLElement;
    const maxDronesInput = el.querySelector<HTMLInputElement>('#maxDronesLimit')!;
    maxDronesInput.value = '3';
    maxDronesInput.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    el.querySelector<HTMLButtonElement>('button[type="submit"]')?.click();
    expect(api.reEvaluate).toHaveBeenCalledWith(id, {
      regionId: 'r1',
      plannedStart: '2099-11-28T00:00:00.000Z',
      plannedEnd: '2099-11-28T16:59:59.000Z',
      towerIds: ['syn-t1'],
      inspectorCount: 1,
      analystCount: 1,
      technicianCount: 1,
      maxDronesLimit: 3,
    });
  });

  it('allows changing region, date-only window, tower list/order, and quotas during edit mode', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const { fixture, api } = setupCreate(
      undefined,
      {
        id,
        regionId: 'r1',
        status: 'NotReady',
        assessmentCode: 'PMA-02',
        plannedStart: '2099-11-28T01:00:00Z',
        plannedEnd: '2099-11-28T05:00:00Z',
        inspectorCount: 1,
        analystCount: 1,
        technicianCount: 1,
        maxDronesLimit: 1,
        towers: [{ id: 'row-1', towerId: 'r1-t1', towerCode: 'R1-01', sequence: 1 }],
        site: { status: 'FAIL', reason: 'Cần đổi khu vực và ngày bay.' },
      },
      {
        regions: [
          { id: 'r1', name: 'Khu vực 1' },
          { id: 'r2', name: 'Khu vực 2' },
        ],
        towersByRegion: {
          r1: [makeTower({ id: 'r1-t1', regionId: 'r1', towerCode: 'R1-01' })],
          r2: [
            makeTower({ id: 'r2-t1', regionId: 'r2', towerCode: 'R2-01' }),
            makeTower({ id: 'r2-t2', regionId: 'r2', towerCode: 'R2-02' }),
          ],
        },
      },
    );

    const el = fixture.nativeElement as HTMLElement;
    const regionSelect = el.querySelector<HTMLSelectElement>('#regionId')!;
    regionSelect.value = 'r2';
    regionSelect.dispatchEvent(new Event('change'));
    fixture.detectChanges();

    const startInput = el.querySelector<HTMLInputElement>('#plannedStart')!;
    startInput.value = '02/12/2099';
    startInput.dispatchEvent(new Event('input'));

    const endInput = el.querySelector<HTMLInputElement>('#plannedEnd')!;
    endInput.value = '05/12/2099';
    endInput.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    const checkboxes = el.querySelectorAll<HTMLInputElement>('.tower-pick-item input[type="checkbox"]');
    expect(checkboxes).toHaveLength(2);
    expect(checkboxes[0]?.checked).toBe(false);
    checkboxes[1]?.click();
    checkboxes[0]?.click();
    fixture.detectChanges();

    const inspectorInput = el.querySelector<HTMLInputElement>('#inspectorCount')!;
    inspectorInput.value = '2';
    inspectorInput.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    el.querySelector<HTMLButtonElement>('button[type="submit"]')?.click();
    expect(api.reEvaluate).toHaveBeenCalledWith(id, {
      regionId: 'r2',
      plannedStart: '2099-12-02T00:00:00.000Z',
      plannedEnd: '2099-12-05T16:59:59.000Z',
      towerIds: ['r2-t2', 'r2-t1'],
      inspectorCount: 2,
      analystCount: 1,
      technicianCount: 1,
      maxDronesLimit: 1,
    });
  });

  it('submits 3 role headcounts and maxDronesLimit count without individual drone checkboxes or BIST controls', () => {
    const { fixture, api } = setupCreate();
    const el = fixture.nativeElement as HTMLElement;

    expect(el.querySelector('[data-testid="bist-manual-form"]')).toBeNull();
    expect(el.querySelector('[data-testid="fc-connect-btn"]')).toBeNull();

    const regionSelect = el.querySelector<HTMLSelectElement>('#regionId')!;
    regionSelect.value = 'r1';
    regionSelect.dispatchEvent(new Event('change'));
    fixture.detectChanges();

    expect(el.querySelector('[data-testid^="drone-option-"]')).toBeNull();
    expect(el.querySelector('.drone-selection-block')).toBeNull();

    el.querySelector<HTMLInputElement>('.tower-pick-item input[type="checkbox"]')!.click();

    const inspectorInput = el.querySelector<HTMLInputElement>('#inspectorCount')!;
    const analystInput = el.querySelector<HTMLInputElement>('#analystCount')!;
    const technicianInput = el.querySelector<HTMLInputElement>('#technicianCount')!;
    const maxDronesInput = el.querySelector<HTMLInputElement>('#maxDronesLimit')!;
    inspectorInput.value = '2';
    inspectorInput.dispatchEvent(new Event('input'));
    analystInput.value = '1';
    analystInput.dispatchEvent(new Event('input'));
    technicianInput.value = '2';
    technicianInput.dispatchEvent(new Event('input'));
    maxDronesInput.value = '2';
    maxDronesInput.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    el.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    fixture.detectChanges();

    expect(api.create).toHaveBeenCalledTimes(1);
    const payload = (api.create.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(payload['inspectorCount']).toBe(2);
    expect(payload['analystCount']).toBe(1);
    expect(payload['technicianCount']).toBe(2);
    expect(payload['maxDronesLimit']).toBe(2);
    expect(payload['droneIds']).toBeUndefined();
  });

  it('preserves form input and shows a shared error toast for rejected submissions', () => {
    const { fixture } = setupCreate(
      throwError(
        () =>
          new HttpErrorResponse({
            status: 409,
            error: { errorCode: 'DRONE_NOT_READY', message: 'DRONE_NOT_READY: internal-debug' },
          }),
      ),
    );
    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).not.toContain('N/A');

    const regionSelect = el.querySelector<HTMLSelectElement>('#regionId')!;
    regionSelect.value = 'r1';
    regionSelect.dispatchEvent(new Event('change'));
    fixture.detectChanges();

    el.querySelector<HTMLInputElement>('.tower-pick-item input[type="checkbox"]')!.click();
    const inspectorInput = el.querySelector<HTMLInputElement>('#inspectorCount')!;
    inspectorInput.value = '3';
    inspectorInput.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    el.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    fixture.detectChanges();

    const feedback = TestBed.inject(ToastService).toasts().find((toast) => toast.type === 'error');
    expect(feedback?.message).toContain('Đạt chuẩn');
    expect(feedback?.message).not.toContain('internal-debug');
    expect(inspectorInput.value).toBe('3');
  });
});
