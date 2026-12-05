import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  ElementRef,
  forwardRef,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { ControlValueAccessor, NG_VALUE_ACCESSOR } from '@angular/forms';
import { formatVietnameseDateInput } from '../../utils/date-format.util';

const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const DISPLAY_DATE_PATTERN = /^(\d{2})\/(\d{2})\/(\d{4})$/;
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1) return false;
  const isLeapYear = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const maxDay = month === 2 && isLeapYear ? 29 : DAYS_IN_MONTH[month - 1];
  return day <= maxDay;
}

/** Chuyển chuỗi `YYYY-MM-DD` sang `dd/MM/yyyy` để hiển thị cho người dùng Việt Nam. */
export function formatIsoDateToDisplay(iso: string | null | undefined): string {
  if (typeof iso !== 'string') return '';
  const match = ISO_DATE_PATTERN.exec(iso.trim());
  if (!match) return '';
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!isValidCalendarDate(year, month, day)) return '';
  return `${match[3]}/${match[2]}/${match[1]}`;
}

/** Chuyển chuỗi `dd/MM/yyyy` sang `YYYY-MM-DD`; kiểm tra lịch thật và năm nhuận, không dùng `new Date()`. */
export function parseDisplayDateToIso(display: string | null | undefined): string {
  if (typeof display !== 'string') return '';
  const match = DISPLAY_DATE_PATTERN.exec(display.trim());
  if (!match) return '';
  const day = Number(match[1]);
  const month = Number(match[2]);
  const year = Number(match[3]);
  if (!isValidCalendarDate(year, month, day)) return '';
  return `${match[3]}-${match[2]}-${match[1]}`;
}

/**
 * Ô chọn ngày hiển thị chuẩn `dd/MM/yyyy`, hỗ trợ nhập tay và mở lịch gốc trình duyệt.
 * Giá trị phát ra qua `ControlValueAccessor` và `valueChange` là `YYYY-MM-DD` (hoặc `''` khi xóa).
 */
