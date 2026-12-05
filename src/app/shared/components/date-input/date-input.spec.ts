import { ChangeDetectionStrategy, Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { FormControl, ReactiveFormsModule } from '@angular/forms';
import { describe, expect, it } from 'vitest';
import { DateInput, formatIsoDateToDisplay, parseDisplayDateToIso } from './date-input';

describe('DateInput pure helpers', () => {
  it('formats YYYY-MM-DD to dd/MM/yyyy and rejects invalid ISO dates', () => {
    expect(formatIsoDateToDisplay('2026-12-04')).toBe('04/12/2026');
    expect(formatIsoDateToDisplay('2024-02-29')).toBe('29/02/2024');
    expect(formatIsoDateToDisplay('2025-02-29')).toBe('');
    expect(formatIsoDateToDisplay('')).toBe('');
    expect(formatIsoDateToDisplay(null)).toBe('');
  });

  it('parses valid dd/MM/yyyy and leap years while rejecting non-existent calendar dates', () => {
    expect(parseDisplayDateToIso('04/12/2026')).toBe('2026-12-04');
    expect(parseDisplayDateToIso('29/02/2024')).toBe('2024-02-29');
    expect(parseDisplayDateToIso('29/02/2025')).toBe('');
    expect(parseDisplayDateToIso('31/04/2026')).toBe('');
    expect(parseDisplayDateToIso('04/12/20')).toBe('');
    expect(parseDisplayDateToIso('')).toBe('');
  });
});

@Component({
  imports: [ReactiveFormsModule, DateInput],
  template: `<app-date-input inputId="test-date" [formControl]="control" />`,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
class TestFormHost {
  readonly control = new FormControl('2026-11-30', { nonNullable: true });
}

@Component({
  imports: [DateInput],
  template: `<app-date-input ariaLabel="Ngày lọc" [value]="dateValue" (valueChange)="dateValue = $event" />`,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
class TestSignalHost {
  dateValue = '2026-12-01';
}

describe('DateInput component', () => {
  it('displays dd/MM/yyyy from FormControl writeValue and emits ISO on typed dd/MM/yyyy', () => {
    const fixture = TestBed.createComponent(TestFormHost);
    fixture.detectChanges();

    const textInput = fixture.nativeElement.querySelector('input[type="text"]') as HTMLInputElement;
    expect(textInput.id).toBe('test-date');
    expect(textInput.value).toBe('30/11/2026');

    textInput.value = '04/12/2026';
    textInput.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(fixture.componentInstance.control.value).toBe('2026-12-04');

    textInput.value = '';
    textInput.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(fixture.componentInstance.control.value).toBe('');
  });

  it('updates both display text and bound value when native calendar picker changes', () => {
    const fixture = TestBed.createComponent(TestSignalHost);
    fixture.detectChanges();

    const textInput = fixture.nativeElement.querySelector('input[type="text"]') as HTMLInputElement;
    const nativePicker = fixture.nativeElement.querySelector('input[type="date"]') as HTMLInputElement;
    expect(textInput.value).toBe('01/12/2026');

    nativePicker.value = '2026-12-15';
    nativePicker.dispatchEvent(new Event('change'));
    fixture.detectChanges();

    expect(textInput.value).toBe('15/12/2026');
    expect(fixture.componentInstance.dateValue).toBe('2026-12-15');
  });
});
