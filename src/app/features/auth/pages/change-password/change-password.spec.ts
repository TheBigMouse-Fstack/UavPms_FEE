import { HttpErrorResponse } from '@angular/common/http';
import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { of, throwError } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Auth } from '../../../../core/auth/auth';
import { FacilityStore } from '../../../../core/facility/facility-store';
import { ToastService } from '../../../../core/toast/toast.service';
import { AuthUser } from '../../../../models/auth.models';
import { UsersApi } from '../../../users/data-access/users-api';
import { ChangePassword } from './change-password';

describe('ChangePassword', () => {
  let fixture: ComponentFixture<ChangePassword>;
  let userSignal: ReturnType<typeof signal<AuthUser>>;
  let auth: {
    user: ReturnType<typeof signal<AuthUser>>;
    changePassword: ReturnType<typeof vi.fn>;
  };
  let toast: {
    success: ReturnType<typeof vi.fn>;
    error: ReturnType<typeof vi.fn>;
    info: ReturnType<typeof vi.fn>;
  };

  const setup = (mustChangePassword = false): HTMLElement => {
    userSignal.set({
      id: 'u-1',
      email: 'inspector@evn.vn',
      fullName: 'Kiểm định viên',
      role: 'Inspector',
      mustChangePassword,
    });
    fixture = TestBed.createComponent(ChangePassword);
    fixture.detectChanges();
    const element = fixture.nativeElement as HTMLElement;
    if (!mustChangePassword) {
      const passwordTab = Array.from(element.querySelectorAll<HTMLButtonElement>('.account-tabs button')).find((btn) =>
        btn.textContent?.includes('Đổi mật khẩu'),
      );
      passwordTab?.click();
      fixture.detectChanges();
    }
    return element;
  };

  const fillAndSubmit = (element: HTMLElement, oldPass: string, newPass: string, confirmPass: string): void => {
    const oldInput = element.querySelector<HTMLInputElement>('#cp-old-pass')!;
    const newInput = element.querySelector<HTMLInputElement>('#cp-new-pass')!;
    const confirmInput = element.querySelector<HTMLInputElement>('#cp-confirm-pass')!;
    const form = element.querySelector<HTMLFormElement>('form.cp-form')!;

    oldInput.value = oldPass;
    oldInput.dispatchEvent(new Event('input'));
    newInput.value = newPass;
    newInput.dispatchEvent(new Event('input'));
    confirmInput.value = confirmPass;
    confirmInput.dispatchEvent(new Event('input'));
    form.dispatchEvent(new Event('submit'));
    fixture.detectChanges();
  };

  beforeEach(() => {
    userSignal = signal<AuthUser>({
      id: 'u-1',
      email: 'inspector@evn.vn',
      fullName: 'Kiểm định viên',
      role: 'Inspector',
      mustChangePassword: false,
    });
    auth = {
      user: userSignal,
      changePassword: vi.fn(() => of({})),
    };
    toast = {
      success: vi.fn(),
      error: vi.fn(),
      info: vi.fn(),
    };

    TestBed.configureTestingModule({
      imports: [ChangePassword],
      providers: [
        provideRouter([]),
        { provide: Auth, useValue: auth },
        { provide: ToastService, useValue: toast },
        { provide: FacilityStore, useValue: { facilities: signal([]) } },
        { provide: UsersApi, useValue: { getGeographicScopes: vi.fn(() => of({ regions: [] })) } },
      ],
    });
    vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
  });

  afterEach(() => {
    fixture?.destroy();
  });

  it('automatically opens the password tab when user.mustChangePassword is true', () => {
    const element = setup(true);

    expect(element.querySelector('#cp-old-pass')).not.toBeNull();
    const passwordTab = Array.from(element.querySelectorAll<HTMLButtonElement>('.account-tabs button')).find((btn) =>
      btn.textContent?.includes('Đổi mật khẩu'),
    );
    expect(passwordTab?.getAttribute('aria-selected')).toBe('true');
  });

  it('surfaces real backend 400 validation errors instead of swallowing them as wrong old password', () => {
    auth.changePassword.mockReturnValue(
      throwError(
        () =>
          new HttpErrorResponse({
            status: 400,
            error: {
              title: 'One or more validation errors occurred.',
              errors: { CurrentPassword: ['The CurrentPassword field is required.'] },
            },
          }),
      ),
    );
    const element = setup(true);

    fillAndSubmit(element, 'OldPass@123', 'NewPass@123!', 'NewPass@123!');

    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('HTTP 400'));
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('The CurrentPassword field is required.'));
  });

  it('shows specific wrong old password message when backend returns 401 INVALID_OLD_PASSWORD or invalid old password', () => {
    auth.changePassword.mockReturnValue(
      throwError(
        () =>
          new HttpErrorResponse({
            status: 401,
            error: { errorCode: 'INVALID_OLD_PASSWORD', message: 'Invalid old password' },
          }),
      ),
    );
    const element = setup(true);

    fillAndSubmit(element, 'OldPass@123', 'NewPass@123!', 'NewPass@123!');
    expect(toast.error).toHaveBeenCalledWith('Mật khẩu hiện tại không chính xác.');

    toast.error.mockClear();
    auth.changePassword.mockReturnValue(
      throwError(
        () =>
          new HttpErrorResponse({
            status: 401,
            error: { message: 'Invalid old password' },
          }),
      ),
    );
    fillAndSubmit(element, 'OldPass@123', 'NewPass@123!', 'NewPass@123!');
    expect(toast.error).toHaveBeenCalledWith('Mật khẩu hiện tại không chính xác.');
  });

  it('blocks empty or unchanged oldPassword and sends exact untrimmed oldPassword when valid', () => {
    const element = setup(false);

    fillAndSubmit(element, '', 'NewPass@123!', 'NewPass@123!');
    expect(toast.error).toHaveBeenCalledWith('Vui lòng nhập mật khẩu hiện tại.');
    expect(auth.changePassword).not.toHaveBeenCalled();

    toast.error.mockClear();
    fillAndSubmit(element, 'SamePass@123!', 'SamePass@123!', 'SamePass@123!');
    expect(toast.error).toHaveBeenCalledWith('Mật khẩu mới phải khác mật khẩu hiện tại.');
    expect(auth.changePassword).not.toHaveBeenCalled();

    fillAndSubmit(element, ' OldPass@123 ', 'NewPass@123!', 'NewPass@123!');
    expect(auth.changePassword).toHaveBeenCalledWith('NewPass@123!', ' OldPass@123 ');
  });

  it('toggles visibility between password and text for all three password inputs', () => {
    const element = setup(true);
    const inputs = [
      element.querySelector<HTMLInputElement>('#cp-old-pass')!,
      element.querySelector<HTMLInputElement>('#cp-new-pass')!,
      element.querySelector<HTMLInputElement>('#cp-confirm-pass')!,
    ];
    const toggles = Array.from(element.querySelectorAll<HTMLButtonElement>('.cp-toggle-btn'));

    expect(toggles).toHaveLength(3);
    inputs.forEach((input) => expect(input.type).toBe('password'));

    toggles.forEach((btn) => btn.click());
    fixture.detectChanges();
    inputs.forEach((input) => expect(input.type).toBe('text'));

    toggles.forEach((btn) => btn.click());
    fixture.detectChanges();
    inputs.forEach((input) => expect(input.type).toBe('password'));
  });
});