@Component({
  selector: 'app-date-input',
  providers: [
    {
      provide: NG_VALUE_ACCESSOR,
      useExisting: forwardRef(() => DateInput),
      multi: true,
    },
  ],
  template: `
    <div class="date-input-box" [class.is-disabled]="isDisabled()">
      <input
        type="text"
        class="date-input-text"
        inputmode="numeric"
        maxlength="10"
        [attr.id]="inputId() || null"
        [attr.aria-label]="ariaLabel() || null"
        [attr.aria-describedby]="ariaDescribedBy() || null"
        [attr.aria-invalid]="ariaInvalid() === true ? 'true' : null"
        [placeholder]="placeholder()"
        [value]="displayText()"
        [disabled]="isDisabled()"
        (input)="onTextInput($event)"
        (blur)="onTextBlur()"
      />
      <button
        type="button"
        class="date-input-picker-btn"
        aria-label="Chọn ngày"
        [disabled]="isDisabled()"
        (click)="openPicker()"
      >
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
          <rect x="2" y="3" width="12" height="11" rx="1.5" />
          <path d="M2 6.5h12M5.5 1.5v3M10.5 1.5v3" stroke-linecap="round" />
        </svg>
      </button>
      <input
        #nativePicker
        type="date"
        class="date-input-native"
        tabindex="-1"
        aria-hidden="true"
        [attr.min]="min() || null"
        [attr.max]="max() || null"
        [value]="isoValue()"
        [disabled]="isDisabled()"
        (change)="onNativeDateChange($event)"
      />
    </div>
  `,
  styles: `
    :host {
      display: inline-block;
      width: 100%;
    }
    .date-input-box {
      position: relative;
      display: flex;
      align-items: center;
      width: 100%;
      height: var(--date-input-height, 36px);
      min-height: var(--date-input-height, 36px);
      border: 1px solid #e2e8f0;
      border-radius: 4px;
      background-color: #ffffff;
      box-sizing: border-box;
      transition: border-color 0.15s ease, box-shadow 0.15s ease;
    }
    .date-input-box:hover {
      border-color: #cbd5e1;
    }
    .date-input-box:focus-within {
      border-color: #1d4f91;
      box-shadow: 0 0 0 2px rgba(29, 79, 145, 0.12);
    }
    .date-input-box.is-disabled {
      background-color: #f8fafc;
      opacity: 0.7;
      cursor: not-allowed;
    }
    .date-input-text {
      flex: 1 1 auto;
      min-width: 0;
      width: 100%;
      height: 100%;
      min-height: 0;
      padding: 0 32px 0 10px;
      border: 0;
      border-radius: 4px;
      background: transparent;
      box-shadow: none;
      outline: none;
      font-family: inherit;
      font-size: var(--date-input-font-size, 13px);
      font-variant-numeric: tabular-nums;
      color: #0f172a;
    }
    .date-input-text::placeholder {
      color: #94a3b8;
    }
    .date-input-picker-btn {
      position: absolute;
      right: 4px;
      top: 50%;
      transform: translateY(-50%);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 24px;
      height: 24px;
      padding: 0;
      border: 0;
      border-radius: 4px;
      background: transparent;
      color: #64748b;
      cursor: pointer;
    }
    .date-input-picker-btn:hover:not(:disabled) {
      color: #0f172a;
      background-color: #f1f5f9;
    }
    .date-input-picker-btn:focus-visible {
      outline: 2px solid #1d4f91;
      outline-offset: 1px;
    }
    .date-input-native {
      position: absolute;
      right: 0;
      bottom: 0;
      width: 1px;
      height: 1px;
      opacity: 0;
      pointer-events: none;
      border: 0;
      padding: 0;
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DateInput implements ControlValueAccessor {
  readonly inputId = input<string>('');
  readonly ariaLabel = input<string>('');
  readonly ariaDescribedBy = input<string | null>(null);
  readonly ariaInvalid = input<boolean>(false);
  readonly placeholder = input<string>('dd/mm/yyyy');
  readonly min = input<string>('');
  readonly max = input<string>('');
  readonly value = input<string | null | undefined>(undefined);
  readonly disabled = input<boolean>(false);

  readonly valueChange = output<string>();

  private readonly nativePicker = viewChild<ElementRef<HTMLInputElement>>('nativePicker');
  private readonly cvaDisabled = signal(false);

  protected readonly displayText = signal('');
  protected readonly isoValue = signal('');
  protected readonly isDisabled = computed(() => this.disabled() || this.cvaDisabled());

  private onChange: ((value: string) => void) | null = null;
  private onTouched: (() => void) | null = null;

  constructor() {
    effect(() => {
      const boundValue = this.value();
      if (boundValue === undefined) return;
      untracked(() => this.syncFromExternal(boundValue));
    });
  }

  writeValue(raw: string | null): void {
    this.syncFromExternal(raw ?? '');
  }

  registerOnChange(fn: (value: string) => void): void {
    this.onChange = fn;
  }

  registerOnTouched(fn: () => void): void {
    this.onTouched = fn;
  }

  setDisabledState(isDisabled: boolean): void {
    this.cvaDisabled.set(isDisabled);
  }

  protected onTextInput(event: Event): void {
    const inputEl = event.target as HTMLInputElement | null;
    const formatted = formatVietnameseDateInput(inputEl?.value ?? '');
    if (inputEl && inputEl.value !== formatted) {
      inputEl.value = formatted;
    }
    this.displayText.set(formatted);

    if (!formatted) {
      this.emitIso('');
      return;
    }

    const iso = parseDisplayDateToIso(formatted);
    if (iso) {
      this.emitIso(iso);
      return;
    }

    this.isoValue.set('');
    // Gửi chuỗi sai định dạng ở độ dài đủ 10 ký tự để validator form phản hồi ngay cho người dùng.
    if (formatted.length === 10) {
      this.onChange?.(formatted);
    }
  }

  protected onTextBlur(): void {
    this.onTouched?.();
    const current = this.displayText().trim();
    if (!current || parseDisplayDateToIso(current)) return;
    this.onChange?.(current);
  }

  protected onNativeDateChange(event: Event): void {
    const pickerEl = event.target as HTMLInputElement | null;
    const iso = (pickerEl?.value ?? '').trim();
    const display = formatIsoDateToDisplay(iso);
    this.displayText.set(display);
    this.emitIso(display ? iso : '');
    this.onTouched?.();
  }

  protected openPicker(): void {
    if (this.isDisabled()) return;
    const picker = this.nativePicker()?.nativeElement;
    if (!picker) return;
    if (typeof picker.showPicker === 'function') {
      try {
        picker.showPicker();
        return;
      } catch {
        // Bỏ qua khi WebView/test không hỗ trợ showPicker() và chuyển sang focus/click.
      }
    }
    picker.focus();
    picker.click();
  }

  private emitIso(iso: string): void {
    this.isoValue.set(iso);
    // Cập nhật FormControl trước khi phát valueChange để handler template đọc đúng giá trị mới.
    this.onChange?.(iso);
    this.valueChange.emit(iso);
  }

  private syncFromExternal(raw: string | null): void {
    const trimmed = (raw ?? '').trim();
    if (!trimmed) {
      this.displayText.set('');
      this.isoValue.set('');
      return;
    }
    const displayFromIso = formatIsoDateToDisplay(trimmed);
    if (displayFromIso) {
      this.isoValue.set(trimmed);
      this.displayText.set(displayFromIso);
      return;
    }
    const isoFromDisplay = parseDisplayDateToIso(trimmed);
    if (isoFromDisplay) {
      this.isoValue.set(isoFromDisplay);
      this.displayText.set(trimmed);
      return;
    }
    this.isoValue.set('');
    this.displayText.set(trimmed);
  }
}
