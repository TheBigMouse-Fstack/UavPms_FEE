import { signal, WritableSignal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router } from '@angular/router';
import { of, Subject, throwError } from 'rxjs';
import { Auth } from '../../../../core/auth/auth';
import { GisAnomalyFeature, GisApi, GisDataSnapshot } from '../../data-access/gis-api';
import { MissionTargetSelection } from '../../../missions/data-access/mission-target-selection';
import { GeoJsonPolygon, SelectableAsset } from '../../../../models/assets.models';
import { GisMonitoring, rectangleToPolygon } from './gis-monitoring';

interface GisHarness {
  loadGisData(): void;
  loading(): boolean;
  error(): string;
  towers(): readonly unknown[];
  startDrawing(mode: 'rectangle' | 'polygon'): void;
  startEditing(): void;
  completeEditedGeometry(geometry: GeoJsonPolygon): void;
  clearBoundary(): void;
  redraw(): void;
  onKeydown(event: KeyboardEvent): void;
  resolveGeometry(geometry: GeoJsonPolygon): void;
  toggleSelectionTool(): void;
  closeSelectionPopup(): void;
  drawMode(): string;
  uxState(): string;
  hasBoundary(): boolean;
  showSelectionPopup(): boolean;
  drawingInstruction(): string;
  missionCtaLabel(): string;
  popupTitle(): string;
  spatialAssets(): readonly SelectableAsset[];
  spatialMessage(): string;
  addAllSpatialAssets(): void;
  toggleAsset(asset: SelectableAsset): void;
  canCreateMission(): boolean;
  canReviewAnomalies(): boolean;
  inspectAsset(asset: SelectableAsset): void;
  selectedEntity(): unknown;
  createMission(): void;
  filteredAnomalies(): readonly unknown[];
  activeDefectsCount(): number;
  openAnomaliesForTower(towerId: string, towerCode?: string): number;
  anomaliesForTower(towerId: string, towerCode?: string): readonly unknown[];
  needsAiReview(anomaly: unknown): boolean;
  statusFilter: { (): string; set(v: string): void };
  navigateToReview(anomalyId: string, anomalyFeature?: unknown): void;
}

