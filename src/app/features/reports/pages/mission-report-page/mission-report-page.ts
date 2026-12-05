import { HttpErrorResponse } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, computed, DestroyRef, inject, OnInit, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { finalize, startWith, Subject, switchMap, catchError, EMPTY } from 'rxjs';
import { ToastService } from '../../../../core/toast/toast.service';
import { MissionReport, ReportFileFormat } from '../../../../models/reports.models';
import { describeHttpError } from '../../../../shared/errors/business-error-messages';
import { ReportsApi } from '../../data-access/reports-api';
import { saveReportFile } from '../../data-access/save-report-file';

const FINDING_STATUS_LABELS: Readonly<Record<string, string>> = {
  NoAnomalyDetected: 'Không phát hiện bất thường',
  AnomalyDetected: 'Có phát hiện bất thường',
  AnalysisPending: 'Đang chờ phân tích',
  AnalysisFailed: 'Phân tích thất bại',
  DataMissing: 'Thiếu dữ liệu khảo sát',
};

@Component({
  selector: 'app-mission-report-page',
  imports: [RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './mission-report-page.html',
  styleUrl: './mission-report-page.scss',
})
export class MissionReportPage implements OnInit {
  private readonly api = inject(ReportsApi);
  private readonly route = inject(ActivatedRoute);
  private readonly destroyRef = inject(DestroyRef);
  private readonly toast = inject(ToastService);
  private readonly reload = new Subject<void>();

  protected readonly missionId = signal('');
  protected readonly report = signal<MissionReport | null>(null);
  protected readonly loading = signal(true);
  protected readonly error = signal('');
  protected readonly downloading = signal(false);
  protected readonly findingStatusLabel = computed(() => {
    const status = this.report()?.findingStatus;
    return status ? FINDING_STATUS_LABELS[status] ?? 'Trạng thái phân tích chưa xác định' : 'Thiếu trạng thái phân tích';
  });

  ngOnInit(): void {
    this.route.paramMap.pipe(
      switchMap((params) => {
        const id = params.get('id') ?? '';
        this.missionId.set(id);
        return this.reload.pipe(startWith(undefined), switchMap(() => this.load(id)));
      }),
      takeUntilDestroyed(this.destroyRef),
    ).subscribe((report) => this.report.set(report));
  }

  protected retry(): void {
    this.reload.next();
  }

  protected download(format: ReportFileFormat): void {
    const report = this.report();
    if (!report || this.downloading()) return;
    this.downloading.set(true);
    this.api.downloadMissionReport(this.missionId(), format).pipe(
      takeUntilDestroyed(this.destroyRef),
      finalize(() => this.downloading.set(false)),
    ).subscribe({
      next: ({ blob, fileName }) => saveReportFile(blob, fileName || `${report.missionCode}.${format === 'excel' ? 'xlsx' : 'pdf'}`),
      error: (error: unknown) => this.toast.error(describeHttpError(error, 'Không thể tải tệp báo cáo nhiệm vụ.')),
    });
  }

  private load(id: string) {
    this.report.set(null);
    this.error.set('');
    this.loading.set(true);
    return this.api.getMissionReport(id).pipe(
      catchError((error: unknown) => {
        let message = describeHttpError(error, 'Không thể tải báo cáo nhiệm vụ.');
        if (error instanceof HttpErrorResponse && error.status === 501) {
          message = 'Máy chủ chưa hỗ trợ báo cáo nhiệm vụ.';
        } else if (error instanceof HttpErrorResponse && error.status === 404) {
          message = 'Không tìm thấy báo cáo cho nhiệm vụ này (404).';
        }
        this.error.set(message);
        return EMPTY;
      }),
      finalize(() => this.loading.set(false)),
    );
  }
}
