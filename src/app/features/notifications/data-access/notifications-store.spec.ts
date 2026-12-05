import '@angular/compiler';
import { HttpErrorResponse } from '@angular/common/http';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { HubConnection, HubConnectionBuilder, HubConnectionState } from '@microsoft/signalr';
import { of, throwError } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Auth } from '../../../core/auth/auth';
import { BackendFallbackService } from '../../../core/http/backend-fallback.service';
import { ToastService, toastActionKey } from '../../../core/toast/toast.service';
import { NotificationsApi } from './notifications-api';
import { NotificationsRealtime } from './notifications-realtime';
import { NotificationsStore } from './notifications-store';

describe('NotificationsStore & NotificationsRealtime (C-05)', () => {
  let store: NotificationsStore;
  let realtime: NotificationsRealtime;
  let toast: ToastService;
  let getHistoryMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    getHistoryMock = vi.fn(() => of([]));

    TestBed.configureTestingModule({
      providers: [
        NotificationsStore,
        NotificationsRealtime,
        ToastService,
        {
          provide: NotificationsApi,
          useValue: {
            getHistory: getHistoryMock,
            getById: vi.fn(() => of()),
            markRead: vi.fn(() => of()),
            delete: vi.fn(() => of({})),
          },
        },
        {
          provide: Auth,
          useValue: {
            session: signal({ tokens: { accessToken: 'test-token' } }),
            user: signal(null),
          },
        },
        {
          provide: BackendFallbackService,
          useValue: {
            getActiveHubUrl: () => '/hubs/notifications',
            isUsingFallback: () => false,
            fallbackHubUrl: '/hubs/notifications',
            activateFallback: vi.fn(),
          },
        },
      ],
    });

    toast = TestBed.inject(ToastService);
    realtime = TestBed.inject(NotificationsRealtime);
    store = TestBed.inject(NotificationsStore);
  });

  afterEach(() => {
    vi.useRealTimers();
    toast.clear();
    realtime.disconnect();
    vi.restoreAllMocks();
    TestBed.resetTestingModule();
  });

  it('deduplicates duplicate notificationId/eventId events, emits 1 clean toast, and sorts createdAt DESC', () => {
    realtime.handleIncomingNotification(
      {
        notificationId: 'notif-1',
        type: 'MissionDispatched',
        referenceId: 'mission-1',
        title: 'Nhiệm vụ mới (Thông báo tự động)',
        body: 'Đã giao nhiệm vụ M-01',
        createdAt: '2026-11-30T08:00:00Z',
        isRead: false,
      },
      1_000,
    );

    realtime.handleIncomingNotification(
      {
        eventId: 'notif-1',
        type: 'MissionDispatched',
        referenceId: 'mission-1',
        title: 'Nhiệm vụ mới (Thông báo tự động)',
        body: 'Đã giao nhiệm vụ M-01',
        createdAt: '2026-11-30T08:00:00Z',
        isRead: false,
      },
      1_500,
    );

    realtime.handleIncomingNotification(
      {
        id: 'notif-2',
        type: 'CheckInCompleted',
        referenceId: 'mission-1',
        title: 'Check-in thành công',
        body: 'Phi công đã check-in tại cột 1',
        createdAt: '2026-11-30T09:00:00Z',
        isRead: false,
      },
      2_000,
    );

    expect(store.notifications().map((n) => n.id)).toEqual(['notif-2', 'notif-1']);
    expect(toast.toasts().length).toBe(2);
    expect(toast.toasts()[0].title).toBe('Nhiệm vụ mới');
  });

  it('deduplicates ID-less events by type + referenceId + actorId within 5s and expires after 5s', () => {
    vi.useFakeTimers();
    const payload = {
      type: 'MaintenanceTaskCreated',
      referenceId: 'ticket-99',
      actorId: 'user-7',
      title: 'Phiếu bảo trì mới',
      body: 'Đã tạo phiếu sửa chữa khẩn cấp',
      createdAt: '2026-11-30T10:00:00Z',
      isRead: false,
    };

    vi.setSystemTime(1_000);
    realtime.handleIncomingNotification(payload);

    vi.setSystemTime(4_000);
    realtime.handleIncomingNotification(payload);

    expect(store.notifications().length).toBe(1);
    expect(toast.toasts().length).toBe(1);

    toast.clear();
    vi.setSystemTime(6_500);
    realtime.handleIncomingNotification({ ...payload, createdAt: '2026-11-30T10:00:06Z' });

    expect(store.notifications().length).toBe(2);
    expect(toast.toasts().length).toBe(1);
  });

  it('matches local creation by reference and preserves separate actions with identical copy', () => {
    toast.suppressTag(toastActionKey('mission-create', 'm-local'));
    toast.action('mission-create', 'm-local');
    for (const referenceId of ['m-local', 'm-other', 'm-third']) {
      realtime.handleIncomingNotification({
        eventId: `event-${referenceId}`, type: 'MissionCreated', referenceId,
        title: 'Nhiệm vụ mới', body: 'Đã tạo từ thẩm định tiền nhiệm vụ [PMA-001]: Confirmed',
      });
    }
    expect(toast.toasts().map((item) => item.actionKey)).toEqual([
      'mission-create:m-local', 'mission-create:m-other', 'mission-create:m-third',
    ]);
    expect(toast.toasts().every((item) => item.message === 'Tạo nhiệm vụ thành công.')).toBe(true);
  });

  it('automatically rejoins tracked mission and assessment groups on SignalR onreconnected', async () => {
    let reconnectedCallback: (() => void) | undefined;
    const invokeSpy = vi.fn().mockResolvedValue(undefined);
    const fakeHub: Partial<HubConnection> = {
      state: HubConnectionState.Connected,
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
      invoke: invokeSpy,
      on: vi.fn(),
      onreconnecting: vi.fn(),
      onclose: vi.fn(),
      onreconnected: vi.fn((cb: (connectionId?: string) => void) => {
        reconnectedCallback = () => cb('reconn-1');
      }),
    };
    vi.spyOn(HubConnectionBuilder.prototype, 'build').mockReturnValue(fakeHub as HubConnection);

    realtime.joinMission('mission_m-101');
    realtime.joinAssessment('a-202');
    realtime.joinAssessmentsList();
    realtime.connect();
    await Promise.resolve();

    invokeSpy.mockClear();
    expect(reconnectedCallback).toBeDefined();
    reconnectedCallback?.();

    expect(invokeSpy).toHaveBeenCalledWith('JoinGroup', 'mission_m-101');
    expect(invokeSpy).toHaveBeenCalledWith('JoinGroup', 'assessment_a-202');
    expect(invokeSpy).toHaveBeenCalledWith('JoinGroup', 'assessments');
  });

  it('forwards MissionReminderSent to the global notification store', async () => {
    const handlers = new Map<string, (payload: unknown) => void>();
    const fakeHub: Partial<HubConnection> = {
      state: HubConnectionState.Connected,
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
      invoke: vi.fn().mockResolvedValue(undefined),
      on: vi.fn((eventName: string, handler: (payload: unknown) => void) => {
        handlers.set(eventName, handler);
      }),
      onreconnecting: vi.fn(),
      onclose: vi.fn(),
      onreconnected: vi.fn(),
    };
    vi.spyOn(HubConnectionBuilder.prototype, 'build').mockReturnValue(fakeHub as HubConnection);

    const lifecycleTypes: string[] = [];
    realtime.missionEvents$.subscribe((event) => lifecycleTypes.push(event.type));
    realtime.connect();
    await Promise.resolve();

    handlers.get('MissionReminderSent')?.({
      eventId: 'reminder-1',
      missionId: 'mission-1',
      message: 'Quản lý yêu cầu bạn xác nhận tiếp nhận nhiệm vụ.',
      timestamp: '2026-12-05T08:00:00Z',
    });

    expect(lifecycleTypes).toEqual(['REMINDER']);
    expect(store.notifications()).toEqual([
      expect.objectContaining({
        id: 'reminder-1',
        type: 'MISSION_REMINDER',
        referenceType: 'Mission',
        referenceId: 'mission-1',
        body: 'Quản lý yêu cầu bạn xác nhận tiếp nhận nhiệm vụ.',
        isRead: false,
      }),
    ]);
    expect(toast.toasts().length).toBe(1);
  });

  it('surfaces real HTTP 403 error from load() instead of swallowing', () => {
    getHistoryMock.mockReturnValueOnce(
      throwError(() => new HttpErrorResponse({ status: 403, statusText: 'Forbidden' })),
    );

    store.load('user-1');

    expect(store.error()).toBe('Bạn không có quyền thực hiện thao tác này.');
    expect(toast.toasts().some((item) => item.type === 'error')).toBe(true);
  });
});
