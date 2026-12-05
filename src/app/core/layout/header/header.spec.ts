import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideRouter } from '@angular/router';
import { describe, expect, it, vi } from 'vitest';
import { AppNotification } from '../../../models/notification.models';
import { Auth } from '../../auth/auth';
import { NotificationsStore } from '../../../features/notifications/data-access/notifications-store';
import { Header } from './header';

describe('Header', () => {
  const setup = (role: string, selected: AppNotification | null = null) => {
    const user = signal({ id: 'u1', email: 'nv.a@evn.vn', fullName: 'Nguyễn Văn A', role, mustChangePassword: false });
    const list = signal<readonly AppNotification[]>(selected ? [selected] : []);
    const notifications = {
      loading: signal(false),
      deletingId: signal(''),
      error: signal(''),
      filters: signal({ read: 'all', type: '', sort: 'newest' }),
      selected: signal<AppNotification | null>(selected),
      unreadCount: signal(0),
      types: signal<string[]>([]),
      filteredNotifications: list,
      unreadNotifications: signal<AppNotification[]>([]),
      connect: vi.fn(),
      disconnect: vi.fn(),
      load: vi.fn(),
      select: vi.fn(),
      clearSelection: vi.fn(),
      markRead: vi.fn(),
      delete: vi.fn(),
      setReadFilter: vi.fn(),
      setTypeFilter: vi.fn(),
      setSortFilter: vi.fn(),
    };
    TestBed.configureTestingModule({
      imports: [Header],
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: Auth, useValue: { user, logout: vi.fn() } },
        { provide: NotificationsStore, useValue: notifications },
      ],
    });
    const fixture: ComponentFixture<Header> = TestBed.createComponent(Header);
    fixture.detectChanges();
    return { fixture, el: fixture.nativeElement as HTMLElement };
  };

  const openPanel = (fixture: ComponentFixture<Header>) => {
    (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>('.app-notification-button')?.click();
    fixture.detectChanges();
  };

  const notification = (referenceType: string, type: string, referenceId = 'ref-1'): AppNotification => ({
    id: 'n1', title: 'Thông báo', body: '', createdAt: '2026-10-31T08:00:00Z', isRead: false, type, referenceType, referenceId,
  });

  it('shows the email in the profile menu and hides the region picker for field roles', () => {
    const { fixture, el } = setup('MaintenanceTechnician');
    expect(el.querySelector('.app-user-display-name')?.textContent?.trim()).toBe('Nguyễn Văn A');
    el.querySelector<HTMLButtonElement>('.app-header-user-btn')?.click();
    fixture.detectChanges();
    expect(el.querySelector('.app-profile-menu-header .menu-user-email')?.textContent?.trim()).toBe('nv.a@evn.vn');
    expect(el.querySelector('.app-profile-menu-header .menu-user-role')?.textContent?.trim()).toBe('Kỹ thuật viên');
    expect(el.querySelector('.app-facility-wrap')).toBeNull();
  });

  it('renders the brand with an optimized descriptive logo and readable Vietnamese copy', () => {
    const { el } = setup('Inspector');
    const brand = el.querySelector<HTMLAnchorElement>('.app-header-brand');
    const logo = brand?.querySelector<HTMLImageElement>('img');

    expect(brand?.getAttribute('aria-label')).toBe('Trang chủ Giám sát Lưới điện UAV');
    expect(logo?.getAttribute('src')).toContain('/images/uav-pms-logo.webp');
    expect(logo?.getAttribute('alt')).toBe('Biểu trưng UAV-PMS');
    expect(logo?.width).toBe(40);
    expect(logo?.height).toBe(40);
    expect(el.querySelector('.brand-top-text')?.textContent?.trim()).toBe('Giám sát Lưới điện UAV');
    expect(el.querySelector('.brand-bottom-text')?.textContent?.trim()).toBe('Quản lý kỹ thuật vận hành');
  });

  it('exposes accessible labels and menu state for both header action buttons', () => {
    const { el } = setup('Inspector');
    const notificationButton = el.querySelector<HTMLButtonElement>('.app-notification-button');
    const userButton = el.querySelector<HTMLButtonElement>('.app-header-user-btn');

    expect(notificationButton?.type).toBe('button');
    expect(notificationButton?.getAttribute('aria-label')).toBe('Thông báo');
    expect(notificationButton?.querySelector('[aria-hidden="true"]')).not.toBeNull();
    expect(userButton?.type).toBe('button');
    expect(userButton?.getAttribute('aria-label')).toBe('Tài khoản người dùng');
    expect(userButton?.getAttribute('aria-expanded')).toBe('false');
  });

  it('hides the removed region picker and shows manager role and audit logs in profile menu', () => {
    const { fixture, el } = setup('Manager');
    expect(el.querySelector('.app-facility-wrap')).toBeNull();
    el.querySelector<HTMLButtonElement>('.app-header-user-btn')?.click();
    fixture.detectChanges();
    expect(el.querySelector('.app-profile-menu-header .menu-user-role')?.textContent?.trim()).toBe('Quản lý vận hành');
    expect(el.querySelector('.app-profile-menu')?.textContent).toContain('Nhật ký hệ thống');
  });

  it('links an assignment notification to the acceptance page for an inspector', () => {
    const { fixture, el } = setup('Inspector', notification('MISSION', 'MISSION_DISPATCH', 'm1'));
    openPanel(fixture);
    const link = el.querySelector<HTMLAnchorElement>('.notification-go-mission-btn');
    expect(link?.getAttribute('href')).toBe('/missions/m1/inspector');
    expect(link?.textContent).toContain('Tiếp nhận nhiệm vụ');
    expect(el.querySelector('.notification-detail dd')?.textContent?.trim()).toBe('Nhiệm vụ');
  });

  it('keeps the read tabs and refresh action without the advanced filter panel', () => {
    const { fixture, el } = setup('Manager');
    openPanel(fixture);
    expect(el.querySelector('.notification-filters-btn, .notification-filter-menu')).toBeNull();
    expect(el.querySelector('.notification-header-actions')?.textContent).toContain('Làm mới');
    expect(el.textContent).toContain('Tất cả');
    expect(el.textContent).toContain('Chưa đọc');
  });

  it('links a maintenance ticket notification for a technician', () => {
    const { fixture, el } = setup('Technician', notification('MaintenanceTicket', 'MAINTENANCE_ASSIGNED', 't1'));
    openPanel(fixture);
    expect(el.querySelector('.notification-go-mission-btn')?.getAttribute('href')).toBe('/maintenance/t1');
  });

  it('links an AI anomaly notification for field roles allowed on /ai-review', () => {
    const { fixture, el } = setup('Inspector', notification('DetectedAnomaly', 'CriticalAlert', 'a1'));
    openPanel(fixture);
    expect(el.querySelector('.notification-detail')).not.toBeNull();
    expect(el.querySelector('.notification-go-mission-btn')?.getAttribute('href')).toBe('/ai-review/a1');
  });

  it('shows no link when the referenced entity has no active page', () => {
    const { fixture, el } = setup('Inspector', notification('EmergencyAlert', 'EmergencyAlert', 'e1'));
    openPanel(fixture);
    expect(el.querySelector('.notification-detail')).not.toBeNull();
    expect(el.querySelector('.notification-go-mission-btn')).toBeNull();
  });
});