describe('GisMonitoring tower selection', () => {
  let fixture: ComponentFixture<GisMonitoring>;
  let api: { spatialQuery: ReturnType<typeof vi.fn>; getAllGisData: ReturnType<typeof vi.fn>; getRegions: ReturnType<typeof vi.fn> };
  let router: { navigate: ReturnType<typeof vi.fn> };
  let store: MissionTargetSelection;
  let authMock: { user: WritableSignal<{ id: string; email: string; role: string } | null> };
  const asset: SelectableAsset = { towerId: 'a1', code: 'A-1', name: 'A-1', latitude: 21, longitude: 105 };
  const polygon: GeoJsonPolygon = { type: 'Polygon', coordinates: [[[105, 21], [106, 21], [106, 22], [105, 21]]] };

  it('converts a rectangle to a closed GeoJSON Polygon with [lng, lat] order', () => {
    const result = rectangleToPolygon({ lat: 22, lng: 106 }, { lat: 21, lng: 105 });
    expect(result).toEqual({
      type: 'Polygon', coordinates: [[[105, 21], [106, 21], [106, 22], [105, 22], [105, 21]]],
    });
    // Verify [lng, lat] order: first element is longitude
    const firstCoord = result.coordinates[0][0];
    expect(firstCoord[0]).toBe(105); // longitude first
    expect(firstCoord[1]).toBe(21);  // latitude second
    // Verify polygon closure: first coord === last coord
    expect(result.coordinates[0][0]).toEqual(result.coordinates[0][result.coordinates[0].length - 1]);
  });

  beforeEach(() => {
    api = { spatialQuery: vi.fn().mockReturnValue(of([asset])), getAllGisData: vi.fn(), getRegions: vi.fn().mockReturnValue(of([])) };
    router = { navigate: vi.fn() };
    authMock = { user: signal<{ id: string; email: string; role: string } | null>({ id: 'u1', email: 'manager@evn.vn', role: 'Manager' }) };

    TestBed.configureTestingModule({
      imports: [GisMonitoring],
      providers: [
        { provide: ActivatedRoute, useValue: { snapshot: { queryParams: {}, params: {} } } },
        { provide: GisApi, useValue: api },
        { provide: Router, useValue: router },
        { provide: Auth, useValue: authMock },
      ],
    });
    fixture = TestBed.createComponent(GisMonitoring);
    store = TestBed.inject(MissionTargetSelection);
    store.clear();
  });

  it('popup is NOT permanently visible', () => {
    const component = fixture.componentInstance as unknown as GisHarness;
    expect(component.showSelectionPopup()).toBe(false);
    expect(component.uxState()).toBe('idle');
  });

  it('keeps map tools visible without a manual base map switch', () => {
    api.getAllGisData.mockReturnValue(of({ towers: [], anomalies: [], alerts: [] }));
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    expect(root.querySelector('.gis-map-type-switcher')).toBeNull();
    expect(root.querySelector('.gis-floating-toolbar')?.textContent).toContain('Căn giữa');
  });

  it('toggleSelectionTool opens the popup and sets ux to choosing', () => {
    const component = fixture.componentInstance as unknown as GisHarness;
    component.toggleSelectionTool();
    expect(component.showSelectionPopup()).toBe(true);
    expect(component.uxState()).toBe('choosing');
  });

  it('toggleSelectionTool closes the popup when already open', () => {
    const component = fixture.componentInstance as unknown as GisHarness;
    component.toggleSelectionTool();
    expect(component.showSelectionPopup()).toBe(true);
    component.toggleSelectionTool();
    expect(component.showSelectionPopup()).toBe(false);
  });

  it('queries and displays towers for a completed polygon', () => {
    const component = fixture.componentInstance as unknown as GisHarness;
    component.resolveGeometry(polygon);
    expect(api.spatialQuery).toHaveBeenCalledWith({ geometry: polygon });
    expect(component.spatialAssets()).toEqual([asset]);
    expect(component.popupTitle()).toBe('Cột điện trong vùng (1)');
  });

  it('enters rectangle drawing mode with contextual instructions and Escape cancels it', () => {
    const component = fixture.componentInstance as unknown as GisHarness;
    component.toggleSelectionTool();
    component.startDrawing('rectangle');
    expect(component.drawMode()).toBe('rectangle');
    expect(component.uxState()).toBe('drawing-rectangle');
    expect(component.drawingInstruction()).toContain('Nhấn và kéo');
    component.onKeydown(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(component.drawMode()).toBe('none');
    expect(component.uxState()).toBe('choosing');
  });

  it('enters polygon drawing mode with multi-line instructions', () => {
    const component = fixture.componentInstance as unknown as GisHarness;
    component.toggleSelectionTool();
    component.startDrawing('polygon');
    expect(component.drawMode()).toBe('polygon');
    expect(component.uxState()).toBe('drawing-polygon');
    expect(component.drawingInstruction()).toContain('Nhấp để đặt từng điểm');
    expect(component.drawingInstruction()).toContain('Nhấp điểm đầu để hoàn tất');
  });

  it('completing polygon drawing exits drawing mode and keeps the geometry', () => {
    const component = fixture.componentInstance as unknown as GisHarness;
    component.startDrawing('polygon');
    component.resolveGeometry(polygon);
    expect(component.drawMode()).toBe('none');
    expect(component.hasBoundary()).toBe(true);
    expect(api.spatialQuery).toHaveBeenCalledOnce();
  });

  it('activates edit mode and reruns the query when editing completes', () => {
    const component = fixture.componentInstance as unknown as GisHarness;
    component.resolveGeometry(polygon);
    component.startEditing();
    expect(component.uxState()).toBe('editing');
    component.completeEditedGeometry({ type: 'Polygon', coordinates: [[[105, 21], [107, 21], [107, 22], [105, 21]]] });
    expect(api.spatialQuery).toHaveBeenCalledTimes(2);
    expect(component.uxState()).toBe('success');
  });

  it('adds without duplicates and supports deselection', () => {
    const component = fixture.componentInstance as unknown as GisHarness;
    component.resolveGeometry(polygon);
    component.addAllSpatialAssets();
    component.addAllSpatialAssets();
    expect(store.count()).toBe(1);
    component.toggleAsset(asset);
    expect(store.count()).toBe(0);
  });

  it('deduplicates candidates returned by the API', () => {
    const component = fixture.componentInstance as unknown as GisHarness;
    api.spatialQuery.mockReturnValueOnce(of([asset, asset]));
    component.resolveGeometry(polygon);
    expect(component.spatialAssets()).toEqual([asset]);
  });

  it('inspectAsset opens the tower drawer without the legacy Cảnh báo khẩn cấp row', () => {
    api.getAllGisData.mockReturnValue(of({ towers: [], anomalies: [], alerts: [] }));
    fixture.detectChanges();
    const component = fixture.componentInstance as unknown as GisHarness;
    component.resolveGeometry(polygon);
    expect(component.selectedEntity()).toBeNull();
    component.inspectAsset(asset);
    fixture.detectChanges();
    const selected = component.selectedEntity() as { type: string; data: { towerCode: string } };
    expect(selected).not.toBeNull();
    expect(selected.type).toBe('tower');
    expect(selected.data.towerCode).toBe('A-1');
    const drawerText = (fixture.nativeElement as HTMLElement).querySelector('.gis-detail-drawer')?.textContent ?? '';
    expect(drawerText).toContain('A-1');
    expect(drawerText).not.toContain('Cảnh báo khẩn cấp');
  });

  it('CREATE_MISSION permission check allows Admin and Manager', () => {
    const component = fixture.componentInstance as unknown as GisHarness;
    authMock.user.set({ id: 'u1', email: 'admin@evn.vn', role: 'Admin' });
    expect(component.canCreateMission()).toBe(true);

    authMock.user.set({ id: 'u2', email: 'manager@evn.vn', role: 'Manager' });
    expect(component.canCreateMission()).toBe(true);
  });

  it('CREATE_MISSION permission check disallows Inspector, Analyst, Technician, Viewer', () => {
    const component = fixture.componentInstance as unknown as GisHarness;
    authMock.user.set({ id: 'u3', email: 'inspector@evn.vn', role: 'Inspector' });
    expect(component.canCreateMission()).toBe(false);

    authMock.user.set({ id: 'u4', email: 'analyst@evn.vn', role: 'Analyst' });
    expect(component.canCreateMission()).toBe(false);

    authMock.user.set({ id: 'u5', email: 'tech@evn.vn', role: 'Technician' });
    expect(component.canCreateMission()).toBe(false);
  });

  it('offers the AI review link to every role allowed on /ai-review', () => {
    const component = fixture.componentInstance as unknown as GisHarness;
    for (const role of ['Admin', 'Manager', 'Analyst', 'Inspector', 'Technician', 'MaintenanceTechnician']) {
      authMock.user.set({ id: 'u', email: 'x@evn.vn', role });
      expect(component.canReviewAnomalies()).toBe(true);
    }
    authMock.user.set({ id: 'u', email: 'x@evn.vn', role: 'Viewer' });
    expect(component.canReviewAnomalies()).toBe(false);
  });

  it('createMission opens a pre-mission assessment when towers are selected', () => {
    const component = fixture.componentInstance as unknown as GisHarness;
    component.resolveGeometry(polygon);
    component.addAllSpatialAssets();
    expect(store.count()).toBe(1);
    component.createMission();
    expect(router.navigate).toHaveBeenCalledWith(['/pre-mission/new']);
    // Target asset IDs remain stored in targetSelection
    expect(store.selected()[0].towerId).toBe('a1');
  });

  it('clears region candidates without removing confirmed mission targets', () => {
    const component = fixture.componentInstance as unknown as GisHarness;
    component.resolveGeometry(polygon);
    component.addAllSpatialAssets();
    component.clearBoundary();
    expect(component.spatialAssets()).toEqual([]);
    expect(component.hasBoundary()).toBe(false);
    expect(store.count()).toBe(1);
  });

  it('redraw clears candidates and geometry but preserves confirmed targets', () => {
    const component = fixture.componentInstance as unknown as GisHarness;
    component.toggleSelectionTool();
    component.resolveGeometry(polygon);
    component.addAllSpatialAssets();
    component.redraw();
    expect(component.spatialAssets()).toEqual([]);
    expect(component.hasBoundary()).toBe(false);
    expect(component.uxState()).toBe('choosing');
    expect(store.count()).toBe(1);
  });

  it('reflects the selected count in the mission CTA', () => {
    const component = fixture.componentInstance as unknown as GisHarness;
    expect(component.missionCtaLabel()).toBe('Lập đánh giá tiền bay');
    store.add({ towerId: asset.towerId, towerCode: asset.code, latitude: asset.latitude, longitude: asset.longitude });
    expect(component.missionCtaLabel()).toBe('Lập đánh giá tiền bay (1)');
  });

  it('handles empty results as a distinct state from API errors', () => {
    const component = fixture.componentInstance as unknown as GisHarness;

    // Empty result (0 assets)
    api.spatialQuery.mockReturnValueOnce(of([]));
    component.resolveGeometry(polygon);
    expect(component.spatialMessage()).toContain('Không có cột điện');
    expect(component.uxState()).toBe('empty');

    // API error
    api.spatialQuery.mockReturnValueOnce(throwError(() => ({ status: 500 })));
    component.resolveGeometry(polygon);
    expect(component.spatialMessage()).toContain('Không thể truy vấn cột điện trong vùng');
    expect(component.uxState()).toBe('error');
  });

  it('preserves geometry after API error', () => {
    const component = fixture.componentInstance as unknown as GisHarness;
    api.spatialQuery.mockReturnValueOnce(throwError(() => ({ status: 500 })));
    component.resolveGeometry(polygon);
    expect(component.uxState()).toBe('error');
    expect(component.hasBoundary()).toBe(true);
    expect(component.spatialMessage()).toContain('Không thể truy vấn cột điện trong vùng');
  });

  it('closeSelectionPopup during drawing cancels unfinished geometry', () => {
    const component = fixture.componentInstance as unknown as GisHarness;
    component.toggleSelectionTool();
    component.startDrawing('rectangle');
    expect(component.drawMode()).toBe('rectangle');
    component.closeSelectionPopup();
    expect(component.showSelectionPopup()).toBe(false);
    expect(component.drawMode()).toBe('none');
  });

  it('closeSelectionPopup with existing geometry just closes popup', () => {
    const component = fixture.componentInstance as unknown as GisHarness;
    component.toggleSelectionTool();
    component.resolveGeometry(polygon);
    expect(component.hasBoundary()).toBe(true);
    component.closeSelectionPopup();
    expect(component.showSelectionPopup()).toBe(false);
    expect(component.hasBoundary()).toBe(true);
  });

  it('toggleSelectionTool reopens popup for existing region', () => {
    const component = fixture.componentInstance as unknown as GisHarness;
    component.toggleSelectionTool();
    component.resolveGeometry(polygon);
    expect(component.uxState()).toBe('success');
    component.closeSelectionPopup();
    component.toggleSelectionTool();
    expect(component.showSelectionPopup()).toBe(true);
    expect(component.uxState()).toBe('success');
  });

  it('spatial query sends valid GeoJSON with [lng, lat] coordinate order', () => {
    const component = fixture.componentInstance as unknown as GisHarness;
    const geo: GeoJsonPolygon = { type: 'Polygon', coordinates: [[[105.5, 21.0], [106.0, 21.0], [106.0, 21.5], [105.5, 21.5], [105.5, 21.0]]] };
    component.resolveGeometry(geo);
    const call = api.spatialQuery.mock.calls[0][0] as { geometry: GeoJsonPolygon };
    expect(call.geometry.coordinates[0][0][0]).toBe(105.5);
    expect(call.geometry.coordinates[0][0][1]).toBe(21.0);
    const ring = call.geometry.coordinates[0];
    expect(ring[0]).toEqual(ring[ring.length - 1]);
  });

  it('supports polygons with arbitrary number of vertices (> 3 points) and closes properly', () => {
    const component = fixture.componentInstance as unknown as GisHarness & {
      polygonVertices: { set(v: { lat: number; lng: number }[]): void; (): { lat: number; lng: number }[] };
      completePolygon(): void;
    };
    component.startDrawing('polygon');
    const fivePoints = [
      { lat: 21.0, lng: 105.0 },
      { lat: 21.0, lng: 106.0 },
      { lat: 21.5, lng: 106.5 },
      { lat: 22.0, lng: 106.0 },
      { lat: 21.8, lng: 105.2 },
    ];
    component.polygonVertices.set(fivePoints);
    expect(component.polygonVertices().length).toBe(5);

    component.completePolygon();
    expect(api.spatialQuery).toHaveBeenCalledOnce();
    const call = api.spatialQuery.mock.calls[0][0] as { geometry: GeoJsonPolygon };
    expect(call.geometry.coordinates[0].length).toBe(6);
    expect(call.geometry.coordinates[0][0]).toEqual([105.0, 21.0]);
    expect(call.geometry.coordinates[0][5]).toEqual([105.0, 21.0]);
  });

  it('keeps GIS empty while loading and distinguishes successful empty data', () => {
    const pending = new Subject<GisDataSnapshot>();
    api.getAllGisData.mockReturnValue(pending);
    const component = fixture.componentInstance as unknown as GisHarness;
    component.loadGisData();
    expect(component.loading()).toBe(true);
    expect(component.towers()).toEqual([]);
    pending.next({ towers: [], anomalies: [], alerts: [] });
    pending.complete();
    expect(component.loading()).toBe(false);
    expect(component.error()).toBe('');
    expect(component.towers()).toEqual([]);
  });

  it.each([403, 500])('shows a distinct GIS failure for status %s without markers', (status) => {
    api.getAllGisData.mockReturnValue(throwError(() => ({ status })));
    const component = fixture.componentInstance as unknown as GisHarness;
    component.loadGisData();
    expect(component.loading()).toBe(false);
    expect(component.towers()).toEqual([]);
    expect(component.error()).toContain(status === 403 ? '403' : 'Không thể tải');
  });

  it('reloads GIS data for the selected region and scopes the spatial query to it', () => {
    api.getAllGisData.mockReturnValue(of({ towers: [], anomalies: [], alerts: [] }));
    const component = fixture.componentInstance as unknown as GisHarness & { changeRegion(id: string): void };
    component.changeRegion('r1');
    expect(api.getAllGisData).toHaveBeenLastCalledWith({ administrativeAreaId: 'r1' });
    component.resolveGeometry(polygon);
    expect(api.spatialQuery).toHaveBeenLastCalledWith({ geometry: polygon, filters: { regionId: 'r1' } });
  });

  describe('anomaly filtering and false alarm handling', () => {
    const sampleOpenAnomaly: GisAnomalyFeature = {
      id: 'anom-1',
      anomalyId: 'anom-1',
      towerId: 'tow-1',
      towerCode: 'HCM-TB-T01',
      category: 'Bát cách điện vỡ',
      severity: 4,
      latitude: 10.77,
      longitude: 106.70,
      status: 'Pending',
    };

    const sampleResolvedAnomaly: GisAnomalyFeature = {
      id: 'anom-2',
      anomalyId: 'anom-2',
      towerId: 'tow-1',
      towerCode: 'HCM-TB-T01',
      category: 'Tổ chim',
      severity: 3,
      latitude: 10.78,
      longitude: 106.71,
      status: 'Resolved',
    };

    const sampleRejectedAnomaly: GisAnomalyFeature = {
      id: 'anom-3',
      anomalyId: 'anom-3',
      towerId: 'tow-2',
      towerCode: 'HCM-TB-T02',
      category: 'Rỉ sét',
      severity: 2,
      latitude: 10.79,
      longitude: 106.72,
      status: 'Rejected',
    };

    it('filters out resolved and rejected anomalies by default', () => {
      api.getAllGisData.mockReturnValue(
        of({
          towers: [],
          anomalies: [sampleOpenAnomaly, sampleResolvedAnomaly, sampleRejectedAnomaly],
          alerts: [],
        }),
      );
      const component = fixture.componentInstance as unknown as GisHarness;
      component.loadGisData();

      // Default statusFilter is '' which represents open anomalies only
      expect(component.activeDefectsCount()).toBe(1);
      const filtered = component.filteredAnomalies() as GisAnomalyFeature[];
      expect(filtered.length).toBe(1);
      expect(filtered[0].id).toBe('anom-1');
    });

    it('counts only open anomalies for towers', () => {
      api.getAllGisData.mockReturnValue(
        of({
          towers: [],
          anomalies: [sampleOpenAnomaly, sampleResolvedAnomaly, sampleRejectedAnomaly],
          alerts: [],
        }),
      );
      const component = fixture.componentInstance as unknown as GisHarness;
      component.loadGisData();

      // tow-1 has 1 open anomaly and 1 resolved anomaly
      expect(component.openAnomaliesForTower('tow-1', 'HCM-TB-T01')).toBe(1);
      // tow-2 has only 1 rejected anomaly (false alarm)
      expect(component.openAnomaliesForTower('tow-2', 'HCM-TB-T02')).toBe(0);
    });

    it('shows resolved or rejected anomalies when explicitly filtered', () => {
      api.getAllGisData.mockReturnValue(
        of({
          towers: [],
          anomalies: [sampleOpenAnomaly, sampleResolvedAnomaly, sampleRejectedAnomaly],
          alerts: [],
        }),
      );
      const component = fixture.componentInstance as unknown as GisHarness;
      component.loadGisData();

      component.statusFilter.set('Resolved');
      expect((component.filteredAnomalies() as GisAnomalyFeature[]).length).toBe(1);
      expect((component.filteredAnomalies() as GisAnomalyFeature[])[0].id).toBe('anom-2');

      component.statusFilter.set('Rejected');
      expect((component.filteredAnomalies() as GisAnomalyFeature[]).length).toBe(1);
      expect((component.filteredAnomalies() as GisAnomalyFeature[])[0].id).toBe('anom-3');

      component.statusFilter.set('all');
      expect((component.filteredAnomalies() as GisAnomalyFeature[]).length).toBe(3);
    });

    it('returns false from needsAiReview when anomaly is Confirmed or Resolved', () => {
      const component = fixture.componentInstance as unknown as GisHarness;
      expect(component.needsAiReview(sampleOpenAnomaly)).toBe(true);
      expect(component.needsAiReview(sampleResolvedAnomaly)).toBe(false);
      const confirmedAnomaly: GisAnomalyFeature = {
        ...sampleOpenAnomaly,
        id: 'anom-conf',
        status: 'Confirmed',
      };
      expect(component.needsAiReview(confirmedAnomaly)).toBe(false);
    });

    it('matches anomalies for tower by both towerId and towerCode', () => {
      api.getAllGisData.mockReturnValue(
        of({
          towers: [],
          anomalies: [sampleOpenAnomaly, sampleResolvedAnomaly],
          alerts: [],
        }),
      );
      const component = fixture.componentInstance as unknown as GisHarness;
      component.loadGisData();

      expect(component.anomaliesForTower('tow-1')).toHaveLength(2);
      expect(component.anomaliesForTower('other-id', 'HCM-TB-T01')).toHaveLength(2);
      expect(component.anomaliesForTower('non-existent', 'NON-EXISTENT')).toHaveLength(0);
    });

    it('navigates to ai-review with anomaly item in navigation state', () => {
      api.getAllGisData.mockReturnValue(
        of({
          towers: [],
          anomalies: [sampleResolvedAnomaly],
          alerts: [],
        }),
      );
      const component = fixture.componentInstance as unknown as GisHarness;
      component.loadGisData();

      component.navigateToReview(sampleResolvedAnomaly.anomalyId, sampleResolvedAnomaly);
      expect(router.navigate).toHaveBeenCalledWith(
        ['/ai-review', sampleResolvedAnomaly.anomalyId],
        expect.objectContaining({
          state: expect.objectContaining({
            anomaly: expect.objectContaining({
              id: sampleResolvedAnomaly.anomalyId,
              categoryName: 'Tổ chim',
              validationStatus: 'Resolved',
            }),
          }),
        }),
      );
    });
  });

  describe('FE-UI-POLISH-05 toolbar & exclusive panel controls', () => {
    it('renders only Cột điện, Chú giải, and Căn giữa without a separate Bộ lọc button', () => {
      api.getAllGisData.mockReturnValue(of({ towers: [], anomalies: [], alerts: [] }));
      fixture.detectChanges();

      const buttons = Array.from(
        (fixture.nativeElement as HTMLElement).querySelectorAll<HTMLButtonElement>('.gis-floating-toolbar button'),
      ).map((btn) => btn.textContent?.trim());
      expect(buttons).toEqual(['Cột điện', 'Chú giải', 'Căn giữa']);
      expect(buttons).not.toContain('Bộ lọc');
    });

    it('toggles Cột điện and Chú giải exclusively without header Đóng buttons', () => {
      api.getAllGisData.mockReturnValue(of({ towers: [], anomalies: [], alerts: [] }));
      fixture.detectChanges();

      const root = fixture.nativeElement as HTMLElement;
      const toolbarButtons = Array.from(root.querySelectorAll<HTMLButtonElement>('.gis-floating-toolbar button'));
      const towersBtn = toolbarButtons[0];
      const legendBtn = toolbarButtons[1];

      towersBtn.click();
      fixture.detectChanges();
      expect(root.querySelector('.gis-assets-panel')).not.toBeNull();
      expect(root.querySelector('.gis-legend-panel')).toBeNull();
      expect(towersBtn.classList.contains('active')).toBe(true);
      expect(root.querySelector('.gis-assets-panel .panel-header button')).toBeNull();

      legendBtn.click();
      fixture.detectChanges();
      expect(root.querySelector('.gis-assets-panel')).toBeNull();
      expect(root.querySelector('.gis-legend-panel')).not.toBeNull();
      expect(legendBtn.classList.contains('active')).toBe(true);
      expect(towersBtn.classList.contains('active')).toBe(false);
      expect(root.querySelector('.gis-legend-panel .panel-header button')).toBeNull();

      legendBtn.click();
      fixture.detectChanges();
      expect(root.querySelector('.gis-legend-panel')).toBeNull();
      expect(legendBtn.classList.contains('active')).toBe(false);
    });

    it('filters towers inside Cột điện panel by Khu vực / Vùng and reloads GIS data', () => {
      api.getRegions.mockReturnValue(
        of([
          { id: 'reg-1', name: 'Thủ Đức' },
          { id: 'reg-2', name: 'Quận 1' },
        ]),
      );
      api.getAllGisData.mockReturnValue(
        of({
          towers: [
            { id: 't1', regionId: 'reg-1', towerCode: 'TD-01', latitude: 10.8, longitude: 106.7 },
            { id: 't2', regionId: 'reg-2', towerCode: 'Q1-01', latitude: 10.77, longitude: 106.7 },
          ],
          anomalies: [],
          alerts: [],
        }),
      );
      fixture.detectChanges();

      const root = fixture.nativeElement as HTMLElement;
      const towersBtn = root.querySelector<HTMLButtonElement>('.gis-floating-toolbar button');
      towersBtn?.click();
      fixture.detectChanges();

      expect(root.querySelectorAll('.asset-list-card')).toHaveLength(2);

      const regionSelect = root.querySelector<HTMLSelectElement>('#region-select');
      expect(regionSelect).not.toBeNull();
      regionSelect!.value = 'reg-1';
      regionSelect!.dispatchEvent(new Event('change'));
      fixture.detectChanges();

      expect(api.getAllGisData).toHaveBeenLastCalledWith({ administrativeAreaId: 'reg-1' });
      const cards = Array.from(root.querySelectorAll('.asset-list-card')).map((el) => el.textContent ?? '');
      expect(cards).toHaveLength(1);
      expect(cards[0]).toContain('TD-01');
      expect(cards[0]).not.toContain('Q1-01');
    });
  });
});
