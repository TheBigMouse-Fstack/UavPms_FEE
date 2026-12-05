import { DatePipe, DecimalPipe } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  inject,
  signal,
  ViewEncapsulation,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { finalize } from 'rxjs';
import { Auth } from '../../../../core/auth/auth';
import { NotificationsStore } from '../../../notifications/data-access/notifications-store';
import { isMaintenanceManager } from '../../../maintenance/data-access/maintenance-labels';
import { ToastService } from '../../../../core/toast/toast.service';
import { roleFamily } from '../../../../core/auth/roles';
import { MissionTarget } from '../../../../models/missions.models';
import { statusColorClass, statusLabel } from '../../../../shared/status/status';
import { parseGpsCoordinates } from '../../../../shared/utils';
import { formatVietnamDateTime } from '../../../../shared/utils/date-format.util';
import { ActiveLearningGateway } from '../../active-learning/active-learning-gateway';
import { AnomalyTowerAssignmentPanel } from '../../components/anomaly-tower-assignment/anomaly-tower-assignment';
import { AnomalyHistoryService } from '../../data-access/anomaly-history.service';
import {
  AnalysisRunInfo,
  AnomalyApi,
  AnomalyBoundingBox,
  anomalyErrorMessage,
  AnomalyItem,
  AnomalyTowerAssignment,
  apiErrorCode,
  EXECUTION_LOCATION_LABELS,
  REJECT_REASONS,
} from '../../data-access/anomaly-api';

interface ComputedBoxStyle {
  readonly left: string;
  readonly top: string;
  readonly width: string;
  readonly height: string;
}

interface ReviewNavigationState {
  readonly anomaly?: AnomalyItem;
  readonly superseded?: readonly AnomalyItem[];
  readonly returnUrl?: string;
  readonly missionQueueIds?: readonly string[];
  readonly missionId?: string;
  readonly missionTargets?: readonly MissionTarget[];
}

