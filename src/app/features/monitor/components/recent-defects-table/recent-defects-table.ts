import { DatePipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import { RouterLink } from '@angular/router';
import { Pagination } from '../../../../shared/components/pagination/pagination';
import { PagedResponse, RecentDefect } from '../../../../models/monitor.models';
import { recentDefectPriorityRank } from '../../data-access/monitor-api';

@Component({
  selector: 'app-recent-defects-table',
  imports: [DatePipe, RouterLink, Pagination],
  templateUrl: './recent-defects-table.html',
  styleUrl: './recent-defects-table.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class RecentDefectsTable {
  readonly data = input.required<PagedResponse<RecentDefect>>();
  readonly pageChanged = output<number>();

  protected priorityLabel(defect: RecentDefect): string {
    switch (recentDefectPriorityRank(defect)) {
      case 4:
        return 'Khẩn cấp';
      case 3:
        return 'Cao';
      case 2:
        return 'Trung bình';
      case 1:
        return 'Thấp';
      default:
        return '—';
    }
  }

  protected priorityColor(defect: RecentDefect): string {
    switch (recentDefectPriorityRank(defect)) {
      case 4:
        return '#b91c1c';
      case 3:
        return '#b45309';
      case 2:
        return '#1d4ed8';
      case 1:
      default:
        return '#475569';
    }
  }

  onImageError(event: Event): void {
    const target = event.target as HTMLImageElement;
    if (target) {
      target.style.display = 'none';
      const parent = target.parentElement;
      if (parent && !parent.querySelector('.no-image')) {
        const fallback = document.createElement('span');
        fallback.className = 'no-image';
        fallback.textContent = 'Không ảnh';
        parent.appendChild(fallback);
      }
    }
  }
}