@Component({
  selector: 'app-detection-review',
  imports: [DatePipe, DecimalPipe, RouterLink, FormsModule, AnomalyTowerAssignmentPanel],
  templateUrl: './detection-review.html',
  styleUrl: './detection-review.scss',
  encapsulation: ViewEncapsulation.None,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DetectionReview {
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly api = inject(AnomalyApi);
  private readonly activeLearning = inject(ActiveLearningGateway);
  private readonly history = inject(AnomalyHistoryService);
  private readonly notificationsStore = inject(NotificationsStore, { optional: true });
  private readonly auth = inject(Auth);
  private readonly destroyRef = inject(DestroyRef);
  private readonly toast = inject(ToastService);

  protected readonly detectionId = signal('');
  protected readonly detection = signal<AnomalyItem | null>(null);
  /** Edge results that this (cloud) anomaly replaced. */
  protected readonly supersededItems = signal<readonly AnomalyItem[]>([]);
  protected readonly analysisRun = signal<AnalysisRunInfo | null>(null);
  protected readonly loading = signal(true);
  protected readonly actionBusy = signal(false);
  protected readonly error = signal('');
  protected readonly feedbackMessage = signal('');
  protected readonly feedbackType = signal<'success' | 'error' | 'info'>('info');
  /** Set when confirming failed with `TOWER_REQUIRED`. */
  protected readonly towerRequired = signal(false);
  /** After a confirmation the backend opens a maintenance ticket (MF04): managers get a link to it. */
  protected readonly maintenanceLinkVisible = signal(false);
  protected readonly canOpenMaintenance = computed(() => isMaintenanceManager(this.auth.user()?.role));
  protected readonly executionLabels = EXECUTION_LOCATION_LABELS;

  protected readonly returnUrl = signal('');
  /** Đánh dấu tọa độ GPS hiện tại được suy ra từ cột điện đã gán (khi ảnh gốc thiếu GPS). */
  protected readonly coordsFromTower = signal(false);
  private readonly missionQueueIds = signal<readonly string[] | null>(null);
  protected readonly missionTowers = signal<readonly MissionTarget[]>([]);
  protected readonly loadingTowers = signal(false);
  private readonly navMissionId = signal('');
  private loadedTargetsMissionKey = '';

  // Queue controls
  protected readonly queueIds = signal<string[]>([]);
  protected readonly pendingCount = signal(0);
  protected readonly reviewedCount = signal(0);
  protected readonly totalQueueCount = signal(0);
  protected readonly queueIndex = computed(() => {
    const list = this.queueIds();
    const current = this.detectionId();
    return list.indexOf(current);
  });
  protected readonly nextPendingId = computed(() => {
    const list = this.queueIds().filter((id) => id && id !== '00000000-0000-0000-0000-000000000000');
    const current = this.detectionId();
    const idx = list.indexOf(current);
    if (idx !== -1 && idx + 1 < list.length) {
      return list[idx + 1];
    }
    return list.find((id) => id !== current) ?? null;
  });

  // Viewer controls
  protected readonly zoomLevel = signal(1);
  protected readonly showBoundingBox = signal(true);
  protected readonly imgNaturalWidth = signal(0);
  protected readonly imgNaturalHeight = signal(0);

  // Review form state
  protected readonly generalNotes = signal('');
  protected readonly showConfirmModal = signal(false);
  protected readonly confirmNotes = signal('');
  protected readonly showRejectModal = signal(false);
  protected readonly selectedRejectReason = signal<string>(REJECT_REASONS[0].value);
  protected readonly rejectDetailNotes = signal('');
  protected readonly rejectReasons = REJECT_REASONS;

  // Chỉ đọc trạng thái nhãn đã lưu.
  protected readonly activeLearningEnabled = this.activeLearning.enabled;
  protected readonly currentLabelStatus = computed(() => {
    const item = this.detection();
    if (!item || !this.activeLearningEnabled) return null;
    return this.activeLearning.statusFor(item);
  });

  protected readonly canReview = computed(() => {
    const family = roleFamily(this.auth.user()?.role);
    return family === 'analyst' || family === 'admin';
  });

  protected readonly isReviewable = computed(() => {
    const item = this.detection();
    if (!item || item.supersededById || !(item.missionCode || item.missionName)) return false;
    const status = item.validationStatus;
    return status === 'Pending' || status === 'InReview';
  });

  protected readonly executionLocation = computed(
    () => this.analysisRun()?.executionLocation ?? this.detection()?.executionLocation ?? null,
  );

  protected readonly boundingBoxStyle = computed<ComputedBoxStyle | null>(() => {
    const item = this.detection();
    if (!item) return null;
    const natW = this.imgNaturalWidth();
    const natH = this.imgNaturalHeight();
    if (!item.boundingBox) {
      return natW > 0 && natW <= 320 ? { left: '8%', top: '8%', width: '84%', height: '84%' } : null;
    }
    return this.calculateBoxStyle(item.boundingBox, natW, natH);
  });

  protected readonly gpsCoords = computed(() => {
    const item = this.detection();
    return item ? parseGpsCoordinates(null, item.latitude, item.longitude) : null;
  });

  protected readonly previewImageUrl = computed(() => {
    const item = this.detection();
    if (!item) return '';
    if (item.frameImageUrl) return item.frameImageUrl;
    if (item.mediaUrl && !/\.(mp4|mov|avi|webm|mkv)(\?|$)/i.test(item.mediaUrl)) {
      return item.mediaUrl;
    }
    return '';
  });

  protected readonly videoTimestampText = computed(() => {
    const item = this.detection();
    if (!item) return '';
    if (item.timestampLabel) return item.timestampLabel;
    if (typeof item.timestampSeconds === 'number' && Number.isFinite(item.timestampSeconds)) {
      const sec = Math.max(0, Math.round(item.timestampSeconds));
      const mm = Math.floor(sec / 60)
        .toString()
        .padStart(2, '0');
      const ss = (sec % 60).toString().padStart(2, '0');
      return `${sec} giây (${mm}:${ss})`;
    }
    return '';
  });

  constructor() {
    this.route.paramMap.pipe(takeUntilDestroyed()).subscribe((params) => {
      const id = (params.get('id') ?? this.route.snapshot.queryParamMap.get('anomalyId') ?? '').trim();
      if (!id || id === '00000000-0000-0000-0000-000000000000') {
        void this.router.navigate(['/ai-review'], { replaceUrl: true });
        return;
      }
      this.detectionId.set(id);
      this.detection.set(null);
      this.coordsFromTower.set(false);
      this.supersededItems.set([]);
      this.analysisRun.set(null);
      this.towerRequired.set(false);
      this.error.set('');
      this.feedbackMessage.set('');
      this.maintenanceLinkVisible.set(false);
      this.showConfirmModal.set(false);
      this.showRejectModal.set(false);
      this.zoomLevel.set(1);
      this.initData();
    });
  }

  private initData(): void {
    const currentNav = this.router.currentNavigation();
    const navState = (currentNav?.extras.state ?? history.state) as ReviewNavigationState | undefined;
    const currentId = this.detectionId();
    if (!currentId || currentId === '00000000-0000-0000-0000-000000000000') {
      void this.router.navigate(['/ai-review'], { replaceUrl: true });
      return;
    }

    const queryReturnUrl =
      currentNav?.finalUrl?.queryParamMap.get('returnUrl') ??
      this.route.snapshot.queryParamMap.get('returnUrl');
    const resolvedReturnUrl = this.sanitizeReturnUrl(queryReturnUrl ?? navState?.returnUrl);
    this.returnUrl.set(resolvedReturnUrl);

    const missionIdFromReturn = this.extractMissionIdFromReturnUrl(resolvedReturnUrl);
    this.navMissionId.set((navState?.missionId ?? missionIdFromReturn).trim());
    if (navState?.missionTargets?.length) {
      this.missionTowers.set(navState.missionTargets);
      this.loadedTargetsMissionKey = this.navMissionId();
    } else if (navState?.missionTargets) {
      this.missionTowers.set([]);
      this.loadedTargetsMissionKey = '';
    }

    this.notificationsStore?.markReadByReference('detectedanomaly', currentId);

    const scopedQueue = (navState?.missionQueueIds ?? [])
      .map((id) => String(id).trim())
      .filter((id) => Boolean(id) && id !== '00000000-0000-0000-0000-000000000000');

    // Khi mở từ tab Kết quả của nhiệm vụ, chỉ giữ hàng đợi khuyết tật của nhiệm vụ đó.
    if (scopedQueue.length > 0) {
      this.missionQueueIds.set(scopedQueue);
      this.queueIds.set(scopedQueue);
      this.pendingCount.set(scopedQueue.length);
      this.totalQueueCount.update((prev) => Math.max(prev, scopedQueue.length + this.reviewedCount()));
    } else if (resolvedReturnUrl && (this.missionQueueIds()?.length ?? 0) > 0) {
      const remaining = [...(this.missionQueueIds() ?? [])];
      this.queueIds.set(remaining);
      this.pendingCount.set(remaining.length);
      this.totalQueueCount.update((prev) => Math.max(prev, remaining.length + this.reviewedCount()));
    } else {
      this.missionQueueIds.set(null);
      // Tải hàng đợi pending sắp xếp mới nhất trước (CreatedAt DESC) để đồng bộ bộ đếm và lấy sự cố tiếp theo
      this.api
        .listPending({ pageIndex: 1, pageSize: 100, sortBy: 'createdAt', sortOrder: 'desc' })
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (res) => {
            if (this.detectionId() !== currentId) return;
            const validIds = res.items
              .map((it) => it.id)
              .filter((id) => id && id !== '00000000-0000-0000-0000-000000000000');
            this.queueIds.set(validIds);
            const serverPending = Math.max(res.totalCount ?? 0, validIds.length);
            this.pendingCount.set(serverPending);
            this.totalQueueCount.update((prev) => Math.max(prev, serverPending + this.reviewedCount()));
          },
          error: (err: unknown) => {
            if (this.detectionId() !== currentId) return;
            this.toast.error(anomalyErrorMessage(err, 'Không thể tải hàng đợi thẩm định.'));
          },
        });
    }

    const superseded = navState?.anomaly?.id === currentId ? navState.superseded ?? [] : [];
    this.loadDetection(currentId, superseded);
  }

  private loadDetection(currentId: string, superseded: readonly AnomalyItem[]): void {
    // Chờ máy chủ xác nhận trạng thái để dữ liệu cũ không mở lại quyền thẩm định.
    this.loading.set(true);
    this.detection.set(null);
    this.api
      .getAnomalyById(currentId)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => {
          if (this.detectionId() === currentId) this.loading.set(false);
        }),
      )
      .subscribe({
        next: (item) => {
          if (this.detectionId() !== currentId) return;
          if (item) {
            this.setDetection(item, superseded);
          } else {
            this.error.set(`Không tìm thấy sự cố #${currentId} trong hệ thống.`);
          }
        },
        error: (err: unknown) => {
          if (this.detectionId() !== currentId) return;
          this.error.set(anomalyErrorMessage(err, 'Không thể tải dữ liệu sự cố.'));
        },
      });
  }

  private setDetection(item: AnomalyItem, superseded: readonly AnomalyItem[]): void {
    this.detection.set(item);
    this.supersededItems.set(superseded);
    this.generalNotes.set(item.analystNotes);
    const missionKey = (this.navMissionId() || item.missionId || item.missionCode || '').trim();
    if (missionKey && (this.loadedTargetsMissionKey !== missionKey || !this.missionTowers().length)) {
      this.loadMissionTowersIfNeeded(missionKey);
    }
    if (item.analysisRunId) {
      this.api
        .getAnalysisRun(item.analysisRunId)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (run) => this.analysisRun.set(run),
          error: (err: unknown) => this.toast.error(anomalyErrorMessage(err, 'Không thể tải thông tin phiên AI.')),
        });
    }
  }

  private loadMissionTowersIfNeeded(missionKey: string): void {
    const cleanKey = missionKey.trim();
    if (!cleanKey) return;
    this.loadedTargetsMissionKey = cleanKey;
    this.loadingTowers.set(true);
    this.api
      .getMissionTargets(cleanKey)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.loadingTowers.set(false)),
      )
      .subscribe({
        next: (targets) => this.missionTowers.set(targets),
        error: (err: unknown) =>
          this.toast.error(anomalyErrorMessage(err, 'Không thể tải danh sách cột điện thuộc nhiệm vụ.')),
      });
  }

  private extractMissionIdFromReturnUrl(url: string): string {
    const match = /\/missions\/([0-9a-f-]{8,36})/i.exec(url);
    return match?.[1] ?? '';
  }

  protected onImageLoaded(event: Event): void {
    const img = event.target as HTMLImageElement;
    this.imgNaturalWidth.set(img.naturalWidth || 800);
    this.imgNaturalHeight.set(img.naturalHeight || 600);
  }

  protected onImageError(event: Event): void {
    const img = event.target as HTMLImageElement;
    img.src = '/images/defect-preview-frame.png';
  }

  protected onWheelZoom(event: WheelEvent): void {
    event.preventDefault();
    if (event.deltaY < 0) {
      this.zoomIn();
    } else if (event.deltaY > 0) {
      this.zoomOut();
    }
  }

  protected zoomIn(): void {
    this.zoomLevel.update((z) => Math.min(2.5, +(z + 0.25).toFixed(2)));
  }

  protected zoomOut(): void {
    this.zoomLevel.update((z) => Math.max(0.75, +(z - 0.25).toFixed(2)));
  }

  protected resetZoom(): void {
    this.zoomLevel.set(1);
  }

  protected toggleBoundingBox(): void {
    this.showBoundingBox.update((v) => !v);
  }

  /** Loại bỏ tiền tố lý do tiếng Anh cũ khỏi ghi chú thẩm định lưu trước đó để hiển thị gọn cho người dùng. */
  protected displayAnalystNotes(raw: string | null | undefined): string {
    const trimmed = (raw ?? '').trim();
    if (!trimmed) return '';
    const cleaned = trimmed
      .replace(/^\[(False Positive|Wrong Class|Poor Image Quality|Duplicate|Insufficient Evidence|Other)\]\s*/i, '')
      .trim();
    return cleaned || 'Bác bỏ nhận diện AI.';
  }

  protected onTowerAssigned(result: AnomalyTowerAssignment): void {
    const selectedTower = this.missionTowers().find(
      (tower) => tower.towerId === result.towerId || (Boolean(result.towerCode) && tower.towerCode === result.towerCode),
    );
    const resolvedLat =
      typeof result.latitude === 'number' && Number.isFinite(result.latitude)
        ? result.latitude
        : typeof selectedTower?.latitude === 'number' && Number.isFinite(selectedTower.latitude)
          ? selectedTower.latitude
          : null;
    const resolvedLng =
      typeof result.longitude === 'number' && Number.isFinite(result.longitude)
        ? result.longitude
        : typeof selectedTower?.longitude === 'number' && Number.isFinite(selectedTower.longitude)
          ? selectedTower.longitude
          : null;

    let needsLookupCoords = false;
    let appliedTowerFallback = false;
    this.detection.update((current) => {
      if (!current) return null;
      const hasExistingCoords =
        current.latitude !== null &&
        current.latitude !== undefined &&
        current.longitude !== null &&
        current.longitude !== undefined;
      if (!hasExistingCoords && resolvedLat !== null && resolvedLng !== null) {
        appliedTowerFallback = true;
      } else if (!hasExistingCoords && (resolvedLat === null || resolvedLng === null)) {
        needsLookupCoords = true;
      }
      return {
        ...current,
        towerId: result.towerId,
        towerCode: result.towerCode || current.towerCode,
        latitude: hasExistingCoords ? current.latitude : (resolvedLat ?? current.latitude),
        longitude: hasExistingCoords ? current.longitude : (resolvedLng ?? current.longitude),
      };
    });
    if (appliedTowerFallback) {
      this.coordsFromTower.set(true);
    }

    if (needsLookupCoords && result.towerCode && typeof this.api.searchTowers === 'function') {
      const targetDetectionId = this.detectionId();
      this.api
        .searchTowers(result.towerCode, 5)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (towers) => {
            if (this.detectionId() !== targetDetectionId) return;
            const matched = towers.find((t) => t.id === result.towerId || t.towerCode === result.towerCode);
            if (!matched || !Number.isFinite(matched.latitude) || !Number.isFinite(matched.longitude)) return;
            let updatedFromLookup = false;
            this.detection.update((current) => {
              if (!current) return null;
              const hasCoords =
                current.latitude !== null &&
                current.latitude !== undefined &&
                current.longitude !== null &&
                current.longitude !== undefined;
              if (hasCoords) return current;
              updatedFromLookup = true;
              return { ...current, latitude: matched.latitude, longitude: matched.longitude };
            });
            if (updatedFromLookup) {
              this.coordsFromTower.set(true);
            }
          },
          error: (err: unknown) => {
            this.toast.error(anomalyErrorMessage(err, 'Không thể tải tọa độ GPS của cột điện đã chọn.'));
          },
        });
    }

    this.towerRequired.set(false);
    this.feedbackType.set('success');
    const at = formatVietnamDateTime(new Date().toISOString());
    this.feedbackMessage.set(`Đã gán cột ${result.towerCode} thành công lúc ${at}. Bạn có thể xác nhận ngay bây giờ.`);
  }

  // --- APPROVE FLOW (CHẤP NHẬN) ---
  protected openConfirmModal(): void {
    if (!this.canReview() || !this.isReviewable() || this.actionBusy()) return;
    this.confirmNotes.set(this.generalNotes().trim() || 'Xác nhận kết quả phát hiện khuyết tật chính xác.');
    this.showConfirmModal.set(true);
  }

  protected closeConfirmModal(): void {
    if (this.actionBusy()) return;
    this.showConfirmModal.set(false);
  }

  protected approveDetection(): void {
    const item = this.detection();
    if (!item || !this.canReview() || !this.isReviewable() || this.actionBusy()) return;

    const notes = this.confirmNotes().trim() || this.generalNotes().trim() || 'Xác nhận kết quả phát hiện khuyết tật chính xác.';
    this.actionBusy.set(true);
    this.feedbackMessage.set('');
    this.maintenanceLinkVisible.set(false);

    this.api
      .validate(item.id, { status: 'Confirmed', analystNotes: notes })
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => {
          this.actionBusy.set(false);
          this.showConfirmModal.set(false);
        }),
      )
      .subscribe({
        next: () => {
          this.notificationsStore?.markReadByReference('detectedanomaly', item.id);
          this.history.saveReview(item, 'Confirmed', notes, [item.id]);

          this.detection.update((current) =>
            current ? { ...current, validationStatus: 'Confirmed', analystNotes: notes } : null,
          );
          this.towerRequired.set(false);

          const at = formatVietnamDateTime(new Date().toISOString());
          const itemLabel = item.categoryName || 'khuyết tật';
          const next = this.nextPendingId();
          this.syncQueueCountersAfterReview(item.id);
          if (next && next !== item.id && next !== '00000000-0000-0000-0000-000000000000') {
            this.toast.success(`Đã xác nhận khuyết tật "${itemLabel}" thành công lúc ${at}.`);
            this.navigateToNext(next);
          } else {
            this.toast.success(`Đã xác nhận khuyết tật "${itemLabel}" thành công lúc ${at} và hoàn tất hàng đợi thẩm định.`);
            this.goBack();
          }
        },
        error: (err: unknown) => {
          const code = apiErrorCode(err);
          const rawMsg = err instanceof HttpErrorResponse && err.error?.message ? String(err.error.message) : '';

          if (code === 'TOWER_REQUIRED' || rawMsg.includes('TOWER_REQUIRED') || rawMsg.toLowerCase().includes('tower')) {
            this.towerRequired.set(true);
            const msg = 'Máy chủ hiện tại yêu cầu gán cột điện cho sự cố này trước khi xác nhận. Vui lòng chọn cột điện ở danh sách bên dưới.';
            this.feedbackType.set('error');
            this.feedbackMessage.set(msg);
            this.toast.error(msg);
            return;
          }

          const msg = anomalyErrorMessage(err, 'Không thể phê duyệt sự cố.');
          this.feedbackType.set('error');
          this.feedbackMessage.set(msg);
          this.toast.error(msg);
          this.refreshReviewAfterConflict(item.id, code);
        },
      });
  }

  // --- REJECT FLOW (TỪ CHỐI) ---
  protected openRejectModal(): void {
    if (!this.canReview() || !this.isReviewable() || this.actionBusy()) return;
    this.selectedRejectReason.set(REJECT_REASONS[0].value);
    // Giữ lại ghi chú người dùng đã nhập ở form đánh giá để không phải nhập lại.
    this.rejectDetailNotes.set(this.generalNotes().trim());
    this.showRejectModal.set(true);
  }

  protected onRejectReasonChange(reasonValue: string): void {
    this.selectedRejectReason.set(reasonValue);
    const matched = this.rejectReasons.find((reason) => reason.value === reasonValue);
    if (!matched || matched.value === 'Other') {
      return;
    }
    if (matched.suggestion) {
      this.rejectDetailNotes.set(matched.suggestion);
    }
  }

  protected closeRejectModal(): void {
    if (this.actionBusy()) return;
    this.showRejectModal.set(false);
  }

  protected confirmReject(): void {
    const item = this.detection();
    if (!item || !this.canReview() || !this.isReviewable() || this.actionBusy()) return;

    const detail = this.rejectDetailNotes().trim();
    const fullNotes = detail || 'Bác bỏ nhận diện AI.';

    this.actionBusy.set(true);
    this.feedbackMessage.set('');
    this.maintenanceLinkVisible.set(false);

    this.api
      .validate(item.id, { status: 'Rejected', analystNotes: fullNotes })
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => {
          this.actionBusy.set(false);
          this.showRejectModal.set(false);
        }),
      )
      .subscribe({
        next: () => {
          this.notificationsStore?.markReadByReference('detectedanomaly', item.id);
          this.history.saveReview(item, 'Rejected', fullNotes, [item.id]);

          this.detection.update((current) =>
            current ? { ...current, validationStatus: 'Rejected', analystNotes: fullNotes } : null,
          );

          const at = formatVietnamDateTime(new Date().toISOString());
          const itemLabel = item.categoryName || 'khuyết tật';
          const next = this.nextPendingId();
          this.syncQueueCountersAfterReview(item.id);
          const validNext =
            next && next !== item.id && next !== '00000000-0000-0000-0000-000000000000' ? next : null;

          if (validNext) {
            this.toast.warning(`Đã từ chối phát hiện "${itemLabel}" lúc ${at}.`);
            this.navigateToNext(validNext);
          } else {
            this.toast.warning(`Đã từ chối phát hiện "${itemLabel}" lúc ${at} và hoàn tất hàng đợi thẩm định.`);
            this.goBack();
          }
        },
        error: (err: unknown) => {
          const msg = anomalyErrorMessage(err, 'Không thể từ chối phát hiện.');
          this.feedbackType.set('error');
          this.feedbackMessage.set(msg);
          this.toast.error(msg);
          this.refreshReviewAfterConflict(item.id, apiErrorCode(err));
        },
      });
  }

  private syncQueueCountersAfterReview(reviewedId: string): void {
    this.queueIds.update((ids) => ids.filter((id) => id !== reviewedId));
    this.pendingCount.update((count) => Math.max(0, count - 1));
    this.reviewedCount.update((count) => count + 1);
  }

  private refreshReviewAfterConflict(id: string, code: string | null): void {
    if (this.detectionId() !== id) return;
    if (code !== 'ANOMALY_ALREADY_VALIDATED' && code !== 'ANOMALY_NOT_IN_REVIEW') return;
    this.loadDetection(id, this.supersededItems());
  }

  protected goBack(): void {
    const target = this.returnUrl();
    if (target) {
      void this.router.navigateByUrl(target);
      return;
    }
    void this.router.navigate(['/ai-review']);
  }

  private navigateToNext(nextId: string): void {
    const currentId = this.detectionId();
    const currentQueue = this.missionQueueIds();
    const remainingQueue = currentQueue
      ? currentQueue.filter((id) => id && id !== currentId)
      : undefined;
    if (remainingQueue) {
      this.missionQueueIds.set(remainingQueue);
    }
    const targetReturnUrl = this.returnUrl();
    const nextState: Record<string, unknown> = {};
    if (remainingQueue) nextState['missionQueueIds'] = remainingQueue;
    const currentMissionId = this.navMissionId() || this.detection()?.missionId || '';
    if (currentMissionId) nextState['missionId'] = currentMissionId;
    if (this.missionTowers().length) nextState['missionTargets'] = this.missionTowers();
    void this.router.navigate(['/ai-review', nextId], {
      queryParams: targetReturnUrl ? { returnUrl: targetReturnUrl } : undefined,
      state: Object.keys(nextState).length ? nextState : undefined,
    });
  }

  private sanitizeReturnUrl(raw: string | null | undefined): string {
    const value = (raw ?? '').trim();
    // Chỉ cho phép đường dẫn nội bộ bắt đầu bằng '/' để tránh open redirect qua query param.
    if (!value || !value.startsWith('/') || value.startsWith('//')) {
      return '';
    }
    return value;
  }

  private calculateBoxStyle(box: AnomalyBoundingBox, naturalW: number, naturalH: number): ComputedBoxStyle | null {
    const fitsNormalized =
      box.x >= 0 && box.y >= 0 && box.width > 0 && box.height > 0 && box.x + box.width <= 100.5 && box.y + box.height <= 100.5;
    if ((box.isNormalized || (box.x <= 100 && box.y <= 100 && box.width <= 100 && box.height <= 100)) && fitsNormalized) {
      if (!(naturalW > 0 && naturalW <= 320 && box.x + box.width > naturalW * 0.95)) {
        return { left: `${box.x}%`, top: `${box.y}%`, width: `${box.width}%`, height: `${box.height}%` };
      }
    }

    if (naturalW > 0 && naturalH > 0) {
      // Pre-cropped patch whose bounding box belongs to the original parent frame
      if (box.x + box.width > naturalW * 1.02 || box.y + box.height > naturalH * 1.02) {
        return { left: '8%', top: '8%', width: '84%', height: '84%' };
      }
      return {
        left: `${Math.max(0, Math.min(95, (box.x / naturalW) * 100))}%`,
        top: `${Math.max(0, Math.min(95, (box.y / naturalH) * 100))}%`,
        width: `${Math.min(100, (box.width / naturalW) * 100)}%`,
        height: `${Math.min(100, (box.height / naturalH) * 100)}%`,
      };
    }
    return null;
  }

  protected readonly statusColorClass = statusColorClass;

  protected statusClass(item: AnomalyItem): string {
    if (item.supersededById) return 'text-slate-500 font-medium';
    return statusColorClass(item.validationStatus);
  }

  protected isEmergencyItem(item: AnomalyItem): boolean {
    if (item.isEmergency) return true;
    const sev = item.severity;
    if (sev === null || sev === undefined) return false;
    return sev > 1 ? sev >= 4 : sev >= 0.85;
  }

  protected statusText(item: AnomalyItem): string {
    if (item.supersededById) return statusLabel('Superseded');
    if (!item.validationStatus || item.validationStatus === 'Unknown') return 'Thiếu dữ liệu';
    return statusLabel(item.validationStatus);
  }
}
