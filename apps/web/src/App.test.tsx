import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from './App.js';
import type { ResourceLimitSnapshot } from './api.js';
import * as threadHistoryCache from './threadHistoryCache.js';
import { clearNavigationCache, writeNavigationCache } from './navigationCache.js';

const session = {
  authenticated: true,
  username: 'nick',
  csrfToken: 'csrf-token',
  expiresAt: '2027-01-01T00:00:00.000Z',
};

const project = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'AI Chat Bot',
  path: '/srv/projects/ai-chat-bot',
  defaultModel: 'gpt-test',
  defaultReasoningEffort: 'medium',
  defaultPermissionPreset: 'workspace-write',
  archived: false,
  createdAt: '2026-09-27T10:00:00.000Z',
  updatedAt: '2026-09-27T10:00:00.000Z',
};

const thread = {
  id: 'thread-1',
  projectId: project.id,
  name: 'Frontend task',
  preview: 'Build UI',
  model: 'gpt-test',
  status: 'idle',
  activeTurnId: null,
  archived: false,
  instructionSources: ['/srv/projects/ai-chat-bot/AGENTS.md'],
  createdAt: '2026-09-27T10:00:00.000Z',
  updatedAt: '2026-09-27T10:00:00.000Z',
};

const models = [
  {
    id: 'gpt-test',
    displayName: 'GPT Test',
    isDefault: true,
    defaultReasoningEffort: 'medium',
    supportedReasoningEfforts: [
      { reasoningEffort: 'low', description: 'Fast' },
      { reasoningEffort: 'medium', description: 'Balanced' },
    ],
  },
];

const capabilities = {
  codexVersion: '1.2.3',
  authenticated: true,
  account: { type: 'chatgpt' as const, email: 'old@example.com', planType: 'plus' },
  appServerReady: true,
  transcription: {
    available: true,
    model: 'onnx-community/whisper-base',
    maxBytes: 10 * 1024 * 1024,
    maxDurationSeconds: 300,
  },
  notifications: {
    available: true,
    vapidPublicKey: 'BEl62iUYgUivxIkv69yViEuiBIa40HI4o2TjDqFr6BkDHRMYitVCCfZwzVQHBGEY',
  },
  projectRoots: ['/srv/projects'],
  skills: [
    { name: 'multi-agent-orchestrator', path: '/etc/codex/skills/orchestrator', enabled: true },
  ],
  rateLimits: [
    {
      limitId: 'codex',
      limitName: 'Codex',
      planType: 'plus',
      primary: { usedPercent: 27, windowDurationMins: 300, resetsAt: 1_800_000_000 },
      secondary: null,
    },
  ],
  rateLimitReset: {
    supported: true,
    accountBinding: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    enabled: false,
    availableCount: 2,
    state: 'idle' as const,
    version: 1,
    updatedAt: '2026-10-08T10:00:00.000Z',
    lastOutcome: null,
    lastOutcomeAt: null,
    resumedTaskCount: 0,
    message: null,
  },
  usage: {
    summary: {
      lifetimeTokens: 123456,
      currentStreakDays: 4,
      longestStreakDays: 9,
      peakDailyTokens: 23456,
      longestRunningTurnSec: 321,
    },
    dailyUsageBuckets: null,
  },
  threadPerformance: {
    threadId: thread.id,
    last: {
      turnId: 'turn-performance-1',
      completedAt: '2026-10-09T10:00:00.000Z',
      outputTokens: 240,
      timeToFirstOutputMs: 850,
      generationDurationMs: 4_000,
      totalDurationMs: 10_000,
      generationTokensPerSecond: 60,
      effectiveTokensPerSecond: 24,
    },
    recent: {
      sampleSize: 3,
      medianGenerationTokensPerSecond: 55.5,
      medianTimeToFirstOutputMs: 900,
    },
  },
  warnings: [],
};

const resourceLimits = {
  capacity: {
    cpuCores: 8,
    memoryBytes: 16 * 1024 ** 3,
    memoryAvailableBytes: 10 * 1024 ** 3,
    tasks: 1024,
    measuredAt: '2026-09-28T10:00:00.000Z',
  },
  desired: {
    mode: 'auto' as const,
    cpuCores: null,
    memoryBytes: null,
    tasks: null,
    maxParallelAgents: null,
  },
  effective: { cpuCores: 8, memoryBytes: 16 * 1024 ** 3, tasks: 1024, maxParallelAgents: 4 },
  state: 'applied' as const,
  version: 1,
  updatedAt: '2026-09-28T10:00:00.000Z',
  appliedAt: '2026-09-28T10:00:00.000Z',
  warning: null,
};

const unavailableCodexUpdate = {
  state: 'unavailable' as const,
  currentVersion: 'codex-cli 1.2.3',
  availableVersion: null,
  candidateReleaseId: null,
  lastResult: null,
};

const currentCodexUpdateDiscovery = {
  state: 'current' as const,
  currentVersion: 'codex-cli 1.2.3',
  latestVersion: 'codex-cli 1.2.3',
  checkedAt: '2026-10-01T16:00:00.000Z',
};

const subagents = [
  {
    id: 'agent-1',
    rootThreadId: 'thread-1',
    parentThreadId: 'thread-1',
    agentPath: '/root/ui',
    nickname: 'Верстальщик',
    role: 'Адаптивный интерфейс',
    model: 'gpt-test',
    reasoningEffort: 'medium',
    status: 'running' as const,
    message: 'Проверяет мобильный вид',
    startedAt: '2026-09-28T09:59:00.000Z',
    lastActivityAt: '2026-09-28T10:00:00.000Z',
    completedAt: null,
  },
];

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  readonly url: string;
  private readonly target = new EventTarget();
  close = vi.fn();
  addEventListener = vi.fn((type: string, listener: EventListenerOrEventListenerObject) =>
    this.target.addEventListener(type, listener),
  );
  removeEventListener = vi.fn((type: string, listener: EventListenerOrEventListenerObject) =>
    this.target.removeEventListener(type, listener),
  );
  dispatchEvent = (event: Event) => this.target.dispatchEvent(event);

  constructor(url: string | URL) {
    this.url = String(url);
    FakeEventSource.instances.push(this);
  }

  emit(payload: unknown, eventName?: string) {
    const kind =
      payload &&
      typeof payload === 'object' &&
      'kind' in payload &&
      typeof payload.kind === 'string'
        ? payload.kind
        : 'message';
    this.dispatchEvent(
      new MessageEvent(eventName ?? kind, {
        data: JSON.stringify(payload),
      }),
    );
  }
}

class FakeXMLHttpRequest extends EventTarget {
  static instances: FakeXMLHttpRequest[] = [];
  static autoRespond = true;
  readonly upload = new EventTarget();
  status = 0;
  responseText = '';
  withCredentials = false;
  method = '';
  url = '';
  body: Document | XMLHttpRequestBodyInit | null = null;
  headers = new Map<string, string>();

  constructor() {
    super();
    FakeXMLHttpRequest.instances.push(this);
  }

  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }

  setRequestHeader(name: string, value: string) {
    this.headers.set(name, value);
  }

  send(body: Document | XMLHttpRequestBodyInit | null) {
    this.body = body;
    if (FakeXMLHttpRequest.autoRespond) queueMicrotask(() => this.complete());
  }

  abort() {
    this.dispatchEvent(new Event('abort'));
  }

  progress(loaded: number, total: number) {
    this.upload.dispatchEvent(
      new ProgressEvent('progress', { lengthComputable: true, loaded, total }),
    );
  }

  complete(status = 201) {
    const file = this.body instanceof FormData ? this.body.get('file') : null;
    const name = file instanceof File ? file.name : 'attachment.bin';
    const mediaType = file instanceof File ? file.type : 'application/octet-stream';
    const sizeBytes = file instanceof File ? file.size : 0;
    this.status = status;
    this.responseText = JSON.stringify({
      data: {
        id: `attachment-${FakeXMLHttpRequest.instances.indexOf(this) + 1}`,
        threadId: 'thread-1',
        name,
        mediaType,
        kind: mediaType.startsWith('image/') ? 'image' : 'file',
        sizeBytes,
        createdAt: '2026-09-27T10:10:00.000Z',
        url: `/api/threads/thread-1/attachments/attachment-1/content`,
      },
    });
    this.dispatchEvent(new Event('load'));
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function installAuthenticatedApi(
  overrides?: (url: string, init?: RequestInit) => Response | Promise<Response> | undefined,
) {
  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = requestUrl(input);
    const overridden = overrides?.(url, init);
    if (overridden) return Promise.resolve(overridden);
    if (url === '/api/auth/session') return Promise.resolve(jsonResponse(session));
    if (url === '/api/projects?archived=false') return Promise.resolve(jsonResponse([project]));
    if (url === '/api/projects?archived=true') return Promise.resolve(jsonResponse([]));
    if (url === '/api/navigation')
      return Promise.resolve(overrides?.('/api/projects?archived=false') ?? jsonResponse([project]))
        .then((response) => response.json())
        .then(async (projects: (typeof project)[]) => {
          const pages = await Promise.all(
            projects.map(async (item) => {
              const response = await Promise.resolve(
                overrides?.(`/api/threads?projectId=${item.id}&archived=false`) ??
                  jsonResponse([thread]),
              );
              return response.json() as Promise<(typeof thread)[]>;
            }),
          );
          return jsonResponse({ data: { projects, threads: pages.flat() } });
        });
    if (url === '/api/preferences/runtime')
      return Promise.resolve(
        jsonResponse({
          data: {
            model: 'gpt-test',
            reasoningEffort: 'medium',
            permissionPreset: 'workspace-write',
            approvalPolicy: 'on-request',
            updatedAt: '2026-09-27T10:00:00.000Z',
          },
        }),
      );
    if (url === '/api/models') return Promise.resolve(jsonResponse(models));
    if (url.startsWith('/api/system/capabilities'))
      return Promise.resolve(jsonResponse(capabilities));
    if (url === '/api/system/automatic-updates') return jsonResponse({ data: { enabled: false } });
    if (url === '/api/system/codex-update')
      return Promise.resolve(jsonResponse({ data: unavailableCodexUpdate }));
    if (url === '/api/system/codex-update/discovery')
      return Promise.resolve(jsonResponse({ data: currentCodexUpdateDiscovery }));
    if (url === '/api/system/resource-limits')
      return Promise.resolve(jsonResponse({ data: resourceLimits }));
    if (url.includes('/api/threads?')) return Promise.resolve(jsonResponse([thread]));
    if (url === '/api/threads/thread-1/subagents')
      return Promise.resolve(jsonResponse({ data: subagents }));
    if (/^\/api\/threads\/[^/]+\/attachments$/.test(url)) {
      return Promise.resolve(jsonResponse([]));
    }
    if (url === '/api/threads/thread-1') {
      return Promise.resolve(jsonResponse({ data: thread, events: [] }));
    }
    if (url === '/api/threads/thread-1/snapshot') {
      return Promise.resolve(jsonResponse({ data: thread, events: [] }));
    }
    if (url === '/api/threads/thread-1/turns' && init?.method === 'POST') {
      return Promise.resolve(jsonResponse({ data: { status: 'started', turnId: 'turn-started' } }));
    }
    return Promise.resolve(new Response(null, { status: 204 }));
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

async function openSettings(
  user: ReturnType<typeof userEvent.setup>,
  tab: 'Аккаунт' | 'Обновления' | 'Ресурсы' | 'Skills и инструкции' = 'Аккаунт',
) {
  await user.click(await screen.findByRole('button', { name: /Меню профиля/ }));
  await user.click(screen.getByRole('button', { name: 'Настройки' }));
  if (tab !== 'Аккаунт') await user.click(screen.getByRole('tab', { name: tab }));
  return screen.getByRole('dialog', { name: 'Настройки' });
}

beforeEach(() => {
  clearNavigationCache();
  FakeEventSource.instances = [];
  FakeXMLHttpRequest.instances = [];
  FakeXMLHttpRequest.autoRespond = true;
  vi.stubGlobal('EventSource', FakeEventSource);
  vi.stubGlobal('XMLHttpRequest', FakeXMLHttpRequest);
  Object.defineProperty(window, 'isSecureContext', {
    configurable: true,
    value: true,
  });
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    value: vi.fn(() => 'blob:preview'),
  });
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    value: vi.fn(() => undefined),
  });
});

function installPushApi() {
  const unsubscribe = vi.fn(() => Promise.resolve(true));
  const subscription = {
    endpoint: 'https://push.example/device-1',
    expirationTime: null,
    options: { userVisibleOnly: true, applicationServerKey: null },
    getKey: vi.fn(() => null),
    unsubscribe,
    toJSON: vi.fn(() => ({
      endpoint: 'https://push.example/device-1',
      expirationTime: null,
      keys: { p256dh: 'public-key', auth: 'auth-key' },
    })),
  } as unknown as PushSubscription;
  const pushManager = {
    getSubscription: vi.fn<() => Promise<PushSubscription | null>>(),
    permissionState: vi.fn(),
    subscribe: vi.fn(() => Promise.resolve(subscription)),
  };
  const registration = { pushManager } as unknown as ServiceWorkerRegistration;
  let installedRegistration: ServiceWorkerRegistration | undefined;
  const serviceWorker: Pick<ServiceWorkerContainer, 'getRegistration' | 'ready' | 'register'> = {
    getRegistration: vi.fn(() => Promise.resolve(installedRegistration)),
    ready: Promise.resolve(registration),
    register: vi.fn((_scriptURL: string | URL, _options?: RegistrationOptions) => {
      void _scriptURL;
      void _options;
      installedRegistration = registration;
      return Promise.resolve(registration);
    }),
  };
  pushManager.getSubscription.mockImplementation(() =>
    Promise.resolve(installedRegistration ? subscription : null),
  );
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: serviceWorker,
  });
  class TestNotification {
    static permission: NotificationPermission = 'default';
    static requestPermission = vi.fn(() => {
      TestNotification.permission = 'granted';
      return Promise.resolve<NotificationPermission>('granted');
    });
  }
  vi.stubGlobal('Notification', TestNotification);
  vi.stubGlobal('PushManager', class PushManager {});
  return {
    registration,
    serviceWorker,
    subscription,
    unsubscribe,
    pushManager,
    TestNotification,
  };
}

describe('App', () => {
  it('marks active chats in project and recent sidebar lists without marking idle chats', async () => {
    const runningThread = {
      ...thread,
      id: 'thread-running',
      name: 'Синхронизация лидов',
      status: 'active' as const,
      activeTurnId: 'turn-running',
      updatedAt: '2026-09-27T10:05:00.000Z',
    };
    installAuthenticatedApi((url) => {
      if (url.includes('/api/threads?')) return jsonResponse([thread, runningThread]);
      return undefined;
    });

    render(<App />);

    const projectRow = await screen.findByRole(
      'button',
      {
        name: 'Открыть чат проекта Синхронизация лидов — в работе',
      },
      { timeout: 3_000 },
    );
    expect(projectRow.textContent).not.toContain('В работе');
    expect(projectRow.querySelector('.thread-running-dot')).not.toBeNull();
    const recentRow = screen.getByRole('button', {
      name: 'Открыть недавний чат Синхронизация лидов — в работе',
    });
    expect(recentRow.textContent).not.toContain('В работе');
    expect(recentRow.querySelector('.thread-running-dot')).not.toBeNull();
    expect(
      screen.getByRole('button', { name: 'Открыть чат проекта Frontend task' }).textContent,
    ).not.toContain('В работе');
  });

  it('shows the disconnected Codex setup state and disables task entry', async () => {
    installAuthenticatedApi((url) => {
      if (url.startsWith('/api/system/capabilities'))
        return jsonResponse({ ...capabilities, authenticated: false, account: null });
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    expect(
      await screen.findByText('Codex не подключён. Войдите в аккаунт, чтобы запускать задачи.'),
    ).not.toBeNull();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Новый чат' }).disabled).toBe(
      true,
    );
    await user.click(screen.getByRole('button', { name: 'Открыть недавний чат Frontend task' }));
    expect((await screen.findByLabelText<HTMLTextAreaElement>('Сообщение Codex')).disabled).toBe(
      true,
    );
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: 'Отправить сообщение' }).disabled,
    ).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Подключить Codex' }));
    expect(await screen.findByRole('dialog', { name: 'Настройки' })).not.toBeNull();
  });

  it('submits an API key from account settings and shows the separate billing mode', async () => {
    const key = 'sk-test-secret-key-0123456789';
    let connected = false;
    const fetchMock = installAuthenticatedApi((url, init) => {
      if (url.startsWith('/api/system/capabilities'))
        return jsonResponse({
          ...capabilities,
          authenticated: connected,
          account: connected ? { type: 'apiKey', email: null, planType: null } : null,
        });
      if (url === '/api/system/codex-account/api-key' && init?.method === 'POST') {
        connected = true;
        return jsonResponse({ data: { type: 'apiKey', connected: true } });
      }
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole('button', { name: 'Подключить Codex' }));
    const keyInput = screen.getByLabelText<HTMLInputElement>('Или подключить OpenAI API-ключ');
    expect(keyInput.type).toBe('password');
    await user.type(keyInput, key);
    await user.click(screen.getByRole('button', { name: 'Подключить API-ключ' }));
    expect(await screen.findByText('Codex переключён на API-ключ.')).not.toBeNull();
    expect(screen.getByText('OpenAI API · отдельная оплата')).not.toBeNull();
    expect(keyInput.value).toBe('');
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/system/codex-account/api-key',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ apiKey: key }),
      }),
    );
    expect(
      new Headers(
        fetchMock.mock.calls.find(
          ([url]) => requestUrl(url) === '/api/system/codex-account/api-key',
        )?.[1]?.headers,
      ).get('X-CSRF-Token'),
    ).toBe(session.csrfToken);
    expect(JSON.stringify(localStorage)).not.toContain(key);
  });

  it.each(['TURN_CAPACITY_EXHAUSTED', 'RESOURCE_CAPACITY_EXHAUSTED'] as const)(
    'explains %s and preserves the unsent draft',
    async (capacityCode) => {
      const runningThread = {
        ...thread,
        id: 'thread-running',
        name: 'Занятая задача',
        status: 'active' as const,
        activeTurnId: 'turn-running',
      };
      installAuthenticatedApi((url, init) => {
        if (url.includes('/api/threads?')) return jsonResponse([thread, runningThread]);
        if (url === '/api/threads/thread-1/turns' && init?.method === 'POST') {
          return jsonResponse(
            {
              error: {
                code: capacityCode,
                message: capacityCode,
              },
            },
            429,
          );
        }
        return undefined;
      });
      const user = userEvent.setup();
      render(<App />);

      await user.click(
        await screen.findByRole('button', { name: 'Открыть недавний чат Frontend task' }),
      );
      const input = await screen.findByLabelText('Сообщение Codex');
      await user.type(input, 'Запусти после освобождения слота');
      await user.click(screen.getByRole('button', { name: 'Отправить сообщение' }));

      expect((await screen.findByRole('alert')).textContent).toContain(
        'Сейчас заняты все безопасные слоты задач',
      );
      expect((input as HTMLTextAreaElement).value).toBe('Запусти после освобождения слота');
      expect(document.querySelectorAll('.thread-running-dot')).toHaveLength(2);
    },
  );

  it('accepts a saturated task into the visible durable queue and clears the draft', async () => {
    const queuedTurn = {
      id: 7,
      threadId: thread.id,
      status: 'queued' as const,
      position: 2,
      errorCode: null,
      textPreview: 'Запусти после освобождения слота',
      attachmentCount: 0,
      createdAt: '2026-10-04T10:00:00.000Z',
    };
    installAuthenticatedApi((url, init) => {
      if (url === '/api/threads/thread-1/turns' && init?.method === 'POST')
        return jsonResponse({ data: { status: 'queued', queuedTurn } }, 202);
      if (url === '/api/threads/thread-1/queued-turns') return jsonResponse({ data: [queuedTurn] });
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    await user.click(
      await screen.findByRole('button', { name: 'Открыть недавний чат Frontend task' }),
    );
    const input = await screen.findByLabelText('Сообщение Codex');
    await user.type(input, queuedTurn.textPreview);
    await user.click(screen.getByRole('button', { name: 'Отправить сообщение' }));

    expect(await screen.findByText('Задача принята и ожидает запуска.')).not.toBeNull();
    const queue = screen.getByRole('region', { name: 'Задачи в очереди' });
    expect(within(queue).getByText('Ожидает завершения текущей работы')).not.toBeNull();
    expect(within(queue).getByText(queuedTurn.textPreview)).not.toBeNull();
    expect((input as HTMLTextAreaElement).value).toBe('');
  });

  it('restores queued tasks from thread detail after a page load', async () => {
    const queuedTurn = {
      id: 8,
      threadId: thread.id,
      status: 'queued' as const,
      position: 1,
      errorCode: null,
      textPreview: 'Проверь очередь после обновления',
      attachmentCount: 2,
      createdAt: '2026-10-04T10:05:00.000Z',
    };
    installAuthenticatedApi((url) => {
      if (url === '/api/threads/thread-1')
        return jsonResponse({ data: thread, events: [], queuedTurns: [queuedTurn] });
      if (url === '/api/threads/thread-1/queued-turns') return jsonResponse({ data: [queuedTurn] });
      return undefined;
    });

    render(<App />);

    const queue = await screen.findByRole('region', { name: 'Задачи в очереди' });
    expect(within(queue).getByText('Ожидает завершения текущей работы')).not.toBeNull();
    expect(within(queue).getByText(queuedTurn.textPreview)).not.toBeNull();
    expect(within(queue).getByText('2 вложений')).not.toBeNull();
  });

  it('shows queue positions only when several tasks are waiting', async () => {
    const queuedTurns = [1, 2].map((position) => ({
      id: 20 + position,
      threadId: thread.id,
      status: 'queued' as const,
      position,
      errorCode: null,
      textPreview: `Ожидающая задача ${position}`,
      attachmentCount: 0,
      createdAt: `2026-10-04T10:0${position}:00.000Z`,
    }));
    installAuthenticatedApi((url) => {
      if (url === '/api/threads/thread-1')
        return jsonResponse({ data: thread, events: [], queuedTurns });
      if (url === '/api/threads/thread-1/queued-turns') return jsonResponse({ data: queuedTurns });
      return undefined;
    });

    render(<App />);

    const queue = await screen.findByRole('region', { name: 'Задачи в очереди' });
    expect(within(queue).getByText('В очереди · позиция 1')).not.toBeNull();
    expect(within(queue).getByText('В очереди · позиция 2')).not.toBeNull();
  });

  it('cancels a queued task once, exposes the pending state, and removes the card', async () => {
    const queuedTurn = {
      id: 10,
      threadId: thread.id,
      status: 'queued' as const,
      position: 1,
      errorCode: null,
      textPreview: 'Эту задачу можно отменить',
      attachmentCount: 0,
      createdAt: '2026-10-04T10:07:00.000Z',
    };
    let finishCancellation!: (response: Response) => void;
    const cancellationResponse = new Promise<Response>((resolve) => {
      finishCancellation = resolve;
    });
    const fetchMock = installAuthenticatedApi((url, init) => {
      if (url === '/api/threads/thread-1')
        return jsonResponse({ data: thread, events: [], queuedTurns: [queuedTurn] });
      if (url === '/api/threads/thread-1/queued-turns/10' && init?.method === 'DELETE')
        return cancellationResponse;
      if (url === '/api/threads/thread-1/queued-turns') return jsonResponse({ data: [queuedTurn] });
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    const queue = await screen.findByRole('region', { name: 'Задачи в очереди' });
    const cancelButton = within(queue).getByRole('button', { name: 'Отменить задачу' });
    await user.click(cancelButton);

    const pendingButton = within(queue).getByRole('button', { name: 'Отменяем…' });
    expect(pendingButton.hasAttribute('disabled')).toBe(true);
    expect(pendingButton.getAttribute('aria-busy')).toBe('true');
    await user.click(pendingButton);
    expect(
      fetchMock.mock.calls.filter(
        ([input, init]) =>
          requestUrl(input) === '/api/threads/thread-1/queued-turns/10' &&
          init?.method === 'DELETE',
      ),
    ).toHaveLength(1);
    const cancelCall = fetchMock.mock.calls.find(
      ([input, init]) =>
        requestUrl(input) === '/api/threads/thread-1/queued-turns/10' && init?.method === 'DELETE',
    );
    expect(new Headers(cancelCall?.[1]?.headers).get('X-CSRF-Token')).toBe('csrf-token');

    finishCancellation(new Response(null, { status: 204 }));

    expect(await screen.findByText('Задача отменена и удалена из очереди.')).not.toBeNull();
    await waitFor(() =>
      expect(screen.queryByRole('region', { name: 'Задачи в очереди' })).toBeNull(),
    );
  });

  it('keeps an in-flight cancellation guarded while navigating away and back', async () => {
    const otherThread = {
      ...thread,
      id: 'thread-2',
      name: 'Другой чат',
      preview: 'Параллельная задача',
      updatedAt: '2026-10-04T10:09:00.000Z',
    };
    const queuedTurn = {
      id: 12,
      threadId: thread.id,
      status: 'queued' as const,
      position: 1,
      errorCode: null,
      textPreview: 'Отмена продолжается при навигации',
      attachmentCount: 0,
      createdAt: '2026-10-04T10:09:00.000Z',
    };
    let finishCancellation!: (response: Response) => void;
    const cancellationResponse = new Promise<Response>((resolve) => {
      finishCancellation = resolve;
    });
    const fetchMock = installAuthenticatedApi((url, init) => {
      if (url.includes('/api/threads?')) return jsonResponse([thread, otherThread]);
      if (url === '/api/threads/thread-1')
        return jsonResponse({ data: thread, events: [], queuedTurns: [queuedTurn] });
      if (url === '/api/threads/thread-2')
        return jsonResponse({ data: otherThread, events: [], queuedTurns: [] });
      if (url === '/api/threads/thread-2/subagents') return jsonResponse({ data: [] });
      if (url === '/api/threads/thread-1/queued-turns/12' && init?.method === 'DELETE')
        return cancellationResponse;
      if (url === '/api/threads/thread-1/queued-turns') return jsonResponse({ data: [queuedTurn] });
      if (url === '/api/threads/thread-2/queued-turns') return jsonResponse({ data: [] });
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    const queue = await screen.findByRole('region', { name: 'Задачи в очереди' });
    await user.click(within(queue).getByRole('button', { name: 'Отменить задачу' }));
    expect(within(queue).getByRole('button', { name: 'Отменяем…' })).not.toBeNull();

    await user.click(screen.getByRole('button', { name: 'Открыть недавний чат Другой чат' }));
    await screen.findByRole('heading', { name: 'Другой чат' });
    await user.click(screen.getByRole('button', { name: 'Открыть недавний чат Frontend task' }));

    const restoredQueue = await screen.findByRole('region', { name: 'Задачи в очереди' });
    const pendingButton = within(restoredQueue).getByRole('button', { name: 'Отменяем…' });
    expect(pendingButton.hasAttribute('disabled')).toBe(true);
    await user.click(pendingButton);
    expect(
      fetchMock.mock.calls.filter(
        ([input, init]) =>
          requestUrl(input) === '/api/threads/thread-1/queued-turns/12' &&
          init?.method === 'DELETE',
      ),
    ).toHaveLength(1);

    finishCancellation(new Response(null, { status: 204 }));

    expect(await screen.findByText('Задача отменена и удалена из очереди.')).not.toBeNull();
    await waitFor(() =>
      expect(screen.queryByRole('region', { name: 'Задачи в очереди' })).toBeNull(),
    );
  });

  it('keeps the queued card and explains a cancellation race', async () => {
    const queuedTurn = {
      id: 11,
      threadId: thread.id,
      status: 'queued' as const,
      position: 1,
      errorCode: null,
      textPreview: 'Задача могла уже запуститься',
      attachmentCount: 0,
      createdAt: '2026-10-04T10:08:00.000Z',
    };
    installAuthenticatedApi((url, init) => {
      if (url === '/api/threads/thread-1')
        return jsonResponse({ data: thread, events: [], queuedTurns: [queuedTurn] });
      if (url === '/api/threads/thread-1/queued-turns/11' && init?.method === 'DELETE')
        return jsonResponse(
          { error: { code: 'QUEUED_TURN_NOT_CANCELLABLE', message: 'Already started' } },
          409,
        );
      if (url === '/api/threads/thread-1/queued-turns') return jsonResponse({ data: [queuedTurn] });
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    const queue = await screen.findByRole('region', { name: 'Задачи в очереди' });
    await user.click(within(queue).getByRole('button', { name: 'Отменить задачу' }));

    expect((await screen.findByRole('alert')).textContent).toContain(
      'возможно, она уже запущена или исчезла из очереди',
    );
    expect(within(queue).getByText(queuedTurn.textPreview)).not.toBeNull();
    expect(within(queue).getByRole('button', { name: 'Отменить задачу' })).not.toBeNull();
  });

  it('keeps an ambiguous start visible without offering an unsafe retry', async () => {
    const queuedTurn = {
      id: 9,
      threadId: thread.id,
      status: 'needsReview' as const,
      position: null,
      errorCode: 'IDEMPOTENCY_OUTCOME_UNKNOWN',
      textPreview: 'Не повторять без сверки',
      attachmentCount: 1,
      createdAt: '2026-10-04T10:06:00.000Z',
    };
    installAuthenticatedApi((url) => {
      if (url === '/api/threads/thread-1')
        return jsonResponse({ data: thread, events: [], queuedTurns: [queuedTurn] });
      if (url === '/api/threads/thread-1/queued-turns') return jsonResponse({ data: [queuedTurn] });
      return undefined;
    });
    render(<App />);

    const queue = await screen.findByRole('region', { name: 'Задачи в очереди' });
    expect(within(queue).getByText('Требует проверки')).not.toBeNull();
    expect(within(queue).getByText(queuedTurn.textPreview)).not.toBeNull();
    expect(
      within(queue).getByText(
        'Сервер проверяет запуск в Codex и не отправит задачу повторно. Архив сохранит запись. Если работа уже началась, она продолжится.',
      ),
    ).not.toBeNull();
    expect(within(queue).queryByRole('button', { name: /повтор|отмен/i })).toBeNull();
    expect(within(queue).getByRole('button', { name: 'Проверить сейчас' })).not.toBeNull();
    expect(within(queue).getByRole('button', { name: 'Новый чат' })).not.toBeNull();
    expect(within(queue).getByRole('button', { name: 'Архивировать чат' })).not.toBeNull();
  });

  it('shows reconciliation progress once and refreshes the resolved thread and queue', async () => {
    const queuedTurn = {
      id: 13,
      threadId: thread.id,
      status: 'needsReview' as const,
      position: null,
      errorCode: 'IDEMPOTENCY_OUTCOME_UNKNOWN',
      textPreview: 'Найди уже запущенную задачу',
      attachmentCount: 0,
      createdAt: '2026-10-04T10:10:00.000Z',
    };
    let finishReconciliation!: (response: Response) => void;
    const reconciliationResponse = new Promise<Response>((resolve) => {
      finishReconciliation = resolve;
    });
    let reconciled = false;
    const fetchMock = installAuthenticatedApi((url, init) => {
      if (url === '/api/threads/thread-1')
        return jsonResponse({
          data: thread,
          events: [],
          queuedTurns: reconciled ? [] : [queuedTurn],
        });
      if (url === '/api/threads/thread-1/queued-turns/13/reconcile' && init?.method === 'POST')
        return reconciliationResponse;
      if (url === '/api/threads/thread-1/queued-turns')
        return jsonResponse({ data: reconciled ? [] : [queuedTurn] });
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    const queue = await screen.findByRole('region', { name: 'Задачи в очереди' });
    await user.click(within(queue).getByRole('button', { name: 'Проверить сейчас' }));

    const busyButton = within(queue).getByRole('button', { name: 'Проверяем…' });
    expect(busyButton.hasAttribute('disabled')).toBe(true);
    expect(busyButton.getAttribute('aria-busy')).toBe('true');
    await user.click(busyButton);
    expect(
      fetchMock.mock.calls.filter(
        ([input, init]) =>
          requestUrl(input) === '/api/threads/thread-1/queued-turns/13/reconcile' &&
          init?.method === 'POST',
      ),
    ).toHaveLength(1);

    reconciled = true;
    finishReconciliation(jsonResponse({ data: { status: 'resolved', turnId: 'turn-confirmed' } }));

    expect(
      await screen.findByText(
        'Запуск задачи найден в Codex. Чат обновлён; повторная отправка не выполнялась.',
      ),
    ).not.toBeNull();
    await waitFor(() =>
      expect(screen.queryByRole('region', { name: 'Задачи в очереди' })).toBeNull(),
    );
    expect(
      fetchMock.mock.calls.some(
        ([input]) => requestUrl(input) === '/api/threads/thread-1/queued-turns',
      ),
    ).toBe(true);
  });

  it('keeps an unresolved ambiguous task visible and explicitly confirms no retry', async () => {
    const queuedTurn = {
      id: 14,
      threadId: thread.id,
      status: 'needsReview' as const,
      position: null,
      errorCode: 'IDEMPOTENCY_OUTCOME_UNKNOWN',
      textPreview: 'Пока не найденная задача',
      attachmentCount: 0,
      createdAt: '2026-10-04T10:11:00.000Z',
    };
    installAuthenticatedApi((url, init) => {
      if (url === '/api/threads/thread-1')
        return jsonResponse({ data: thread, events: [], queuedTurns: [queuedTurn] });
      if (url === '/api/threads/thread-1/queued-turns/14/reconcile' && init?.method === 'POST') {
        return jsonResponse({
          data: {
            status: 'stillNeedsReview',
            reason: 'startMayStillArrive',
            canDismissLocal: false,
          },
        });
      }
      if (url === '/api/threads/thread-1/queued-turns') return jsonResponse({ data: [queuedTurn] });
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    const queue = await screen.findByRole('region', { name: 'Задачи в очереди' });
    await user.click(within(queue).getByRole('button', { name: 'Проверить сейчас' }));

    expect(
      await screen.findByText(
        'Прежний runtime ещё может подтвердить запуск. Задача не отправлена повторно и пока не может быть отменена.',
      ),
    ).not.toBeNull();
    expect(within(queue).getByText(queuedTurn.textPreview)).not.toBeNull();
    expect(within(queue).getByRole('button', { name: 'Проверить сейчас' })).not.toBeNull();
  });

  it('offers a local dismissal without claiming that the possible native task was stopped', async () => {
    const queuedTurn = {
      id: 16,
      threadId: thread.id,
      status: 'needsReview' as const,
      position: null,
      errorCode: 'IDEMPOTENCY_OUTCOME_UNKNOWN',
      textPreview: 'Спорная задача старого runtime',
      attachmentCount: 0,
      createdAt: '2026-10-04T10:14:00.000Z',
    };
    const fetchMock = installAuthenticatedApi((url, init) => {
      if (url === '/api/threads/thread-1')
        return jsonResponse({ data: thread, events: [], queuedTurns: [queuedTurn] });
      if (url === '/api/threads/thread-1/queued-turns') return jsonResponse({ data: [queuedTurn] });
      if (url === '/api/threads/thread-1/queued-turns/16/reconcile' && init?.method === 'POST') {
        const action = JSON.parse(typeof init.body === 'string' ? init.body : '') as {
          action: string;
        };
        return jsonResponse({
          data:
            action.action === 'dismissLocal'
              ? { status: 'dismissed' }
              : { status: 'stillNeedsReview', reason: 'notFound', canDismissLocal: true },
        });
      }
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    const queue = await screen.findByRole('region', { name: 'Задачи в очереди' });
    await user.click(within(queue).getByRole('button', { name: 'Проверить сейчас' }));
    expect(
      await within(queue).findByRole('button', { name: 'Скрыть локальную запись' }),
    ).not.toBeNull();
    await user.click(within(queue).getByRole('button', { name: 'Скрыть локальную запись' }));

    expect(
      await screen.findByText(
        'Запись скрыта локально. Чат можно архивировать, но возможная задача Codex не была остановлена.',
      ),
    ).not.toBeNull();
    await waitFor(() =>
      expect(screen.queryByRole('region', { name: 'Задачи в очереди' })).toBeNull(),
    );
    expect(
      fetchMock.mock.calls.some(
        ([input, init]) =>
          requestUrl(input) === '/api/threads/thread-1/queued-turns/16/reconcile' &&
          init?.body === JSON.stringify({ action: 'dismissLocal' }),
      ),
    ).toBe(true);
  });

  it('keeps project navigation available when runtime metadata is temporarily unavailable', async () => {
    const fetchMock = installAuthenticatedApi((url, init) => {
      if (url === '/api/preferences/runtime')
        return jsonResponse({
          data: {
            model: 'gpt-5.6-sol',
            reasoningEffort: 'high',
            permissionPreset: 'workspace-write',
            approvalPolicy: 'on-request',
            updatedAt: '2026-09-27T10:00:00.000Z',
          },
        });
      if (url === '/api/models' || url === '/api/system/capabilities')
        return jsonResponse({ error: { code: 'APP_SERVER_UNAVAILABLE', message: 'offline' } }, 503);
      if (url === '/api/threads/thread-1/turns' && init?.method === 'POST')
        return jsonResponse({ data: { status: 'started', turnId: 'turn-degraded-model' } });
      return undefined;
    });
    const user = userEvent.setup();

    render(<App />);

    expect(
      await screen.findByRole('button', { name: 'Открыть чат проекта Frontend task' }),
    ).not.toBeNull();
    expect(screen.getByRole('heading', { name: 'Frontend task' })).not.toBeNull();
    expect(screen.getByRole<HTMLSelectElement>('combobox', { name: 'Модель' }).value).toBe(
      'gpt-5.6-sol',
    );
    expect(
      screen.getByRole<HTMLSelectElement>('combobox', { name: 'Уровень reasoning' }).value,
    ).toBe('high');

    await user.type(await screen.findByLabelText('Сообщение Codex'), 'Используй выбранную модель');
    await user.click(screen.getByRole('button', { name: 'Отправить сообщение' }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/threads/thread-1/turns',
        expect.objectContaining({ method: 'POST' }),
      ),
    );
    const startCall = fetchMock.mock.calls.find(
      ([input, init]) =>
        requestUrl(input) === '/api/threads/thread-1/turns' && init?.method === 'POST',
    );
    const startBody = startCall?.[1]?.body;
    expect(JSON.parse(typeof startBody === 'string' ? startBody : '')).toMatchObject({
      model: 'gpt-5.6-sol',
      reasoningEffort: 'high',
    });
  });

  it('preserves the selected chat shell on a transient history failure and retries in place', async () => {
    let detailReads = 0;
    installAuthenticatedApi((url) => {
      if (url === '/api/threads/thread-1') {
        detailReads += 1;
        if (detailReads === 1)
          return jsonResponse(
            { error: { code: 'APP_SERVER_UNAVAILABLE', message: 'temporary outage' } },
            503,
          );
        return jsonResponse({ data: thread, events: [] });
      }
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    expect(await screen.findByText('Чат временно недоступен')).not.toBeNull();
    expect(screen.queryByText('Что будем делать?')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Frontend task' })).not.toBeNull();
    await user.click(screen.getByRole('button', { name: 'Повторить загрузку' }));

    await waitFor(() => expect(detailReads).toBe(2));
    expect(screen.queryByText('Чат временно недоступен')).toBeNull();
  });

  it('keeps a degraded saved transcript usable and offers an in-place refresh', async () => {
    const event = {
      id: 1,
      threadId: thread.id,
      turnId: 'turn-1',
      kind: 'user-message' as const,
      phase: 'completed' as const,
      payload: { text: 'Сохранённая задача' },
      createdAt: '2026-10-11T09:00:00.000Z',
    };
    installAuthenticatedApi((url) => {
      if (url === '/api/threads/thread-1')
        return jsonResponse({
          data: thread,
          events: [event],
          historyState: 'degraded',
          historyWarning: 'APP_SERVER_UNAVAILABLE',
        });
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    expect(await screen.findByText('Сохранённая задача')).not.toBeNull();
    expect(
      screen.getByText('Показана сохранённая история. Свежая сверка с Codex временно недоступна.'),
    ).not.toBeNull();
    expect(screen.getByLabelText<HTMLTextAreaElement>('Сообщение Codex').disabled).toBe(false);
    await user.click(screen.getByRole('button', { name: 'Обновить' }));
  });

  it.each([false, true])(
    'renders cached messages before revalidation even with an early empty preview (%s)',
    async (earlyPreview) => {
      const cachedEvent = {
        id: 10,
        threadId: thread.id,
        turnId: 'turn-cached',
        kind: 'agent-message' as const,
        phase: 'completed' as const,
        payload: { text: 'Мгновенно из локального кэша' },
        createdAt: '2026-10-11T08:00:00.000Z',
      };
      const authoritativeEvent = {
        ...cachedEvent,
        id: 11,
        turnId: 'turn-server',
        payload: { text: 'Свежий ответ сервера' },
      };
      const entry = {
        username: 'nick',
        threadId: thread.id,
        events: [cachedEvent],
        oldestEventId: 10,
        hasMore: true,
        savedAt: 1,
      };
      let releaseCache!: () => void;
      const cacheRead = vi
        .spyOn(threadHistoryCache, 'readThreadHistoryCache')
        .mockImplementationOnce(() =>
          earlyPreview
            ? new Promise((resolve) => {
                releaseCache = () => resolve(entry);
              })
            : Promise.resolve(entry),
        );
      let releaseHistory!: (response: Response) => void;
      const delayedHistory = new Promise<Response>((resolve) => {
        releaseHistory = resolve;
      });
      installAuthenticatedApi((url) => {
        if (earlyPreview && url === '/api/threads/thread-1/snapshot') {
          setTimeout(() => releaseCache(), 40);
          return jsonResponse({
            data: thread,
            events: [],
            historyState: 'degraded',
            historyWarning: 'REFRESH_PENDING',
          });
        }
        if (url === '/api/threads/thread-1') return delayedHistory;
        return undefined;
      });
      render(<App />);

      expect(await screen.findByText('Мгновенно из локального кэша')).not.toBeNull();
      expect(screen.queryByText('Свежий ответ сервера')).toBeNull();

      releaseHistory(
        jsonResponse({
          data: thread,
          events: [authoritativeEvent],
          oldestEventId: 11,
          historyTruncated: true,
        }),
      );
      expect(await screen.findByText('Свежий ответ сервера')).not.toBeNull();
      expect(screen.getByText('Мгновенно из локального кэша')).not.toBeNull();
      cacheRead.mockRestore();
    },
  );

  it('shows the authoritative reply while local storage and preview are stalled', async () => {
    const cache = vi
      .spyOn(threadHistoryCache, 'readThreadHistoryCache')
      .mockImplementation(() => new Promise(() => {}));
    try {
      installAuthenticatedApi((url) => {
        if (url === '/api/threads/thread-1/snapshot') return new Promise<Response>(() => {});
        if (url === '/api/threads/thread-1')
          return jsonResponse({
            data: thread,
            events: [
              {
                id: 93,
                threadId: thread.id,
                turnId: 'fast',
                kind: 'agent-message',
                phase: 'completed',
                payload: { text: 'Быстрая история', messagePhase: 'final_answer' },
                createdAt: '2026-10-12T08:00:00.000Z',
              },
            ],
          });
        return undefined;
      });
      render(<App />);
      expect(await screen.findByText('Быстрая история')).not.toBeNull();
    } finally {
      cache.mockRestore();
    }
  });
  it('shows saved chat navigation and recent messages while native requests are pending', async () => {
    const recentMessage = {
      id: 42,
      threadId: thread.id,
      turnId: 'turn-recent',
      kind: 'agent-message' as const,
      phase: 'completed' as const,
      payload: { text: 'Последний сохранённый ответ', messagePhase: 'final_answer' },
      createdAt: '2026-10-12T08:00:00.000Z',
    };
    let releaseList!: (response: Response) => void;
    let releaseHistory!: (response: Response) => void;
    const delayedList = new Promise<Response>((resolve) => {
      releaseList = resolve;
    });
    const delayedHistory = new Promise<Response>((resolve) => {
      releaseHistory = resolve;
    });
    installAuthenticatedApi((url) => {
      if (url === '/api/navigation')
        return jsonResponse({ data: { projects: [project], threads: [thread] } });
      if (url.includes('/api/threads?')) return delayedList;
      if (url === '/api/threads/thread-1') return delayedHistory;
      if (url === '/api/threads/thread-1/snapshot')
        return jsonResponse({
          data: thread,
          events: [recentMessage],
          eventCursor: 42,
          historyState: 'degraded',
          historyWarning: 'REFRESH_PENDING',
        });
      return undefined;
    });
    render(<App />);

    expect(
      await screen.findByRole('button', { name: 'Открыть чат проекта Frontend task' }),
    ).not.toBeNull();
    expect(await screen.findByText('Последний сохранённый ответ')).not.toBeNull();
    expect(
      screen.getByText('Показаны сохранённые сообщения. Проверяем текущее состояние чата.'),
    ).not.toBeNull();

    releaseList(jsonResponse([thread]));
    releaseHistory(jsonResponse({ data: thread, events: [recentMessage], eventCursor: 42 }));
    await waitFor(() =>
      expect(
        screen.queryByText('Показаны сохранённые сообщения. Проверяем текущее состояние чата.'),
      ).toBeNull(),
    );
  });

  it('paints authenticated local chat titles before server navigation responds', async () => {
    writeNavigationCache('nick', {
      projects: [{ ...project, defaultPermissionPreset: 'workspace-write' as const }],
      threads: [{ ...thread, status: 'idle' as const }],
    });
    let releaseNavigation!: (response: Response) => void;
    const delayedNavigation = new Promise<Response>((resolve) => {
      releaseNavigation = resolve;
    });
    installAuthenticatedApi((url) => {
      if (url === '/api/navigation') return delayedNavigation;
      return undefined;
    });
    render(<App />);

    expect(
      await screen.findByRole('button', { name: 'Открыть чат проекта Frontend task' }),
    ).not.toBeNull();
    releaseNavigation(jsonResponse({ data: { projects: [project], threads: [thread] } }));
  });

  it('restores recent conversation messages outside a noisy event tail after reload', async () => {
    const prompt = {
      id: 10,
      threadId: thread.id,
      turnId: 'older-turn',
      kind: 'user-message' as const,
      phase: 'completed' as const,
      payload: { text: 'Запрос до длинного хода работы' },
      createdAt: '2026-10-12T07:00:00.000Z',
    };
    const answer = {
      ...prompt,
      id: 11,
      kind: 'agent-message' as const,
      payload: { text: 'Ответ до длинного хода работы', messagePhase: 'final_answer' },
    };
    const terminal = {
      ...prompt,
      id: 12,
      kind: 'turn' as const,
      payload: { status: 'completed' },
    };
    installAuthenticatedApi((url) => {
      if (url === '/api/threads/thread-1')
        return jsonResponse({
          data: thread,
          events: [
            {
              ...prompt,
              id: 200,
              turnId: 'newer-turn',
              kind: 'warning',
              payload: { message: 'recent activity' },
            },
          ],
          conversationEvents: [prompt, answer, terminal],
          oldestEventId: 200,
          historyTruncated: true,
        });
      return undefined;
    });
    render(<App />);

    expect(await screen.findByText('Запрос до длинного хода работы')).not.toBeNull();
    expect(screen.getByText('Ответ до длинного хода работы')).not.toBeNull();
    expect(screen.getByLabelText('Итоговый ответ Codex')).not.toBeNull();
  });

  it('clears cached history and signs out when revalidation reports an expired session', async () => {
    const cacheRead = vi.spyOn(threadHistoryCache, 'readThreadHistoryCache').mockResolvedValueOnce({
      username: 'nick',
      threadId: thread.id,
      events: [
        {
          id: 10,
          threadId: thread.id,
          turnId: 'turn-cached',
          kind: 'agent-message',
          phase: 'completed',
          payload: { text: 'Кэш с истёкшей сессией' },
          createdAt: '2026-10-11T08:00:00.000Z',
        },
      ],
      oldestEventId: 10,
      hasMore: false,
      savedAt: 1,
    });
    const cacheClear = vi
      .spyOn(threadHistoryCache, 'clearThreadHistoryCache')
      .mockResolvedValueOnce();
    installAuthenticatedApi((url) => {
      if (url === '/api/threads/thread-1')
        return jsonResponse({ error: { code: 'SESSION_INVALID', message: 'expired' } }, 401);
      return undefined;
    });
    render(<App />);

    expect(await screen.findByRole('button', { name: 'Войти' })).not.toBeNull();
    expect(cacheClear).toHaveBeenCalled();
    expect(screen.queryByText('Кэш с истёкшей сессией')).toBeNull();
    cacheRead.mockRestore();
    cacheClear.mockRestore();
  });

  it('discards cached history when the authoritative thread is no longer available', async () => {
    const cacheRead = vi.spyOn(threadHistoryCache, 'readThreadHistoryCache').mockResolvedValueOnce({
      username: 'nick',
      threadId: thread.id,
      events: [
        {
          id: 10,
          threadId: thread.id,
          turnId: 'turn-cached',
          kind: 'agent-message',
          phase: 'completed',
          payload: { text: 'Удалённый сервером кэш' },
          createdAt: '2026-10-11T08:00:00.000Z',
        },
      ],
      oldestEventId: 10,
      hasMore: false,
      savedAt: 1,
    });
    const cacheClear = vi
      .spyOn(threadHistoryCache, 'clearThreadHistoryCache')
      .mockResolvedValueOnce();
    installAuthenticatedApi((url) => {
      if (url === '/api/threads/thread-1')
        return jsonResponse({ error: { code: 'THREAD_NOT_FOUND', message: 'missing' } }, 404);
      return undefined;
    });
    render(<App />);

    expect(await screen.findByText('Чат временно недоступен')).not.toBeNull();
    expect(cacheClear).toHaveBeenCalled();
    expect(screen.queryByText('Удалённый сервером кэш')).toBeNull();
    cacheRead.mockRestore();
    cacheClear.mockRestore();
  });

  it('labels a bounded history tail without treating it as a load error', async () => {
    const event = {
      id: 1,
      threadId: thread.id,
      turnId: 'turn-1',
      kind: 'user-message' as const,
      phase: 'completed' as const,
      payload: { text: 'Последняя сохранённая задача' },
      createdAt: '2026-10-11T09:00:00.000Z',
    };
    installAuthenticatedApi((url) => {
      if (url === '/api/threads/thread-1')
        return jsonResponse({
          data: thread,
          events: [event],
          historyState: 'complete',
          historyTruncated: true,
        });
      return undefined;
    });
    render(<App />);

    expect(await screen.findByText('Последняя сохранённая задача')).not.toBeNull();
    const notice = screen.getByText(
      'Показаны последние сообщения. Более ранняя история доступна по частям.',
    );
    expect(notice.closest('[role="status"]')).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Загрузить предыдущие сообщения' })).not.toBeNull();
    expect(screen.queryByText('Чат временно недоступен')).toBeNull();
  });

  it('loads an older history page in place and removes duplicate boundary events', async () => {
    const latestEvent = {
      id: 101,
      threadId: thread.id,
      turnId: 'turn-101',
      kind: 'user-message' as const,
      phase: 'completed' as const,
      payload: { text: 'Последняя задача' },
      createdAt: '2026-10-11T09:00:00.000Z',
    };
    const olderEvent = {
      ...latestEvent,
      id: 100,
      turnId: 'turn-100',
      payload: { text: 'Предыдущая задача' },
      createdAt: '2026-10-11T08:00:00.000Z',
    };
    const fetchMock = installAuthenticatedApi((url) => {
      if (url === '/api/threads/thread-1')
        return jsonResponse({
          data: thread,
          events: [latestEvent],
          oldestEventId: 101,
          historyTruncated: true,
        });
      if (url === '/api/threads/thread-1/history?before=101&limit=120')
        return jsonResponse({
          events: [olderEvent, latestEvent],
          oldestEventId: 100,
          hasMore: false,
        });
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    const loadOlderButton = await screen.findByRole('button', {
      name: 'Загрузить предыдущие сообщения',
    });
    const scroll = screen.getByLabelText<HTMLDivElement>('История чата');
    Object.defineProperty(scroll, 'scrollHeight', {
      configurable: true,
      get: () => (screen.queryByText('Предыдущая задача') ? 1_300 : 1_000),
    });
    scroll.scrollTop = 50;
    await user.click(loadOlderButton);

    expect(await screen.findByText('Предыдущая задача')).not.toBeNull();
    await waitFor(() => expect(scroll.scrollTop).toBe(350));
    expect(screen.getAllByText('Последняя задача')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Загрузить предыдущие сообщения' })).toBeNull();
    expect(
      fetchMock.mock.calls.some(
        ([input]) => requestUrl(input) === '/api/threads/thread-1/history?before=101&limit=120',
      ),
    ).toBe(true);
  });

  it('retries deferred lazy history once after the event stream opens', async () => {
    let detailReads = 0;
    installAuthenticatedApi((url) => {
      if (url === '/api/threads/thread-1') {
        detailReads += 1;
        return jsonResponse({
          data: thread,
          events: [],
          historyState: detailReads === 1 ? 'degraded' : 'complete',
          ...(detailReads === 1 ? { historyWarning: 'HISTORY_LOADING_DEFERRED' } : {}),
        });
      }
      return undefined;
    });
    render(<App />);

    expect(
      await screen.findByText(
        'Показаны последние сохранённые сообщения. Полная история загружается в фоне.',
      ),
    ).not.toBeNull();
    await waitFor(() =>
      expect(
        FakeEventSource.instances.find((instance) =>
          instance.url.includes('/api/threads/thread-1/events'),
        ),
      ).toBeDefined(),
    );
    const stream = FakeEventSource.instances.find((instance) =>
      instance.url.includes('/api/threads/thread-1/events'),
    );
    await act(() => stream?.dispatchEvent(new Event('open')));

    await waitFor(() => expect(detailReads).toBe(2));
    expect(
      screen.queryByText(
        'Показаны последние сохранённые сообщения. Полная история загружается в фоне.',
      ),
    ).toBeNull();
  });

  it('does not hide chat history when the attachment list is unavailable', async () => {
    const event = {
      id: 1,
      threadId: thread.id,
      turnId: 'turn-1',
      kind: 'user-message' as const,
      phase: 'completed' as const,
      payload: { text: 'История остаётся видимой' },
      createdAt: '2026-10-11T09:00:00.000Z',
    };
    installAuthenticatedApi((url) => {
      if (url === '/api/threads/thread-1') return jsonResponse({ data: thread, events: [event] });
      if (url === '/api/threads/thread-1/attachments')
        return jsonResponse({ error: { message: 'attachments offline' } }, 503);
      return undefined;
    });
    render(<App />);

    expect(await screen.findByText('История остаётся видимой')).not.toBeNull();
    expect(
      await screen.findByText(/История чата загружена, но список вложений временно недоступен/),
    ).not.toBeNull();
    expect(screen.queryByText('Чат временно недоступен')).toBeNull();
  });

  it('creates a fresh chat with a reviewed continuation draft without sending it', async () => {
    const draft = {
      sourceThreadId: thread.id,
      projectId: project.id,
      generatedAt: '2026-10-11T10:00:00.000Z',
      completeness: 'local-fallback' as const,
      text: 'Краткий контекст\n\nНезавершённая задача',
      omittedCompletedTurns: 2,
      sourceWork: { rootActive: true, activeSubagents: 1, queued: 1, needsReview: 0 },
      warnings: ['Исходный чат продолжает работу.'],
    };
    const freshThread = {
      ...thread,
      id: 'thread-fresh',
      name: null,
      preview: '',
      createdAt: '2026-10-11T10:01:00.000Z',
      updatedAt: '2026-10-11T10:01:00.000Z',
    };
    const fetchMock = installAuthenticatedApi((url, init) => {
      if (url === '/api/threads/thread-1')
        return jsonResponse({ error: { message: 'history unavailable' } }, 503);
      if (url === '/api/threads/thread-1/continuation-draft') return jsonResponse({ data: draft });
      if (url === '/api/threads' && init?.method === 'POST')
        return jsonResponse({ data: freshThread }, 201);
      if (url === '/api/threads/thread-fresh')
        return jsonResponse({ data: freshThread, events: [] });
      if (url === '/api/threads/thread-fresh/subagents') return jsonResponse({ data: [] });
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    expect(await screen.findByText('Чат временно недоступен')).not.toBeNull();
    await user.click(screen.getByRole('button', { name: 'Продолжить в новом чате' }));
    const dialog = await screen.findByRole('dialog', { name: 'Продолжить в новом чате' });
    expect(within(dialog).getByText('Исходный чат продолжает работу.')).not.toBeNull();
    expect(
      within(dialog).getByLabelText<HTMLTextAreaElement>('Контекст для нового чата').value,
    ).toBe(draft.text);
    await user.dblClick(within(dialog).getByRole('button', { name: 'Создать новый чат' }));

    expect(await screen.findByRole('heading', { name: 'Новый чат' })).not.toBeNull();
    expect(screen.getByLabelText<HTMLTextAreaElement>('Сообщение Codex').value).toBe(draft.text);
    expect(
      fetchMock.mock.calls.filter(
        ([input, init]) => /\/turns$/.test(requestUrl(input)) && init?.method === 'POST',
      ),
    ).toHaveLength(0);
    expect(
      fetchMock.mock.calls.filter(
        ([input, init]) => requestUrl(input) === '/api/threads' && init?.method === 'POST',
      ),
    ).toHaveLength(1);
  });

  it('prevents creating a continuation when the available history is insufficient', async () => {
    installAuthenticatedApi((url) => {
      if (url === '/api/threads/thread-1/continuation-draft')
        return jsonResponse({
          data: {
            sourceThreadId: thread.id,
            projectId: project.id,
            generatedAt: '2026-10-11T10:00:00.000Z',
            completeness: 'insufficient',
            text: '',
            omittedCompletedTurns: 0,
            sourceWork: { rootActive: false, activeSubagents: 0, queued: 0, needsReview: 0 },
            warnings: [],
          },
        });
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    const continueButton = await screen.findByRole<HTMLButtonElement>('button', {
      name: 'Продолжить в новом чате',
    });
    await waitFor(() => expect(continueButton.disabled).toBe(false));
    await user.click(continueButton);
    const dialog = await screen.findByRole('dialog', { name: 'Продолжить в новом чате' });
    expect(within(dialog).getByText(/недостаточно доступной истории/)).not.toBeNull();
    expect(
      within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Создать новый чат' }).disabled,
    ).toBe(true);
    await user.keyboard('{Escape}');
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Продолжить в новом чате' })).toBeNull(),
    );
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Продолжить в новом чате' }),
    );
  });

  it('opens a fresh blank chat without resending or stopping the ambiguous task', async () => {
    const queuedTurn = {
      id: 15,
      threadId: thread.id,
      status: 'needsReview' as const,
      position: null,
      errorCode: 'IDEMPOTENCY_OUTCOME_UNKNOWN',
      textPreview: 'Оставить в старом чате',
      attachmentCount: 0,
      createdAt: '2026-10-04T10:12:00.000Z',
    };
    const blankThread = {
      ...thread,
      id: 'thread-blank',
      name: null,
      preview: '',
      createdAt: '2026-10-04T10:13:00.000Z',
      updatedAt: '2026-10-04T10:13:00.000Z',
    };
    const fetchMock = installAuthenticatedApi((url, init) => {
      if (url === '/api/threads/thread-1')
        return jsonResponse({ data: thread, events: [], queuedTurns: [queuedTurn] });
      if (url === '/api/threads' && init?.method === 'POST')
        return jsonResponse({ data: blankThread });
      if (url === '/api/threads/thread-blank')
        return jsonResponse({ data: blankThread, events: [], queuedTurns: [] });
      if (url === '/api/threads/thread-blank/subagents') return jsonResponse({ data: [] });
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    const queue = await screen.findByRole('region', { name: 'Задачи в очереди' });
    await user.click(within(queue).getByRole('button', { name: 'Новый чат' }));

    expect(await screen.findByRole('heading', { name: 'Новый чат' })).not.toBeNull();
    expect(
      await screen.findByText(
        'Открыт новый чат. Спорная задача осталась в предыдущем чате: она не отправлена повторно и не остановлена.',
      ),
    ).not.toBeNull();
    expect(
      fetchMock.mock.calls.filter(
        ([input, init]) =>
          /\/turns$|\/interrupt$|\/reconcile$/.test(requestUrl(input)) && init?.method === 'POST',
      ),
    ).toHaveLength(0);
  });

  it('shows a clear unavailable state when server push is not configured', async () => {
    installAuthenticatedApi((url) => {
      if (!url.startsWith('/api/system/capabilities')) return undefined;
      return jsonResponse({ ...capabilities, notifications: undefined });
    });

    render(<App />);

    const button = await screen.findByRole('button', {
      name: 'Уведомления не настроены на сервере',
    });
    expect(button.hasAttribute('disabled')).toBe(true);
  });

  it('explains that push requires a secure browser context', async () => {
    Object.defineProperty(window, 'isSecureContext', {
      configurable: true,
      value: false,
    });
    installAuthenticatedApi();

    render(<App />);

    const button = await screen.findByRole('button', {
      name: 'Уведомления доступны только по HTTPS или на localhost',
    });
    expect(button.hasAttribute('disabled')).toBe(true);
  });

  it('enables and disables only the selected chat push mapping', async () => {
    const { serviceWorker, subscription, unsubscribe, TestNotification } = installPushApi();
    const fetchMock = installAuthenticatedApi((url, init) => {
      if (url.endsWith('/push-subscriptions') && init?.method === 'PUT') {
        return jsonResponse({ data: { subscribed: true } });
      }
      if (url.endsWith('/push-subscriptions') && init?.method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    const enable = await screen.findByRole('button', {
      name: 'Включить уведомления для этого чата',
    });
    await user.click(enable);

    expect(TestNotification.requestPermission).toHaveBeenCalledOnce();
    expect(serviceWorker.register).toHaveBeenCalledWith('/push-service-worker.js', { scope: '/' });
    await expect(serviceWorker.ready).resolves.toBeDefined();
    await screen.findByRole('button', { name: 'Отключить уведомления для этого чата' });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/threads/thread-1/push-subscriptions',
      expect.objectContaining({ method: 'PUT' }),
    );

    await user.click(screen.getByRole('button', { name: 'Отключить уведомления для этого чата' }));
    await screen.findByRole('button', { name: 'Включить уведомления для этого чата' });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/threads/thread-1/push-subscriptions',
      expect.objectContaining({
        method: 'DELETE',
        body: JSON.stringify({ endpoint: subscription.endpoint }),
      }),
    );
    expect(unsubscribe).not.toHaveBeenCalled();
  });

  it('rechecks the current browser endpoint when switching chats', async () => {
    const { serviceWorker, registration } = installPushApi();
    const secondThread = { ...thread, id: 'thread-2', name: 'Second task' };
    await serviceWorker.register('/push-service-worker.js', { scope: '/' });
    expect(registration).toBeDefined();
    const fetchMock = installAuthenticatedApi((url, init) => {
      if (url.includes('/api/threads?')) return jsonResponse([thread, secondThread]);
      if (url === '/api/threads/thread-2') {
        return jsonResponse({ data: secondThread, events: [] });
      }
      if (url.endsWith('/push-subscriptions/status') && init?.method === 'POST') {
        return jsonResponse({ data: { subscribed: url.includes('thread-2') } });
      }
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    await screen.findByRole('button', { name: 'Включить уведомления для этого чата' });
    await user.click(screen.getByRole('button', { name: 'Открыть чат проекта Second task' }));
    await screen.findByRole('button', { name: 'Отключить уведомления для этого чата' });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/threads/thread-2/push-subscriptions/status',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ endpoint: 'https://push.example/device-1' }),
      }),
    );
  });

  it('remains compatible with a backend that predates transcription capabilities', async () => {
    installAuthenticatedApi((url) => {
      if (!url.startsWith('/api/system/capabilities')) return undefined;
      const legacyCapabilities = { ...capabilities, transcription: undefined };
      return jsonResponse(legacyCapabilities);
    });

    render(<App />);
    await screen.findByLabelText('Сообщение Codex');
    expect(screen.getByRole('button', { name: 'Голосовой ввод' }).getAttribute('title')).toBe(
      'Локальная модель голоса не установлена на сервере',
    );
  });

  it('authenticates the operator and opens the workspace', async () => {
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = requestUrl(input);
      if (url === '/api/auth/session')
        return Promise.resolve(jsonResponse({ message: 'unauthorized' }, 401));
      if (url === '/api/auth/login') return Promise.resolve(jsonResponse(session));
      if (url === '/api/navigation')
        return Promise.resolve(jsonResponse({ data: { projects: [project], threads: [thread] } }));
      if (url === '/api/projects?archived=false') return Promise.resolve(jsonResponse([project]));
      if (url === '/api/models') return Promise.resolve(jsonResponse(models));
      if (url === '/api/system/capabilities') return Promise.resolve(jsonResponse(capabilities));
      if (url === '/api/system/resource-limits')
        return Promise.resolve(jsonResponse({ data: resourceLimits }));
      if (url === '/api/preferences/runtime')
        return Promise.resolve(
          jsonResponse({
            data: {
              model: 'gpt-test',
              reasoningEffort: 'medium',
              permissionPreset: 'workspace-write',
              approvalPolicy: 'on-request',
              updatedAt: '2026-09-27T10:00:00.000Z',
            },
          }),
        );
      if (url.includes('/api/threads?')) return Promise.resolve(jsonResponse([thread]));
      if (url === '/api/threads/thread-1/subagents')
        return Promise.resolve(jsonResponse({ data: subagents }));
      if (url === '/api/threads/thread-1') {
        return Promise.resolve(jsonResponse({ data: thread, events: [] }));
      }
      return Promise.resolve(new Response(null, { status: 204 }));
    });
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();

    render(<App />);
    await user.type(await screen.findByLabelText('Логин'), 'nick');
    await user.type(screen.getByLabelText('Пароль'), 'very-secure-password');
    await user.click(screen.getByRole('button', { name: 'Войти' }));

    expect((await screen.findAllByText('AI Chat Bot')).length).toBeGreaterThan(0);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/auth/login',
      expect.objectContaining({ method: 'POST', credentials: 'same-origin' }),
    );
  });

  it('renders streamed repository content as inert text', async () => {
    installAuthenticatedApi();
    const { unmount } = render(<App />);

    await screen.findAllByText('Frontend task');
    await waitFor(() => expect(FakeEventSource.instances.length).toBeGreaterThan(0));
    const source = FakeEventSource.instances.at(-1);
    act(() => {
      source?.emit({
        id: 1,
        threadId: 'thread-1',
        turnId: 'turn-1',
        kind: 'agent-message',
        phase: 'completed',
        payload: { text: '<img src=x onerror=alert(1)>' },
        createdAt: '2026-09-27T10:01:00.000Z',
      });
    });

    expect(await screen.findByText('<img src=x onerror=alert(1)>')).not.toBeNull();
    expect(document.querySelector('.message-text img')).toBeNull();

    act(() => {
      source?.emit({
        id: 2,
        threadId: 'thread-1',
        turnId: 'turn-2',
        kind: 'user-message',
        phase: 'completed',
        payload: { text: '**plain user text**' },
        createdAt: '2026-09-27T10:02:00.000Z',
      });
    });
    const userText = await screen.findByText('**plain user text**');
    expect(userText.querySelector('strong')).toBeNull();
    expect(source?.addEventListener).toHaveBeenCalledWith('agent-message', expect.any(Function));
    expect(source?.addEventListener).toHaveBeenCalledWith('message', expect.any(Function));

    unmount();
    expect(source?.removeEventListener).toHaveBeenCalledWith('agent-message', expect.any(Function));
    expect(source?.close).toHaveBeenCalledOnce();
  });

  it('summarizes completed turns, preserves active progress, and navigates between tasks', async () => {
    const events = [
      {
        id: 1,
        threadId: 'thread-1',
        turnId: 'turn-1',
        kind: 'user-message',
        phase: 'completed',
        payload: { text: 'Первая задача' },
        createdAt: '2026-09-27T10:00:00.000Z',
      },
      {
        id: 2,
        threadId: 'thread-1',
        turnId: 'turn-1',
        kind: 'agent-message',
        phase: 'completed',
        payload: { text: 'Промежуточный статус', messagePhase: 'commentary' },
        createdAt: '2026-09-27T10:01:00.000Z',
      },
      {
        id: 3,
        threadId: 'thread-1',
        turnId: 'turn-1',
        kind: 'command',
        phase: 'completed',
        payload: { command: 'pnpm test' },
        createdAt: '2026-09-27T10:01:30.000Z',
      },
      {
        id: 4,
        threadId: 'thread-1',
        turnId: 'turn-1',
        kind: 'agent-message',
        phase: 'completed',
        payload: { text: 'Подтверждённый итог', messagePhase: 'final_answer' },
        createdAt: '2026-09-27T10:02:00.000Z',
      },
      {
        id: 5,
        threadId: 'thread-1',
        turnId: 'turn-1',
        kind: 'turn',
        phase: 'completed',
        payload: { status: 'completed' },
        createdAt: '2026-09-27T10:02:01.000Z',
      },
      {
        id: 6,
        threadId: 'thread-1',
        turnId: 'active-turn',
        kind: 'user-message',
        phase: 'completed',
        payload: { text: 'Активная задача' },
        createdAt: '2026-09-27T10:02:30.000Z',
      },
      {
        id: 7,
        threadId: 'thread-1',
        turnId: 'active-turn',
        kind: 'agent-message',
        phase: 'completed',
        payload: { text: 'Активный промежуточный статус', messagePhase: 'commentary' },
        createdAt: '2026-09-27T10:02:31.000Z',
      },
      {
        id: 8,
        threadId: 'thread-1',
        turnId: 'active-turn',
        kind: 'command',
        phase: 'completed',
        payload: { command: 'pnpm typecheck' },
        createdAt: '2026-09-27T10:02:32.000Z',
      },
      {
        id: 9,
        threadId: 'thread-1',
        turnId: 'legacy-turn',
        kind: 'user-message',
        phase: 'completed',
        payload: { text: 'Старая задача' },
        createdAt: '2026-09-27T10:02:59.000Z',
      },
      {
        id: 10,
        threadId: 'thread-1',
        turnId: 'legacy-turn',
        kind: 'agent-message',
        phase: 'completed',
        payload: { text: 'Старый итог без фазы' },
        createdAt: '2026-09-27T10:03:00.000Z',
      },
      {
        id: 11,
        threadId: 'thread-1',
        turnId: 'legacy-turn',
        kind: 'turn',
        phase: 'completed',
        payload: { status: 'completed' },
        createdAt: '2026-09-27T10:03:01.000Z',
      },
      {
        id: 12,
        threadId: 'thread-1',
        turnId: 'failed-turn',
        kind: 'user-message',
        phase: 'completed',
        payload: { text: 'Упавшая задача' },
        createdAt: '2026-09-27T10:04:00.000Z',
      },
      {
        id: 13,
        threadId: 'thread-1',
        turnId: 'failed-turn',
        kind: 'agent-message',
        phase: 'completed',
        payload: { text: 'Диагностика упавшей задачи', messagePhase: 'commentary' },
        createdAt: '2026-09-27T10:04:01.000Z',
      },
      {
        id: 14,
        threadId: 'thread-1',
        turnId: 'failed-turn',
        kind: 'turn',
        phase: 'completed',
        payload: { status: 'failed' },
        createdAt: '2026-09-27T10:04:02.000Z',
      },
    ];
    installAuthenticatedApi((url) => {
      if (url === '/api/threads/thread-1') return jsonResponse({ data: thread, events });
      return undefined;
    });

    render(<App />);

    const finalAnswers = await screen.findAllByRole('article', { name: 'Итоговый ответ Codex' });
    const final = finalAnswers.find((article) =>
      article.textContent?.includes('Подтверждённый итог'),
    );
    if (!final) throw new Error('explicit final answer was not rendered');
    expect(final.textContent).toContain('Подтверждённый итог');
    expect(final.textContent).toContain('Итоговый ответ');
    expect(screen.queryByText('Промежуточный статус')).toBeNull();
    expect(screen.queryByText('pnpm test')).toBeNull();
    expect(screen.getByText('Активный промежуточный статус')).not.toBeNull();
    expect(screen.getByText('pnpm typecheck')).not.toBeNull();
    expect(screen.getByText('Диагностика упавшей задачи')).not.toBeNull();
    expect(screen.getByText('Старый итог без фазы').closest('article')?.classList).toContain(
      'final-answer',
    );
    expect(finalAnswers).toHaveLength(2);

    const navigation = screen.getByRole('navigation', { name: 'Переходы по задачам' });
    expect(within(navigation).getAllByRole('button')).toHaveLength(4);
    const scrollIntoView = vi.fn();
    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      configurable: true,
      value: scrollIntoView,
    });
    const user = userEvent.setup();
    await user.click(
      within(navigation).getByRole('button', { name: 'Перейти к задаче 1: Первая задача' }),
    );
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth', block: 'start' });
    expect(document.activeElement).toBe(document.getElementById('turn-message-1'));
  });

  it('keeps an early final answer visibly active until a successful turn completion', async () => {
    const events = [
      {
        id: 1,
        threadId: 'thread-1',
        turnId: 'turn-active',
        kind: 'user-message',
        phase: 'completed',
        payload: { text: 'Активная задача' },
        createdAt: '2026-09-27T10:00:00.000Z',
      },
      {
        id: 2,
        threadId: 'thread-1',
        turnId: 'turn-active',
        kind: 'agent-message',
        phase: 'completed',
        payload: { text: 'Ещё выполняется проверка', messagePhase: 'commentary' },
        createdAt: '2026-09-27T10:01:00.000Z',
      },
      {
        id: 3,
        threadId: 'thread-1',
        turnId: 'turn-active',
        kind: 'agent-message',
        phase: 'completed',
        payload: { text: 'Предварительный ответ', messagePhase: 'final_answer' },
        createdAt: '2026-09-27T10:02:00.000Z',
      },
      {
        id: 4,
        threadId: 'thread-1',
        turnId: 'turn-failed',
        kind: 'agent-message',
        phase: 'completed',
        payload: { text: 'Ответ перед ошибкой', messagePhase: 'final_answer' },
        createdAt: '2026-09-27T10:03:00.000Z',
      },
      {
        id: 5,
        threadId: 'thread-1',
        turnId: 'turn-failed',
        kind: 'turn',
        phase: 'completed',
        payload: { status: 'failed' },
        createdAt: '2026-09-27T10:03:01.000Z',
      },
      {
        id: 6,
        threadId: 'thread-1',
        turnId: 'turn-interrupted',
        kind: 'agent-message',
        phase: 'completed',
        payload: { text: 'Ответ перед остановкой', messagePhase: 'final_answer' },
        createdAt: '2026-09-27T10:04:00.000Z',
      },
      {
        id: 7,
        threadId: 'thread-1',
        turnId: 'turn-interrupted',
        kind: 'turn',
        phase: 'completed',
        payload: { status: 'interrupted' },
        createdAt: '2026-09-27T10:04:01.000Z',
      },
    ];
    installAuthenticatedApi((url) => {
      if (url === '/api/threads/thread-1') return jsonResponse({ data: thread, events });
      return undefined;
    });

    render(<App />);

    const activeAnswer = await screen.findByRole('article', {
      name: 'Ответ получен · работа продолжается Codex',
    });
    expect(activeAnswer.textContent).toContain('Предварительный ответ');
    expect(screen.getByText('Ещё выполняется проверка')).not.toBeNull();
    expect(screen.queryByRole('article', { name: 'Итоговый ответ Codex' })).toBeNull();
    expect(
      screen.getByRole('article', {
        name: 'Ответ получен · задача завершилась с ошибкой Codex',
      }),
    ).not.toBeNull();
    expect(
      screen.getByRole('article', { name: 'Ответ получен · работа остановлена Codex' }),
    ).not.toBeNull();

    await waitFor(() => expect(FakeEventSource.instances.length).toBeGreaterThan(0));
    act(() =>
      FakeEventSource.instances.at(-1)?.emit({
        id: 8,
        threadId: 'thread-1',
        turnId: 'turn-active',
        kind: 'turn',
        phase: 'completed',
        payload: { status: 'completed' },
        createdAt: '2026-09-27T10:05:00.000Z',
      }),
    );

    const completedAnswer = await screen.findByRole('article', { name: 'Итоговый ответ Codex' });
    expect(completedAnswer.textContent).toContain('Предварительный ответ');
    expect(screen.queryByText('Ещё выполняется проверка')).toBeNull();
    expect(
      screen.queryByRole('article', { name: 'Ответ получен · работа продолжается Codex' }),
    ).toBeNull();
  });

  it('keeps the prompt and final answer for every completed turn', async () => {
    const events = [
      ...['one', 'two'].flatMap((suffix, index) => [
        {
          id: index * 5 + 1,
          threadId: 'thread-1',
          turnId: `turn-${suffix}`,
          kind: 'user-message',
          phase: 'completed',
          payload: { text: `Запрос ${index + 1}` },
          createdAt: `2026-09-27T12:0${index}:00.000Z`,
        },
        {
          id: index * 5 + 2,
          threadId: 'thread-1',
          turnId: `turn-${suffix}`,
          kind: 'agent-message',
          phase: 'completed',
          payload: { text: `Промежуточный ответ ${index + 1}`, messagePhase: 'commentary' },
          createdAt: `2026-09-27T12:0${index}:01.000Z`,
        },
        {
          id: index * 5 + 3,
          threadId: 'thread-1',
          turnId: `turn-${suffix}`,
          kind: 'command',
          phase: 'completed',
          payload: { command: `step-${index + 1}` },
          createdAt: `2026-09-27T12:0${index}:02.000Z`,
        },
        {
          id: index * 5 + 4,
          threadId: 'thread-1',
          turnId: `turn-${suffix}`,
          kind: 'agent-message',
          phase: 'completed',
          payload: { text: `Итог ${index + 1}`, messagePhase: 'final_answer' },
          createdAt: `2026-09-27T12:0${index}:03.000Z`,
        },
        {
          id: index * 5 + 5,
          threadId: 'thread-1',
          turnId: `turn-${suffix}`,
          kind: 'turn',
          phase: 'completed',
          payload: { status: 'completed' },
          createdAt: `2026-09-27T12:0${index}:04.000Z`,
        },
      ]),
    ];
    installAuthenticatedApi((url) => {
      if (url === '/api/threads/thread-1') return jsonResponse({ data: thread, events });
      return undefined;
    });

    render(<App />);

    expect(await screen.findByText('Запрос 1')).not.toBeNull();
    expect(screen.getByText('Запрос 2')).not.toBeNull();
    expect(screen.getByText('Итог 1')).not.toBeNull();
    expect(screen.getByText('Итог 2')).not.toBeNull();
    expect(screen.getAllByRole('article', { name: 'Итоговый ответ Codex' })).toHaveLength(2);
    expect(screen.queryByText('Промежуточный ответ 1')).toBeNull();
    expect(screen.queryByText('Промежуточный ответ 2')).toBeNull();
    expect(screen.queryByText('step-1')).toBeNull();
    expect(screen.queryByText('step-2')).toBeNull();
  });

  it('adds generated-file downloads to a completed turn with a plain-text final answer', async () => {
    const events = [
      {
        id: 1,
        threadId: 'thread-1',
        turnId: 'turn-files',
        kind: 'file-change',
        phase: 'completed',
        payload: { changes: [{ path: 'reports/final report.pdf', kind: 'add' }] },
        createdAt: '2026-09-27T13:00:00.000Z',
      },
      {
        id: 2,
        threadId: 'thread-1',
        turnId: 'turn-files',
        kind: 'agent-message',
        phase: 'completed',
        payload: { text: 'Готово.', messagePhase: 'final_answer' },
        createdAt: '2026-09-27T13:00:01.000Z',
      },
      {
        id: 3,
        threadId: 'thread-1',
        turnId: 'turn-files',
        kind: 'turn',
        phase: 'completed',
        payload: { status: 'completed' },
        createdAt: '2026-09-27T13:00:02.000Z',
      },
    ];
    installAuthenticatedApi((url) => {
      if (url === '/api/threads/thread-1') return jsonResponse({ data: thread, events });
      return undefined;
    });

    render(<App />);

    const final = await screen.findByRole('article', { name: 'Итоговый ответ Codex' });
    expect(within(final).getByText('Готово.')).not.toBeNull();
    const link = await within(final).findByRole('link', { name: /reports\/final report\.pdf/ });
    expect(link.getAttribute('href')).toBe(
      '/api/threads/thread-1/project-files/download?path=reports%2Ffinal%20report.pdf',
    );
    expect(link.getAttribute('download')).toBe('final report.pdf');
  });

  it('reuses availability checks for generated-file fallbacks and hides a missing file link', async () => {
    const events = [
      {
        id: 1,
        threadId: 'thread-1',
        turnId: 'turn-missing-file',
        kind: 'file-change',
        phase: 'completed',
        payload: { changes: [{ path: 'reports/missing.md#summary', kind: 'add' }] },
        createdAt: '2026-09-27T13:03:00.000Z',
      },
      {
        id: 2,
        threadId: 'thread-1',
        turnId: 'turn-missing-file',
        kind: 'agent-message',
        phase: 'completed',
        payload: { text: 'Проверка завершена.', messagePhase: 'final_answer' },
        createdAt: '2026-09-27T13:03:01.000Z',
      },
      {
        id: 3,
        threadId: 'thread-1',
        turnId: 'turn-missing-file',
        kind: 'turn',
        phase: 'completed',
        payload: { status: 'completed' },
        createdAt: '2026-09-27T13:03:02.000Z',
      },
    ];
    const fetchMock = installAuthenticatedApi((url, init) => {
      if (url === '/api/threads/thread-1') return jsonResponse({ data: thread, events });
      if (
        url === '/api/threads/thread-1/project-files/download?path=reports%2Fmissing.md' &&
        init?.method === 'HEAD'
      )
        return new Response(null, { status: 404 });
      return undefined;
    });

    render(<App />);

    const files = await screen.findByRole('region', { name: 'Созданные и изменённые файлы' });
    expect(await within(files).findByText('Файл недоступен на сервере')).not.toBeNull();
    expect(within(files).queryByRole('link')).toBeNull();
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/threads/thread-1/project-files/download?path=reports%2Fmissing.md',
      expect.objectContaining({ credentials: 'same-origin', method: 'HEAD' }),
    );
  });

  it('shows fallback downloads only for files missing from the final-answer Markdown', async () => {
    const events = [
      {
        id: 1,
        threadId: 'thread-1',
        turnId: 'turn-linked-files',
        kind: 'file-change',
        phase: 'completed',
        payload: {
          changes: [
            { path: 'reports/final.pdf', kind: 'add' },
            { path: 'reports/extra.csv', kind: 'add' },
          ],
        },
        createdAt: '2026-09-27T13:05:00.000Z',
      },
      {
        id: 2,
        threadId: 'thread-1',
        turnId: 'turn-linked-files',
        kind: 'agent-message',
        phase: 'completed',
        payload: {
          text: 'Готово: [report](reports/final.pdf)',
          messagePhase: 'final_answer',
        },
        createdAt: '2026-09-27T13:05:01.000Z',
      },
      {
        id: 3,
        threadId: 'thread-1',
        turnId: 'turn-linked-files',
        kind: 'turn',
        phase: 'completed',
        payload: { status: 'completed' },
        createdAt: '2026-09-27T13:05:02.000Z',
      },
    ];
    installAuthenticatedApi((url) => {
      if (url === '/api/threads/thread-1') return jsonResponse({ data: thread, events });
      return undefined;
    });

    render(<App />);

    const final = await screen.findByRole('article', { name: 'Итоговый ответ Codex' });
    const explicitLink = await within(final).findByRole('link', { name: 'report' });
    expect(explicitLink.getAttribute('href')).toBe(
      '/api/threads/thread-1/project-files/download?path=reports%2Ffinal.pdf',
    );
    const fallback = within(final).getByRole('region', {
      name: 'Созданные и изменённые файлы',
    });
    expect(await within(fallback).findAllByRole('link')).toHaveLength(1);
    expect(
      await within(fallback).findByRole('link', { name: /reports\/extra\.csv/ }),
    ).not.toBeNull();
    expect(within(fallback).queryByText('reports/final.pdf')).toBeNull();
    expect(within(final).getAllByRole('link')).toHaveLength(2);
  });

  it('does not repeat files linked through full, collapsed, or shortcut references', async () => {
    const events = [
      {
        id: 1,
        threadId: 'thread-1',
        turnId: 'turn-reference-files',
        kind: 'file-change',
        phase: 'completed',
        payload: {
          changes: [
            { path: 'reports/final.pdf', kind: 'add' },
            { path: 'reports/summary.csv', kind: 'add' },
            { path: 'reports/notes.txt', kind: 'add' },
            { path: 'reports/extra.csv', kind: 'add' },
          ],
        },
        createdAt: '2026-09-27T13:07:00.000Z',
      },
      {
        id: 2,
        threadId: 'thread-1',
        turnId: 'turn-reference-files',
        kind: 'agent-message',
        phase: 'completed',
        payload: {
          text: [
            'Готово: [report][artifact], [summary][] и [notes].',
            '',
            '[artifact]: reports/final.pdf',
            '[summary]: reports/summary.csv',
            '[notes]: reports/notes.txt',
          ].join('\n'),
          messagePhase: 'final_answer',
        },
        createdAt: '2026-09-27T13:07:01.000Z',
      },
      {
        id: 3,
        threadId: 'thread-1',
        turnId: 'turn-reference-files',
        kind: 'turn',
        phase: 'completed',
        payload: { status: 'completed' },
        createdAt: '2026-09-27T13:07:02.000Z',
      },
    ];
    installAuthenticatedApi((url) => {
      if (url === '/api/threads/thread-1') return jsonResponse({ data: thread, events });
      return undefined;
    });

    render(<App />);

    const final = await screen.findByRole('article', { name: 'Итоговый ответ Codex' });
    expect(await within(final).findByRole('link', { name: 'report' })).not.toBeNull();
    expect(await within(final).findByRole('link', { name: 'summary' })).not.toBeNull();
    expect(await within(final).findByRole('link', { name: 'notes' })).not.toBeNull();
    const fallback = within(final).getByRole('region', {
      name: 'Созданные и изменённые файлы',
    });
    expect(await within(fallback).findAllByRole('link')).toHaveLength(1);
    expect(
      await within(fallback).findByRole('link', { name: /reports\/extra\.csv/ }),
    ).not.toBeNull();
    expect(fallback.textContent).not.toContain('reports/final.pdf');
    expect(fallback.textContent).not.toContain('reports/summary.csv');
    expect(fallback.textContent).not.toContain('reports/notes.txt');
  });

  it.each([
    ['escaped link syntax', String.raw`Не ссылка: \[report](reports/final.pdf)`],
    ['inline code', 'Пример: `[report](reports/final.pdf)`'],
    ['fenced code', ['```md', '[report](reports/final.pdf)', '```'].join('\n')],
  ])('keeps the fallback download for %s', async (_case, finalText) => {
    const events = [
      {
        id: 1,
        threadId: 'thread-1',
        turnId: 'turn-code-example',
        kind: 'file-change',
        phase: 'completed',
        payload: { changes: [{ path: 'reports/final.pdf', kind: 'add' }] },
        createdAt: '2026-09-27T13:08:00.000Z',
      },
      {
        id: 2,
        threadId: 'thread-1',
        turnId: 'turn-code-example',
        kind: 'agent-message',
        phase: 'completed',
        payload: { text: finalText, messagePhase: 'final_answer' },
        createdAt: '2026-09-27T13:08:01.000Z',
      },
      {
        id: 3,
        threadId: 'thread-1',
        turnId: 'turn-code-example',
        kind: 'turn',
        phase: 'completed',
        payload: { status: 'completed' },
        createdAt: '2026-09-27T13:08:02.000Z',
      },
    ];
    installAuthenticatedApi((url) => {
      if (url === '/api/threads/thread-1') return jsonResponse({ data: thread, events });
      return undefined;
    });

    render(<App />);

    const final = await screen.findByRole('article', { name: 'Итоговый ответ Codex' });
    const fallback = within(final).getByRole('region', {
      name: 'Созданные и изменённые файлы',
    });
    expect(await within(fallback).findAllByRole('link')).toHaveLength(1);
    expect(
      await within(fallback).findByRole('link', { name: /reports\/final\.pdf/ }),
    ).not.toBeNull();
  });

  it.each([
    ['at document start', '    [report](reports/final.pdf)'],
    ['after a blank line', 'Вводный текст\n\n    [report](reports/final.pdf)'],
  ])('keeps the fallback download for indented code %s', async (_case, finalText) => {
    const events = [
      {
        id: 1,
        threadId: 'thread-1',
        turnId: 'turn-indented-code',
        kind: 'file-change',
        phase: 'completed',
        payload: { changes: [{ path: 'reports/final.pdf', kind: 'add' }] },
        createdAt: '2026-09-27T13:09:00.000Z',
      },
      {
        id: 2,
        threadId: 'thread-1',
        turnId: 'turn-indented-code',
        kind: 'agent-message',
        phase: 'completed',
        payload: {
          text: finalText,
          messagePhase: 'final_answer',
        },
        createdAt: '2026-09-27T13:09:01.000Z',
      },
      {
        id: 3,
        threadId: 'thread-1',
        turnId: 'turn-indented-code',
        kind: 'turn',
        phase: 'completed',
        payload: { status: 'completed' },
        createdAt: '2026-09-27T13:09:02.000Z',
      },
    ];
    installAuthenticatedApi((url) => {
      if (url === '/api/threads/thread-1') return jsonResponse({ data: thread, events });
      return undefined;
    });

    render(<App />);

    const final = await screen.findByRole('article', { name: 'Итоговый ответ Codex' });
    const fallback = within(final).getByRole('region', {
      name: 'Созданные и изменённые файлы',
    });
    expect(
      await within(fallback).findByRole('link', { name: /reports\/final\.pdf/ }),
    ).not.toBeNull();
    expect(within(final).queryByRole('link', { name: 'report' })).toBeNull();
  });

  it('deduplicates an indented link that continues an open paragraph', async () => {
    const events = [
      {
        id: 1,
        threadId: 'thread-1',
        turnId: 'turn-paragraph-link',
        kind: 'file-change',
        phase: 'completed',
        payload: { changes: [{ path: 'reports/final.pdf', kind: 'add' }] },
        createdAt: '2026-09-27T13:09:05.000Z',
      },
      {
        id: 2,
        threadId: 'thread-1',
        turnId: 'turn-paragraph-link',
        kind: 'agent-message',
        phase: 'completed',
        payload: {
          text: 'Готово:\n    [report](reports/final.pdf)',
          messagePhase: 'final_answer',
        },
        createdAt: '2026-09-27T13:09:06.000Z',
      },
      {
        id: 3,
        threadId: 'thread-1',
        turnId: 'turn-paragraph-link',
        kind: 'turn',
        phase: 'completed',
        payload: { status: 'completed' },
        createdAt: '2026-09-27T13:09:07.000Z',
      },
    ];
    installAuthenticatedApi((url) => {
      if (url === '/api/threads/thread-1') return jsonResponse({ data: thread, events });
      return undefined;
    });

    render(<App />);

    const final = await screen.findByRole('article', { name: 'Итоговый ответ Codex' });
    expect(await within(final).findByRole('link', { name: 'report' })).not.toBeNull();
    expect(
      within(final).queryByRole('region', { name: 'Созданные и изменённые файлы' }),
    ).toBeNull();
  });

  it('still deduplicates a valid link nested in list content', async () => {
    const events = [
      {
        id: 1,
        threadId: 'thread-1',
        turnId: 'turn-list-link',
        kind: 'file-change',
        phase: 'completed',
        payload: { changes: [{ path: 'reports/final.pdf', kind: 'add' }] },
        createdAt: '2026-09-27T13:09:10.000Z',
      },
      {
        id: 2,
        threadId: 'thread-1',
        turnId: 'turn-list-link',
        kind: 'agent-message',
        phase: 'completed',
        payload: {
          text: ['- Файл:', '    [report](reports/final.pdf)'].join('\n'),
          messagePhase: 'final_answer',
        },
        createdAt: '2026-09-27T13:09:11.000Z',
      },
      {
        id: 3,
        threadId: 'thread-1',
        turnId: 'turn-list-link',
        kind: 'turn',
        phase: 'completed',
        payload: { status: 'completed' },
        createdAt: '2026-09-27T13:09:12.000Z',
      },
    ];
    installAuthenticatedApi((url) => {
      if (url === '/api/threads/thread-1') return jsonResponse({ data: thread, events });
      return undefined;
    });

    render(<App />);

    const final = await screen.findByRole('article', { name: 'Итоговый ответ Codex' });
    expect(await within(final).findByRole('link', { name: 'report' })).not.toBeNull();
    expect(
      within(final).queryByRole('region', { name: 'Созданные и изменённые файлы' }),
    ).toBeNull();
  });

  it('excludes deleted and unsafe file changes from generated downloads', async () => {
    const events = [
      {
        id: 1,
        threadId: 'thread-1',
        turnId: 'turn-safe-files',
        kind: 'tool',
        phase: 'completed',
        payload: {
          item: {
            type: 'fileChange',
            changes: [
              { path: 'output/kept.txt', kind: { type: 'update' } },
              { path: 'output/deleted.txt', kind: { type: 'update' } },
              { path: 'output/deleted.txt', kind: { type: 'delete' } },
              { path: '../secret.txt', kind: { type: 'add' } },
              { path: '/etc/passwd', kind: { type: 'update' } },
              { path: 'C:\\secret.txt', kind: { type: 'update' } },
              { path: 'https://example.test/file.txt', kind: { type: 'add' } },
            ],
          },
        },
        createdAt: '2026-09-27T13:10:00.000Z',
      },
      {
        id: 2,
        threadId: 'thread-1',
        turnId: 'turn-safe-files',
        kind: 'agent-message',
        phase: 'completed',
        payload: { text: 'Файлы обработаны.', messagePhase: 'final_answer' },
        createdAt: '2026-09-27T13:10:01.000Z',
      },
      {
        id: 3,
        threadId: 'thread-1',
        turnId: 'turn-safe-files',
        kind: 'turn',
        phase: 'completed',
        payload: { status: 'completed' },
        createdAt: '2026-09-27T13:10:02.000Z',
      },
    ];
    installAuthenticatedApi((url) => {
      if (url === '/api/threads/thread-1') return jsonResponse({ data: thread, events });
      return undefined;
    });

    render(<App />);

    const files = await screen.findByRole('region', { name: 'Созданные и изменённые файлы' });
    expect(await within(files).findAllByRole('link')).toHaveLength(1);
    expect(await within(files).findByRole('link', { name: /output\/kept\.txt/ })).not.toBeNull();
    expect(files.textContent).not.toContain('deleted.txt');
    expect(files.textContent).not.toContain('secret.txt');
    expect(files.textContent).not.toContain('example.test');
  });

  it('deduplicates generated file paths across direct and item file-change events', async () => {
    const events = [
      {
        id: 1,
        threadId: 'thread-1',
        turnId: 'turn-deduplicated-files',
        kind: 'file-change',
        phase: 'completed',
        payload: { changes: [{ path: './dist/result.csv', kind: 'add' }] },
        createdAt: '2026-09-27T13:20:00.000Z',
      },
      {
        id: 2,
        threadId: 'thread-1',
        turnId: 'turn-deduplicated-files',
        kind: 'tool',
        phase: 'completed',
        payload: {
          item: {
            type: 'fileChange',
            changes: [{ path: 'dist\\result.csv', kind: { type: 'update' } }],
          },
        },
        createdAt: '2026-09-27T13:20:01.000Z',
      },
      {
        id: 3,
        threadId: 'thread-1',
        turnId: 'turn-deduplicated-files',
        kind: 'agent-message',
        phase: 'completed',
        payload: { text: 'Результат готов.', messagePhase: 'final_answer' },
        createdAt: '2026-09-27T13:20:02.000Z',
      },
      {
        id: 4,
        threadId: 'thread-1',
        turnId: 'turn-deduplicated-files',
        kind: 'turn',
        phase: 'completed',
        payload: { status: 'completed' },
        createdAt: '2026-09-27T13:20:03.000Z',
      },
    ];
    installAuthenticatedApi((url) => {
      if (url === '/api/threads/thread-1') return jsonResponse({ data: thread, events });
      return undefined;
    });

    render(<App />);

    const files = await screen.findByRole('region', { name: 'Созданные и изменённые файлы' });
    expect(await within(files).findAllByRole('link')).toHaveLength(1);
    expect(await within(files).findByRole('link', { name: /dist\/result\.csv/ })).not.toBeNull();
  });

  it('restores server-owned turn navigation after reload when old user messages were pruned', async () => {
    const retainedEvents = [
      {
        id: 101,
        threadId: 'thread-1',
        turnId: 'partially-retained-turn',
        kind: 'agent-message',
        phase: 'completed',
        payload: { text: 'Сохранившийся ответ старой задачи', messagePhase: 'commentary' },
        createdAt: '2026-09-27T11:00:00.000Z',
      },
      {
        id: 102,
        threadId: 'thread-1',
        turnId: 'retained-turn',
        kind: 'user-message',
        phase: 'completed',
        payload: { text: 'Сохранившийся запрос' },
        createdAt: '2026-09-27T11:01:00.000Z',
      },
    ];
    const turnNavigation = [
      {
        id: 1,
        threadId: 'thread-1',
        turnId: 'fully-pruned-turn',
        label: 'Полностью старая задача',
      },
      {
        id: 2,
        threadId: 'thread-1',
        turnId: 'partially-retained-turn',
        label: 'Частично сохранённая задача',
      },
      {
        id: 3,
        threadId: 'thread-1',
        turnId: 'retained-turn',
        label: 'Сохранившийся запрос',
      },
    ];
    const restoredEvents = [
      {
        id: 90,
        threadId: 'thread-1',
        turnId: 'fully-pruned-turn',
        kind: 'user-message' as const,
        phase: 'completed' as const,
        payload: { text: 'Полностью старая задача' },
        createdAt: '2026-09-27T10:00:00.000Z',
      },
      {
        id: 91,
        threadId: 'thread-1',
        turnId: 'fully-pruned-turn',
        kind: 'agent-message' as const,
        phase: 'completed' as const,
        payload: { text: 'Восстановленный финальный ответ', messagePhase: 'final_answer' },
        createdAt: '2026-09-27T10:01:00.000Z',
      },
      {
        id: 92,
        threadId: 'thread-1',
        turnId: 'fully-pruned-turn',
        kind: 'turn' as const,
        phase: 'completed' as const,
        payload: { status: 'completed' },
        createdAt: '2026-09-27T10:02:00.000Z',
      },
    ];
    const fetchMock = installAuthenticatedApi((url) => {
      if (url === '/api/threads/thread-1') {
        return jsonResponse({ data: thread, events: retainedEvents, turnNavigation });
      }
      if (url === '/api/threads/thread-1/turns/fully-pruned-turn/history?navigationId=1') {
        return jsonResponse({ events: restoredEvents, anchorEventId: 90 });
      }
      if (url === '/api/threads/thread-1/turns/partially-retained-turn/history?navigationId=2') {
        return jsonResponse({
          anchorEventId: 95,
          events: [
            {
              id: 95,
              threadId: 'thread-1',
              turnId: 'partially-retained-turn',
              kind: 'user-message',
              phase: 'completed',
              payload: { text: 'Частично сохранённая задача' },
              createdAt: '2026-09-27T10:30:00.000Z',
            },
            {
              id: 96,
              threadId: 'thread-1',
              turnId: 'partially-retained-turn',
              kind: 'agent-message',
              phase: 'completed',
              payload: {
                text: 'Восстановленный ответ частично сохранённой задачи',
                messagePhase: 'final_answer',
              },
              createdAt: '2026-09-27T10:31:00.000Z',
            },
            {
              id: 97,
              threadId: 'thread-1',
              turnId: 'partially-retained-turn',
              kind: 'turn',
              phase: 'completed',
              payload: { status: 'completed' },
              createdAt: '2026-09-27T10:32:00.000Z',
            },
          ],
        });
      }
      return undefined;
    });
    const scrollIntoView = vi.fn();
    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      configurable: true,
      value: scrollIntoView,
    });

    const firstLoad = render(<App />);
    const firstNavigation = await screen.findByRole('navigation', {
      name: 'Переходы по задачам',
    });
    expect(within(firstNavigation).getAllByRole('button')).toHaveLength(3);
    firstLoad.unmount();

    const user = userEvent.setup();
    render(<App />);
    const navigation = await screen.findByRole('navigation', { name: 'Переходы по задачам' });
    expect(within(navigation).getAllByRole('button')).toHaveLength(3);

    await user.click(
      within(navigation).getByRole('button', {
        name: 'Перейти к задаче 2: Частично сохранённая задача',
      }),
    );
    expect(
      await screen.findByText('Восстановленный ответ частично сохранённой задачи'),
    ).not.toBeNull();
    expect(scrollIntoView).toHaveBeenLastCalledWith({ behavior: 'smooth', block: 'start' });
    expect(document.activeElement).toBe(document.getElementById('turn-message-95'));

    await user.click(
      within(navigation).getByRole('button', {
        name: 'Перейти к задаче 1: Полностью старая задача',
      }),
    );
    expect(await screen.findByText('Восстановленный финальный ответ')).not.toBeNull();
    await waitFor(() =>
      expect(document.activeElement).toBe(document.getElementById('turn-message-90')),
    );
    expect(screen.getAllByText('Полностью старая задача')).toHaveLength(1);

    await user.click(
      within(navigation).getByRole('button', {
        name: 'Перейти к задаче 1: Полностью старая задача',
      }),
    );
    expect(
      fetchMock.mock.calls.filter(
        ([input]) =>
          requestUrl(input) ===
          '/api/threads/thread-1/turns/fully-pruned-turn/history?navigationId=1',
      ),
    ).toHaveLength(1);

    await user.click(
      within(navigation).getByRole('button', {
        name: 'Перейти к задаче 3: Сохранившийся запрос',
      }),
    );
    expect(document.activeElement).toBe(document.getElementById('turn-message-102'));
  });

  it('offers targeted recovery when the only task is outside the loaded transcript', async () => {
    installAuthenticatedApi((url) => {
      if (url === '/api/threads/thread-1') {
        return jsonResponse({
          data: thread,
          events: [],
          turnNavigation: [
            {
              id: 1,
              threadId: 'thread-1',
              turnId: 'only-pruned-turn',
              label: 'Единственная старая задача',
            },
          ],
        });
      }
      if (url === '/api/threads/thread-1/turns/only-pruned-turn/history?navigationId=1') {
        return jsonResponse({
          anchorEventId: 90,
          events: [
            {
              id: 90,
              threadId: 'thread-1',
              turnId: 'only-pruned-turn',
              kind: 'user-message',
              phase: 'completed',
              payload: { text: 'Единственная старая задача' },
              createdAt: '2026-09-27T10:00:00.000Z',
            },
            {
              id: 91,
              threadId: 'thread-1',
              turnId: 'only-pruned-turn',
              kind: 'agent-message',
              phase: 'completed',
              payload: { text: 'Единственный старый ответ', messagePhase: 'final_answer' },
              createdAt: '2026-09-27T10:01:00.000Z',
            },
            {
              id: 92,
              threadId: 'thread-1',
              turnId: 'only-pruned-turn',
              kind: 'turn',
              phase: 'completed',
              payload: { status: 'completed' },
              createdAt: '2026-09-27T10:02:00.000Z',
            },
          ],
        });
      }
      return undefined;
    });

    const user = userEvent.setup();
    render(<App />);
    const navigation = await screen.findByRole('navigation', { name: 'Переходы по задачам' });
    await user.click(
      within(navigation).getByRole('button', {
        name: 'Перейти к задаче 1: Единственная старая задача',
      }),
    );

    expect(await screen.findByText('Единственный старый ответ')).not.toBeNull();
    expect(document.activeElement).toBe(document.getElementById('turn-message-90'));
  });

  it('targets the matching repeated prompt occurrence within one restored turn', async () => {
    installAuthenticatedApi((url) => {
      if (url === '/api/threads/thread-1') {
        return jsonResponse({
          data: thread,
          events: [],
          turnNavigation: [
            { id: 1, threadId: 'thread-1', turnId: 'shared-turn', label: 'продолжай' },
            { id: 2, threadId: 'thread-1', turnId: 'shared-turn', label: 'продолжай' },
          ],
        });
      }
      if (url.startsWith('/api/threads/thread-1/turns/shared-turn/history?navigationId=')) {
        return jsonResponse({
          anchorEventId: url.endsWith('navigationId=2') ? 91 : 90,
          events: [
            {
              id: 90,
              threadId: 'thread-1',
              turnId: 'shared-turn',
              kind: 'user-message',
              phase: 'completed',
              payload: { text: 'продолжай' },
              createdAt: '2026-09-27T10:00:00.000Z',
            },
            {
              id: 91,
              threadId: 'thread-1',
              turnId: 'shared-turn',
              kind: 'user-message',
              phase: 'completed',
              payload: { text: 'продолжай' },
              createdAt: '2026-09-27T10:01:00.000Z',
            },
            {
              id: 92,
              threadId: 'thread-1',
              turnId: 'shared-turn',
              kind: 'agent-message',
              phase: 'completed',
              payload: { text: 'Готово после второго запроса', messagePhase: 'final_answer' },
              createdAt: '2026-09-27T10:02:00.000Z',
            },
            {
              id: 93,
              threadId: 'thread-1',
              turnId: 'shared-turn',
              kind: 'turn',
              phase: 'completed',
              payload: { status: 'completed' },
              createdAt: '2026-09-27T10:03:00.000Z',
            },
          ],
        });
      }
      return undefined;
    });

    const user = userEvent.setup();
    render(<App />);
    const navigation = await screen.findByRole('navigation', { name: 'Переходы по задачам' });
    const repeatedButtons = within(navigation).getAllByRole('button', {
      name: /Перейти к задаче \d: продолжай/,
    });
    await user.click(repeatedButtons[1]!);

    expect(await screen.findByText('Готово после второго запроса')).not.toBeNull();
    expect(document.activeElement).toBe(document.getElementById('turn-message-91'));
  });

  it('matches multiple truncated server navigation labels to their exact retained prompts', async () => {
    const firstPrompt = 'А'.repeat(2_100);
    const secondPrompt = 'Б'.repeat(2_100);
    const navigationLabel = (value: string) => `${value.slice(0, 1_987)}…[truncated]`;
    const retainedEvents = [
      {
        id: 201,
        threadId: 'thread-1',
        turnId: 'shared-turn',
        kind: 'user-message',
        phase: 'completed',
        payload: { text: firstPrompt },
        createdAt: '2026-09-27T12:00:00.000Z',
      },
      {
        id: 202,
        threadId: 'thread-1',
        turnId: 'shared-turn',
        kind: 'user-message',
        phase: 'completed',
        payload: { text: secondPrompt },
        createdAt: '2026-09-27T12:01:00.000Z',
      },
    ];
    const turnNavigation = [
      {
        id: 10,
        threadId: 'thread-1',
        turnId: 'shared-turn',
        label: navigationLabel(firstPrompt),
      },
      {
        id: 11,
        threadId: 'thread-1',
        turnId: 'shared-turn',
        label: navigationLabel(secondPrompt),
      },
    ];
    installAuthenticatedApi((url) => {
      if (url === '/api/threads/thread-1') {
        return jsonResponse({ data: thread, events: retainedEvents, turnNavigation });
      }
      return undefined;
    });
    const scrollIntoView = vi.fn();
    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      configurable: true,
      value: scrollIntoView,
    });
    const user = userEvent.setup();

    render(<App />);
    const navigation = await screen.findByRole('navigation', { name: 'Переходы по задачам' });
    const buttons = within(navigation).getAllByRole('button');
    expect(buttons).toHaveLength(2);

    await user.click(buttons[0]!);
    expect(document.activeElement).toBe(document.getElementById('turn-message-201'));
    await user.click(buttons[1]!);
    expect(document.activeElement).toBe(document.getElementById('turn-message-202'));
    expect(scrollIntoView).toHaveBeenCalledTimes(2);
  });

  it('offers a scroll-to-latest control when new events arrive below the viewport', async () => {
    const initialEvent = {
      id: 1,
      threadId: 'thread-1',
      turnId: 'turn-1',
      kind: 'agent-message',
      phase: 'completed',
      payload: { text: 'Начальное сообщение' },
      createdAt: '2026-09-27T10:01:00.000Z',
    };
    installAuthenticatedApi((url) => {
      if (url === '/api/threads/thread-1')
        return jsonResponse({ data: thread, events: [initialEvent] });
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    await screen.findByText('Начальное сообщение');
    await waitFor(() => expect(FakeEventSource.instances.length).toBeGreaterThan(0));
    const scroll = document.querySelector<HTMLDivElement>('.conversation-scroll');
    if (!scroll) throw new Error('conversation scroll was not rendered');
    Object.defineProperties(scroll, {
      scrollHeight: { configurable: true, value: 1_000 },
      clientHeight: { configurable: true, value: 300 },
      scrollTop: { configurable: true, writable: true, value: 100 },
    });
    scroll.scrollTop = 1_000;
    fireEvent.scroll(scroll);
    fireEvent.touchMove(scroll);
    scroll.scrollTop = 100;
    fireEvent.scroll(scroll);

    act(() => {
      FakeEventSource.instances.at(-1)?.emit({
        ...initialEvent,
        id: 2,
        payload: { text: 'Новое сообщение ниже' },
        createdAt: '2026-09-27T10:02:00.000Z',
      });
    });

    const jump = await screen.findByRole('button', { name: 'Перейти к новым сообщениям' });
    expect(scroll.scrollTop).toBe(100);
    await user.click(jump);
    expect(scroll.scrollTop).toBe(1_000);
    expect(screen.queryByRole('button', { name: 'Перейти к новым сообщениям' })).toBeNull();

    fireEvent.keyDown(scroll, { key: 'PageUp' });
    scroll.scrollTop = 100;
    fireEvent.scroll(scroll);
    const keyboardJump = await screen.findByRole('button', {
      name: 'Перейти к новым сообщениям',
    });
    await user.click(keyboardJump);

    Object.defineProperty(scroll, 'scrollHeight', { configurable: true, value: 1_200 });
    act(() => {
      FakeEventSource.instances.at(-1)?.emit({
        ...initialEvent,
        id: 3,
        payload: { text: 'Ещё одно новое сообщение' },
        createdAt: '2026-09-27T10:03:00.000Z',
      });
    });
    await screen.findByText('Ещё одно новое сообщение');
    await waitFor(() => expect(scroll.scrollTop).toBe(1_200));
    expect(screen.queryByRole('button', { name: 'Перейти к новым сообщениям' })).toBeNull();
  });

  it('keeps the latest message anchored when the mobile transcript viewport resizes', async () => {
    const callbacks: ResizeObserverCallback[] = [];
    const observed = new Set<Element>();
    class TestResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        callbacks.push(callback);
      }
      observe(target: Element) {
        observed.add(target);
      }
      disconnect() {}
      unobserve() {}
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver);
    const initialEvent = {
      id: 1,
      threadId: 'thread-1',
      turnId: 'turn-1',
      kind: 'agent-message',
      phase: 'completed',
      payload: { text: 'Мобильное последнее сообщение' },
      createdAt: '2026-09-27T10:01:00.000Z',
    };
    installAuthenticatedApi((url) => {
      if (url === '/api/threads/thread-1')
        return jsonResponse({ data: thread, events: [initialEvent] });
      return undefined;
    });
    render(<App />);

    await screen.findByText('Мобильное последнее сообщение');
    const scroll = document.querySelector<HTMLDivElement>('.conversation-scroll');
    const content = document.querySelector<HTMLDivElement>('.conversation-content');
    if (!scroll || !content) throw new Error('conversation layout was not rendered');
    Object.defineProperties(scroll, {
      scrollHeight: { configurable: true, value: 1_200 },
      clientHeight: { configurable: true, value: 400 },
      scrollTop: { configurable: true, writable: true, value: 0 },
    });
    expect(observed.has(scroll)).toBe(true);
    expect(observed.has(content)).toBe(true);

    act(() => callbacks.forEach((callback) => callback([], {} as ResizeObserver)));
    await waitFor(() => expect(scroll.scrollTop).toBe(1_200));
    expect(screen.queryByRole('button', { name: 'Перейти к новым сообщениям' })).toBeNull();
  });

  it('opens an existing chat at the latest message without a scroll animation', async () => {
    const initialEvent = {
      id: 1,
      threadId: 'thread-1',
      turnId: 'turn-1',
      kind: 'agent-message',
      phase: 'completed',
      payload: { text: 'Последнее сообщение' },
      createdAt: '2026-09-27T10:01:00.000Z',
    };
    installAuthenticatedApi((url) => {
      if (url === '/api/threads/thread-1')
        return jsonResponse({ data: thread, events: [initialEvent] });
      return undefined;
    });
    const originalScrollHeight = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'scrollHeight',
    );
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get: () => 1_000,
    });

    try {
      render(<App />);
      await screen.findByText('Последнее сообщение');
      const scroll = document.querySelector<HTMLDivElement>('.conversation-scroll');
      await waitFor(() => expect(scroll?.scrollTop).toBe(1_000));
      expect(scroll?.style.scrollBehavior).toBe('');
      expect(screen.queryByRole('button', { name: 'Перейти к новым сообщениям' })).toBeNull();
    } finally {
      if (originalScrollHeight)
        Object.defineProperty(HTMLElement.prototype, 'scrollHeight', originalScrollHeight);
      else Reflect.deleteProperty(HTMLElement.prototype, 'scrollHeight');
    }
  });

  it('keeps primary controls available and opens compact project/thread menus', async () => {
    installAuthenticatedApi();
    const user = userEvent.setup();
    render(<App />);
    await screen.findAllByText('Frontend task');

    expect(screen.getByRole('complementary', { name: 'Навигация' })).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Новый чат' })).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Новый чат в проекте AI Chat Bot' })).not.toBeNull();
    expect(screen.getByRole('navigation', { name: 'Недавние чаты' })).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Статус' })).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Прикрепить файлы' })).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Отправить сообщение' })).not.toBeNull();

    const navigationToggle = screen.getByRole('button', { name: 'Открыть навигацию' });
    const navigation = screen.getByRole('complementary', { name: 'Навигация' });
    const navigationScroll = navigation.querySelector('.navigation-scroll');
    const accountRow = screen.getByRole('button', { name: /Меню профиля/ }).closest('.account-row');
    expect(navigationScroll?.parentElement).toBe(navigation);
    expect(accountRow?.parentElement).toBe(navigation);
    expect(navigationToggle.getAttribute('aria-expanded')).toBe('false');
    expect(navigation.classList.contains('mobile-open')).toBe(false);
    await user.click(navigationToggle);
    expect(navigationToggle.getAttribute('aria-expanded')).toBe('true');
    expect(navigation.classList.contains('mobile-open')).toBe(true);
    await user.keyboard('{Escape}');
    expect(navigation.classList.contains('mobile-open')).toBe(false);
    expect(document.activeElement).toBe(navigationToggle);

    const runtimeToggle = screen.getByRole('button', { name: /Параметры/ });
    const runtimeSelectors = document.querySelector('#runtime-selectors');
    expect(runtimeToggle.getAttribute('aria-expanded')).toBe('false');
    expect(runtimeSelectors?.classList.contains('mobile-expanded')).toBe(false);
    await user.click(runtimeToggle);
    expect(runtimeToggle.getAttribute('aria-expanded')).toBe('true');
    expect(runtimeSelectors?.classList.contains('mobile-expanded')).toBe(true);

    const projectMenu = screen.getByRole('button', { name: 'Меню проекта AI Chat Bot' });
    await user.click(projectMenu);
    expect(projectMenu.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('menuitem', { name: 'Архивированные чаты' })).not.toBeNull();
    await user.keyboard('{Escape}');
    expect(projectMenu.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('menuitem', { name: 'Архивированные чаты' })).toBeNull();

    const threadMenu = screen.getByRole('button', { name: 'Меню чата проекта Frontend task' });
    await user.click(threadMenu);
    expect(screen.getByRole('menuitem', { name: 'Архивировать чат' })).not.toBeNull();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('menuitem', { name: 'Архивировать чат' })).toBeNull();
  });

  it('loads and saves the last server-owned runtime parameters', async () => {
    const fetchMock = installAuthenticatedApi((url, init) => {
      if (url === '/api/preferences/runtime' && init?.method === 'PUT') {
        if (typeof init.body !== 'string') throw new TypeError('expected serialized preferences');
        const parsed: unknown = JSON.parse(init.body);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new TypeError('expected preference object');
        }
        const body = parsed as Record<string, unknown>;
        return jsonResponse({
          data: { ...body, updatedAt: '2026-09-27T11:00:00.000Z' },
        });
      }
      if (url === '/api/preferences/runtime') {
        return jsonResponse({
          data: {
            model: 'gpt-test',
            reasoningEffort: 'low',
            permissionPreset: 'full-access',
            approvalPolicy: 'never',
            updatedAt: '2026-09-27T10:00:00.000Z',
          },
        });
      }
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    await screen.findByLabelText('Уровень reasoning');
    await waitFor(() =>
      expect(screen.getByLabelText<HTMLSelectElement>('Уровень reasoning').value).toBe('low'),
    );
    expect(screen.getByLabelText<HTMLSelectElement>('Уровень доступа').value).toBe('full-access');
    expect(screen.getByLabelText<HTMLSelectElement>('Политика подтверждений').value).toBe('never');

    await user.selectOptions(screen.getByLabelText('Уровень доступа'), 'workspace-write');
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/preferences/runtime',
        expect.objectContaining({
          method: 'PUT',
          body: JSON.stringify({
            model: 'gpt-test',
            reasoningEffort: 'low',
            permissionPreset: 'workspace-write',
            approvalPolicy: 'never',
          }),
        }),
      ),
    );
  });

  it('saves resource limits explicitly and reports a pending apply without optimistic success', async () => {
    let stored: ResourceLimitSnapshot = resourceLimits;
    const fetchMock = installAuthenticatedApi((url, init) => {
      if (url === '/api/system/resource-limits' && init?.method === 'PUT') {
        if (typeof init.body !== 'string') throw new TypeError('expected serialized limits');
        const body = JSON.parse(init.body) as {
          desired: typeof resourceLimits.desired;
          expectedVersion: number;
        };
        stored = {
          ...resourceLimits,
          desired: body.desired,
          state: 'pending-idle',
          version: 2,
          updatedAt: '2026-09-28T10:01:00.000Z',
        };
        return jsonResponse({ data: stored });
      }
      if (url === '/api/system/resource-limits/apply' && init?.method === 'POST') {
        return jsonResponse({ data: stored }, 202);
      }
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    await openSettings(user, 'Ресурсы');
    expect(await screen.findByText('Ресурсы задач Codex')).not.toBeNull();
    await user.click(screen.getByLabelText('Настроить вручную'));
    const cpu = screen.getByLabelText('Лимит CPU, ядер');
    await user.clear(cpu);
    await user.type(cpu, '4');
    expect(screen.getByText('Изменения ещё не сохранены.')).not.toBeNull();
    await user.click(screen.getByRole('button', { name: 'Сохранить' }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/system/resource-limits',
        expect.objectContaining({ method: 'PUT' }),
      ),
    );
    expect(await screen.findByText('Ожидает завершения текущих задач')).not.toBeNull();
    await user.click(screen.getByRole('button', { name: 'Применить' }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/system/resource-limits/apply',
        expect.objectContaining({ method: 'POST' }),
      ),
    );
    expect(screen.queryByText('Применено')).toBeNull();
  });

  it('shows server-owned subagents for the selected chat', async () => {
    const fetchMock = installAuthenticatedApi((url, init) => {
      if (url === '/api/threads/thread-1/subagents/agent-1/interrupt' && init?.method === 'POST')
        return jsonResponse({ data: { interruptRequested: true } }, 202);
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByLabelText('Агенты задачи: активных 1, всего 1'));
    expect(await screen.findByRole('heading', { name: 'Агенты задачи' })).not.toBeNull();
    expect(screen.getByText('Верстальщик')).not.toBeNull();
    expect(screen.getByText('Адаптивный интерфейс')).not.toBeNull();
    expect(screen.getByText('Работает')).not.toBeNull();
    await user.click(screen.getByRole('button', { name: 'Остановить агента Верстальщик' }));
    expect((await screen.findByRole('status')).textContent).toContain(
      'Запрос на остановку агента принят',
    );
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/threads/thread-1/subagents/agent-1/interrupt',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('starts a follow-up turn when only child agents remain active', async () => {
    const childOnlyThread = {
      ...thread,
      status: 'active' as const,
      activeTurnId: null,
      updatedAt: '2026-09-29T00:00:01.000Z',
    };
    const fetchMock = installAuthenticatedApi((url, init) => {
      if (url.includes('/api/threads?')) return jsonResponse([childOnlyThread]);
      if (url === '/api/threads/thread-1')
        return jsonResponse({ data: childOnlyThread, events: [], subagents });
      if (url === '/api/threads/thread-1/subagents') return jsonResponse({ data: subagents });
      if (url === '/api/threads/thread-1/turns' && init?.method === 'POST')
        return jsonResponse({ data: { turnId: 'turn-follow-up' } }, 202);
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    await screen.findByLabelText('Агенты задачи: активных 1, всего 1');
    const input = await screen.findByLabelText('Сообщение Codex');
    await user.type(input, 'Продолжай с учётом результатов агентов');
    await user.click(screen.getByRole('button', { name: 'Отправить сообщение' }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/threads/thread-1/turns',
        expect.objectContaining({ method: 'POST' }),
      ),
    );
    const startCall = fetchMock.mock.calls.find(
      ([input, init]) =>
        requestUrl(input) === '/api/threads/thread-1/turns' && init?.method === 'POST',
    );
    const startBody = startCall?.[1]?.body;
    expect(JSON.parse(typeof startBody === 'string' ? startBody : '')).toMatchObject({
      model: 'gpt-test',
      reasoningEffort: 'medium',
    });
    expect(screen.queryByText(/потеряла идентификатор/)).toBeNull();
  });

  it('explains that changing the selector cannot switch an already active root turn', async () => {
    const activeThread = {
      ...thread,
      status: 'active' as const,
      activeTurnId: 'turn-active-model',
    };
    installAuthenticatedApi((url) => {
      if (url.includes('/api/threads?')) return jsonResponse([activeThread]);
      if (url === '/api/threads/thread-1') return jsonResponse({ data: activeThread, events: [] });
      return undefined;
    });

    render(<App />);

    expect(await screen.findByText(/Активная задача продолжает работать на модели/)).not.toBeNull();
    expect(screen.getByText(/применится к следующей новой задаче/)).not.toBeNull();
    expect(screen.getByRole<HTMLSelectElement>('combobox', { name: 'Модель' }).value).toBe(
      'gpt-test',
    );
  });

  it('reconciles an ambiguous active chat before sending instead of failing locally', async () => {
    const ambiguousThread = {
      ...thread,
      status: 'active' as const,
      activeTurnId: null,
      updatedAt: '2026-09-29T00:00:01.000Z',
    };
    const reconciledIdleThread = {
      ...thread,
      updatedAt: '2026-09-29T00:00:02.000Z',
    };
    let historyReads = 0;
    let resolveReconciliation!: (response: Response) => void;
    const reconciliation = new Promise<Response>((resolve) => {
      resolveReconciliation = resolve;
    });
    const fetchMock = installAuthenticatedApi((url, init) => {
      if (url.includes('/api/threads?')) return jsonResponse([ambiguousThread]);
      if (url === '/api/threads/thread-1') {
        historyReads += 1;
        if (historyReads === 1)
          return jsonResponse({ data: ambiguousThread, events: [], subagents: [] });
        return reconciliation;
      }
      if (url === '/api/threads/thread-1/subagents') return jsonResponse({ data: [] });
      if (url === '/api/threads/thread-1/turns' && init?.method === 'POST')
        return jsonResponse({ data: { turnId: 'turn-after-reconcile' } }, 202);
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    expect(await screen.findByText(/Codex работает/)).not.toBeNull();
    const input = await screen.findByLabelText('Сообщение Codex');
    await user.type(input, 'Продолжить после переподключения');
    await user.click(screen.getByRole('button', { name: 'Отправить сообщение' }));
    await user.click(screen.getByRole('button', { name: 'Отправить сообщение' }));

    await waitFor(() => expect(historyReads).toBe(2));
    resolveReconciliation(jsonResponse({ data: reconciledIdleThread, events: [], subagents: [] }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/threads/thread-1/turns',
        expect.objectContaining({ method: 'POST' }),
      ),
    );
    expect(
      fetchMock.mock.calls.filter(
        ([input, init]) =>
          requestUrl(input) === '/api/threads/thread-1/turns' && init?.method === 'POST',
      ),
    ).toHaveLength(1);
    expect(screen.queryByText(/потеряла идентификатор/)).toBeNull();
  });

  it('does not replay a stale active runtime event over an authoritative idle snapshot', async () => {
    const ambiguousThread = {
      ...thread,
      status: 'active' as const,
      activeTurnId: null,
      updatedAt: '2026-09-29T00:00:01.000Z',
    };
    const terminalSubagents = Array.from({ length: 36 }, (_, index) => ({
      ...subagents[0]!,
      id: `terminal-agent-${index}`,
      status: 'completed' as const,
      lastActivityAt: '2026-09-29T00:00:02.000Z',
      completedAt: '2026-09-29T00:00:02.000Z',
    }));
    const staleActiveEvent = {
      id: 41,
      threadId: 'thread-1',
      turnId: null,
      kind: 'thread' as const,
      phase: 'state' as const,
      payload: { threadRuntime: { status: 'active', activeTurnId: null } },
      createdAt: '2026-09-29T00:00:03.000Z',
    };
    const fetchMock = installAuthenticatedApi((url, init) => {
      if (url.includes('/api/threads?')) return jsonResponse([ambiguousThread]);
      if (url === '/api/threads/thread-1')
        return jsonResponse({
          data: thread,
          events: [staleActiveEvent],
          eventCursor: staleActiveEvent.id,
          subagents: terminalSubagents,
        });
      if (url === '/api/threads/thread-1/subagents')
        return jsonResponse({ data: terminalSubagents });
      if (url === '/api/threads/thread-1/turns' && init?.method === 'POST')
        return jsonResponse({ data: { turnId: 'turn-after-stale-event' } }, 202);
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    expect(await screen.findByText(/Готов|Подключаемся…/)).not.toBeNull();
    expect(screen.queryByText(/Codex работает/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Остановить' })).toBeNull();

    const input = await screen.findByLabelText('Сообщение Codex');
    await user.type(input, 'Продолжить завершённый чат');
    await user.click(screen.getByRole('button', { name: 'Отправить сообщение' }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/threads/thread-1/turns',
        expect.objectContaining({ method: 'POST' }),
      ),
    );
    expect(screen.queryByText(/Не удалось определить активную задачу/)).toBeNull();
  });

  it('does not let an older reconciliation response override a newer active turn event', async () => {
    const ambiguousThread = {
      ...thread,
      status: 'active' as const,
      activeTurnId: null,
      updatedAt: '2026-09-29T00:00:01.000Z',
    };
    let historyReads = 0;
    let resolveReconciliation!: (response: Response) => void;
    const reconciliation = new Promise<Response>((resolve) => {
      resolveReconciliation = resolve;
    });
    const fetchMock = installAuthenticatedApi((url, init) => {
      if (url.includes('/api/threads?')) return jsonResponse([ambiguousThread]);
      if (url === '/api/threads/thread-1') {
        historyReads += 1;
        if (historyReads === 1)
          return jsonResponse({ data: ambiguousThread, events: [], subagents: [] });
        return reconciliation;
      }
      if (url === '/api/threads/thread-1/subagents') return jsonResponse({ data: [] });
      if (url === '/api/threads/thread-1/steer' && init?.method === 'POST')
        return jsonResponse({ data: { turnId: 'turn-new' } }, 202);
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    expect(await screen.findByText(/Codex работает/)).not.toBeNull();
    await waitFor(() => expect(FakeEventSource.instances.length).toBeGreaterThan(0));
    const input = await screen.findByLabelText('Сообщение Codex');
    await user.type(input, 'Уточнение после нового события');
    await user.click(screen.getByRole('button', { name: 'Отправить сообщение' }));
    await waitFor(() => expect(historyReads).toBe(2));

    act(() =>
      FakeEventSource.instances.at(-1)?.emit({
        id: 500,
        threadId: 'thread-1',
        turnId: 'turn-new',
        kind: 'turn',
        phase: 'started',
        payload: { threadRuntime: { status: 'active', activeTurnId: 'turn-new' } },
        createdAt: '2026-09-29T00:00:03.000Z',
      }),
    );
    await screen.findByLabelText('Уточнение для активной задачи');
    resolveReconciliation(jsonResponse({ data: thread, events: [], subagents: [] }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/threads/thread-1/steer',
        expect.objectContaining({ method: 'POST' }),
      ),
    );
    const steerCall = fetchMock.mock.calls.find(
      ([request, init]) =>
        requestUrl(request) === '/api/threads/thread-1/steer' && init?.method === 'POST',
    );
    const steerBody = steerCall?.[1]?.body;
    expect(typeof steerBody).toBe('string');
    if (typeof steerBody !== 'string') throw new Error('Expected a serialized steer body');
    expect(steerBody).toContain('"expectedTurnId":"turn-new"');
    expect(
      fetchMock.mock.calls.some(
        ([request, init]) =>
          requestUrl(request) === '/api/threads/thread-1/turns' && init?.method === 'POST',
      ),
    ).toBe(false);
  });

  it('keeps a newer running subagent while an older reconciliation response is pending', async () => {
    const ambiguousThread = {
      ...thread,
      status: 'active' as const,
      activeTurnId: null,
      updatedAt: '2026-09-29T00:00:01.000Z',
    };
    let historyReads = 0;
    let resolveReconciliation!: (response: Response) => void;
    const reconciliation = new Promise<Response>((resolve) => {
      resolveReconciliation = resolve;
    });
    const fetchMock = installAuthenticatedApi((url, init) => {
      if (url.includes('/api/threads?')) return jsonResponse([ambiguousThread]);
      if (url === '/api/threads/thread-1') {
        historyReads += 1;
        if (historyReads === 1)
          return jsonResponse({ data: ambiguousThread, events: [], subagents: [] });
        return reconciliation;
      }
      if (url === '/api/threads/thread-1/subagents') return jsonResponse({ data: [] });
      if (url === '/api/threads/thread-1/turns' && init?.method === 'POST')
        return jsonResponse({ data: { turnId: 'turn-follow-up' } }, 202);
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    expect(await screen.findByText(/Codex работает/)).not.toBeNull();
    await waitFor(() => expect(FakeEventSource.instances.length).toBeGreaterThan(0));
    const input = await screen.findByLabelText('Сообщение Codex');
    await user.type(input, 'Новая задача после дочерней');
    await user.click(screen.getByRole('button', { name: 'Отправить сообщение' }));
    await waitFor(() => expect(historyReads).toBe(2));

    act(() =>
      FakeEventSource.instances.at(-1)?.emit({
        id: 501,
        threadId: 'thread-1',
        turnId: null,
        kind: 'subagent',
        phase: 'state',
        payload: {
          subagent: {
            ...subagents[0],
            id: 'new-running-child',
            lastActivityAt: '2026-09-29T00:00:03.000Z',
          },
          threadRuntime: { status: 'active', activeTurnId: null },
        },
        createdAt: '2026-09-29T00:00:03.000Z',
      }),
    );
    await screen.findByText('Основной ответ готов · продолжают работать субагенты: 1');
    resolveReconciliation(jsonResponse({ data: thread, events: [], subagents: [] }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/threads/thread-1/turns',
        expect.objectContaining({ method: 'POST' }),
      ),
    );
    expect(screen.queryByText(/Не удалось определить активную задачу/)).toBeNull();
  });

  it('merges thread, REST and SSE subagents monotonically without terminal regression', async () => {
    const completed = {
      ...subagents[0]!,
      status: 'completed' as const,
      message: 'Готово',
      lastActivityAt: '2026-09-28T10:02:00.000Z',
      completedAt: '2026-09-28T10:02:00.000Z',
    };
    const staleRunning = {
      ...subagents[0]!,
      status: 'running' as const,
      message: 'Старый прогресс',
      lastActivityAt: '2026-09-28T10:01:00.000Z',
    };
    installAuthenticatedApi((url) => {
      if (url === '/api/threads/thread-1') {
        return jsonResponse({ data: thread, events: [], subagents: [completed] });
      }
      if (url === '/api/threads/thread-1/subagents') {
        return jsonResponse({ data: [staleRunning] });
      }
      return undefined;
    });
    render(<App />);

    expect(await screen.findByText('Завершён')).not.toBeNull();
    expect(screen.getByText('Готово')).not.toBeNull();
    await waitFor(() => expect(FakeEventSource.instances.length).toBeGreaterThan(0));

    act(() =>
      FakeEventSource.instances.at(-1)?.emit({
        id: 200,
        threadId: 'thread-1',
        turnId: null,
        kind: 'subagent',
        phase: 'state',
        payload: {
          subagent: {
            ...staleRunning,
            status: 'pendingInit',
            message: 'Равный, но незавершённый снимок',
            lastActivityAt: completed.lastActivityAt,
          },
        },
        createdAt: '2026-09-28T10:02:01.000Z',
      }),
    );
    expect(screen.getByText('Завершён')).not.toBeNull();
    expect(screen.queryByText('Равный, но незавершённый снимок')).toBeNull();

    act(() =>
      FakeEventSource.instances.at(-1)?.emit({
        id: 201,
        threadId: 'thread-1',
        turnId: null,
        kind: 'subagent',
        phase: 'state',
        payload: {
          subagent: {
            ...completed,
            status: 'errored',
            message: 'Новый терминальный снимок',
            lastActivityAt: '2026-09-28T10:03:00.000Z',
          },
        },
        createdAt: '2026-09-28T10:03:01.000Z',
      }),
    );
    expect(await screen.findByText('Ошибка')).not.toBeNull();
    expect(screen.getByText('Новый терминальный снимок')).not.toBeNull();
  });

  it('keeps live tree work active until the last subagent becomes terminal', async () => {
    installAuthenticatedApi((url) => {
      if (url === '/api/threads/thread-1')
        return jsonResponse({ data: thread, events: [], subagents: [] });
      if (url === '/api/threads/thread-1/subagents') return jsonResponse({ data: [] });
      return undefined;
    });
    render(<App />);
    expect(await screen.findByText(/Готов|Подключаемся…/)).not.toBeNull();
    await waitFor(() => expect(FakeEventSource.instances.length).toBeGreaterThan(0));
    const runningChild = {
      ...subagents[0]!,
      id: 'tree-child',
      status: 'running' as const,
      lastActivityAt: '2026-09-29T00:00:00.000Z',
      completedAt: null,
    };

    act(() =>
      FakeEventSource.instances.at(-1)?.emit({
        id: 300,
        threadId: 'thread-1',
        turnId: null,
        kind: 'subagent',
        phase: 'state',
        payload: {
          subagent: runningChild,
          threadRuntime: { status: 'active', activeTurnId: null },
        },
        createdAt: '2026-09-29T00:00:00.000Z',
      }),
    );
    expect(
      await screen.findByText('Основной ответ готов · продолжают работать субагенты: 1'),
    ).not.toBeNull();

    act(() =>
      FakeEventSource.instances.at(-1)?.emit({
        id: 301,
        threadId: 'thread-1',
        turnId: 'turn-root',
        kind: 'turn',
        phase: 'completed',
        payload: {
          runtime: true,
          status: 'completed',
          threadRuntime: { status: 'active', activeTurnId: null },
        },
        createdAt: '2026-09-29T00:00:01.000Z',
      }),
    );
    expect(
      screen.getByText('Основной ответ готов · продолжают работать субагенты: 1'),
    ).not.toBeNull();

    act(() =>
      FakeEventSource.instances.at(-1)?.emit({
        id: 302,
        threadId: 'thread-1',
        turnId: null,
        kind: 'subagent',
        phase: 'state',
        payload: {
          subagent: {
            ...runningChild,
            status: 'completed',
            lastActivityAt: '2026-09-29T00:00:02.000Z',
            completedAt: '2026-09-29T00:00:02.000Z',
          },
          threadRuntime: { status: 'idle', activeTurnId: null },
        },
        createdAt: '2026-09-29T00:00:02.000Z',
      }),
    );
    expect(await screen.findByText(/Готов|Подключаемся…/)).not.toBeNull();
  });

  it('applies native root status changes without requiring a REST refresh', async () => {
    installAuthenticatedApi((url) => {
      if (url === '/api/threads/thread-1')
        return jsonResponse({ data: thread, events: [], subagents: [] });
      if (url === '/api/threads/thread-1/subagents') return jsonResponse({ data: [] });
      return undefined;
    });
    render(<App />);
    expect(await screen.findByText(/Готов|Подключаемся…/)).not.toBeNull();
    await waitFor(() => expect(FakeEventSource.instances.length).toBeGreaterThan(0));

    act(() =>
      FakeEventSource.instances.at(-1)?.emit({
        id: 310,
        threadId: 'thread-1',
        turnId: null,
        kind: 'thread',
        phase: 'state',
        payload: { threadRuntime: { status: 'active', activeTurnId: null } },
        createdAt: '2026-09-29T00:01:00.000Z',
      }),
    );
    expect(await screen.findByText(/Codex работает/)).not.toBeNull();

    act(() =>
      FakeEventSource.instances.at(-1)?.emit({
        id: 311,
        threadId: 'thread-1',
        turnId: null,
        kind: 'thread',
        phase: 'state',
        payload: { threadRuntime: { status: 'idle', activeTurnId: null } },
        createdAt: '2026-09-29T00:01:01.000Z',
      }),
    );
    expect(await screen.findByText(/Готов|Подключаемся…/)).not.toBeNull();
  });

  it('keeps execution history compact and removes redundant lifecycle noise', async () => {
    const events = [
      {
        id: 0,
        threadId: 'thread-1',
        turnId: 'turn-1',
        kind: 'user-message',
        phase: 'completed',
        payload: { text: 'Вчерашнее задание' },
        createdAt: '2026-09-27T10:00:59.000Z',
      },
      {
        id: 1,
        threadId: 'thread-1',
        turnId: null,
        kind: 'thread',
        phase: 'state',
        payload: { status: 'active' },
        createdAt: '2026-09-27T10:01:00.000Z',
      },
      {
        id: 2,
        threadId: 'thread-1',
        turnId: 'turn-1',
        kind: 'turn',
        phase: 'started',
        payload: { status: 'inProgress' },
        createdAt: '2026-09-27T10:01:01.000Z',
      },
      {
        id: 3,
        threadId: 'thread-1',
        turnId: 'turn-1',
        kind: 'tool',
        phase: 'started',
        payload: { item: { id: 'unnamed-item', type: 'dynamicToolCall' } },
        createdAt: '2026-09-27T10:01:02.000Z',
      },
      {
        id: 4,
        threadId: 'thread-1',
        turnId: 'turn-1',
        kind: 'tool',
        phase: 'completed',
        payload: { item: { id: 'unnamed-item' } },
        createdAt: '2026-09-27T10:01:03.000Z',
      },
      {
        id: 5,
        threadId: 'thread-1',
        turnId: 'turn-1',
        kind: 'tool',
        phase: 'started',
        payload: { item: { id: 'item-1', type: 'mcpToolCall', name: 'GitHub' } },
        createdAt: '2026-09-27T10:01:04.000Z',
      },
      {
        id: 6,
        threadId: 'thread-1',
        turnId: 'turn-1',
        kind: 'tool',
        phase: 'completed',
        payload: { item: { id: 'item-1', status: 'completed' } },
        createdAt: '2026-09-27T10:01:05.000Z',
      },
      {
        id: 7,
        threadId: 'thread-1',
        turnId: 'turn-1',
        kind: 'command',
        phase: 'completed',
        payload: { command: 'pnpm test', output: 'All tests passed' },
        createdAt: '2026-09-27T10:01:06.000Z',
      },
    ];
    installAuthenticatedApi((url) => {
      if (url === '/api/threads/thread-1') return jsonResponse({ data: thread, events });
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    expect(await screen.findByText('GitHub')).not.toBeNull();
    expect(
      screen
        .getByText('Вчерашнее задание')
        .closest('article')
        ?.querySelector('time')
        ?.getAttribute('dateTime'),
    ).toBe('2026-09-27T10:00:59.000Z');
    expect(screen.queryByText('Состояние чата')).toBeNull();
    expect(screen.queryByText('Состояние задачи')).toBeNull();
    expect(screen.queryByText('Использует инструмент')).toBeNull();
    const command = screen.getByText('Выполнил команду').closest('details');
    expect(
      screen
        .getByText('GitHub')
        .closest('.activity-row')
        ?.querySelector('time')
        ?.getAttribute('dateTime'),
    ).toBe('2026-09-27T10:01:05.000Z');
    expect(command?.classList.contains('activity-row')).toBe(true);
    expect(document.querySelector('.activity-card')).toBeNull();
    expect(command?.open).toBe(false);
    await user.click(screen.getByText('Выполнил команду'));
    expect(command?.open).toBe(true);
    expect(screen.getByText('All tests passed')).not.toBeNull();
  });

  it('collapses long activity runs to the latest three actions with a total and duration', async () => {
    const events = Array.from({ length: 6 }, (_, index) => ({
      id: index + 1,
      threadId: 'thread-1',
      turnId: 'turn-activity',
      kind: 'command',
      phase: 'completed',
      payload: { command: `step-${index + 1}` },
      createdAt: `2026-09-27T10:01:0${index}.000Z`,
    }));
    installAuthenticatedApi((url) => {
      if (url === '/api/threads/thread-1') return jsonResponse({ data: thread, events });
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    const group = await screen.findByRole('region', { name: 'Ход работы: 6 действий' });
    const toggle = group.querySelector<HTMLButtonElement>('.activity-group-toggle');
    expect(toggle?.textContent).toContain('6 действий · 5 сек.');
    if (!toggle) throw new Error('activity group toggle was not rendered');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(group.querySelectorAll('.activity-row')).toHaveLength(3);
    expect(screen.getByText('Показаны 3 последних действия')).not.toBeNull();

    await user.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(group.querySelectorAll('.activity-row')).toHaveLength(6);
    expect(screen.queryByText('Показаны 3 последних действия')).toBeNull();
  });

  it('shows safe useful previews for live Codex activity items', async () => {
    const events = [
      {
        id: 1,
        threadId: 'thread-1',
        turnId: 'turn-preview',
        kind: 'tool',
        phase: 'completed',
        payload: {
          item: {
            id: 'command-1',
            type: 'commandExecution',
            command: 'pnpm verify',
            aggregatedOutput: 'All checks passed',
          },
        },
        createdAt: '2026-09-27T10:01:01.000Z',
      },
      {
        id: 2,
        threadId: 'thread-1',
        turnId: 'turn-preview',
        kind: 'tool',
        phase: 'completed',
        payload: {
          item: {
            id: 'files-1',
            type: 'fileChange',
            changes: [{ path: 'src/App.tsx' }, { path: 'src/App.test.tsx' }],
          },
        },
        createdAt: '2026-09-27T10:01:02.000Z',
      },
      {
        id: 3,
        threadId: 'thread-1',
        turnId: 'turn-preview',
        kind: 'tool',
        phase: 'completed',
        payload: {
          item: {
            id: 'tool-1',
            type: 'mcpToolCall',
            server: 'github',
            tool: 'create_pull_request',
            arguments: { token: 'must-not-render' },
          },
        },
        createdAt: '2026-09-27T10:01:03.000Z',
      },
    ];
    installAuthenticatedApi((url) => {
      if (url === '/api/threads/thread-1') return jsonResponse({ data: thread, events });
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    expect(await screen.findByText('pnpm verify')).not.toBeNull();
    expect(screen.getByText('Выполнил команду')).not.toBeNull();
    expect(screen.getByText('src/App.tsx, src/App.test.tsx')).not.toBeNull();
    expect(screen.getByText('github · create_pull_request')).not.toBeNull();
    expect(screen.queryByText('must-not-render')).toBeNull();

    await user.click(screen.getByText('Выполнил команду'));
    expect(screen.getByText('All checks passed')).not.toBeNull();
  });

  it('shows elapsed time for the active task in the toolbar', async () => {
    const startedAt = new Date(Date.now() - 5_000).toISOString();
    const activeThread = {
      ...thread,
      status: 'active',
      activeTurnId: 'turn-elapsed',
    };
    installAuthenticatedApi((url) => {
      if (url.includes('/api/threads?')) return jsonResponse([activeThread]);
      if (url === '/api/threads/thread-1') {
        return jsonResponse({
          data: activeThread,
          events: [
            {
              id: 1,
              threadId: 'thread-1',
              turnId: 'turn-elapsed',
              kind: 'turn',
              phase: 'started',
              payload: { status: 'inProgress' },
              createdAt: startedAt,
            },
          ],
        });
      }
      return undefined;
    });
    render(<App />);

    expect(await screen.findByText(/Codex работает уже [5-9] сек\./)).not.toBeNull();
  });

  it('uses server event deltas when the browser clock is behind', async () => {
    const startedAt = new Date(Date.now() + 60_000).toISOString();
    const progressedAt = new Date(Date.parse(startedAt) + 7_000).toISOString();
    const activeThread = {
      ...thread,
      status: 'active',
      activeTurnId: 'turn-skewed-clock',
    };
    installAuthenticatedApi((url) => {
      if (url.includes('/api/threads?')) return jsonResponse([activeThread]);
      if (url === '/api/threads/thread-1') {
        return jsonResponse({
          data: activeThread,
          events: [
            {
              id: 1,
              threadId: 'thread-1',
              turnId: 'turn-skewed-clock',
              kind: 'turn',
              phase: 'started',
              payload: { status: 'inProgress' },
              createdAt: startedAt,
            },
            {
              id: 2,
              threadId: 'thread-1',
              turnId: 'turn-skewed-clock',
              kind: 'command',
              phase: 'completed',
              payload: { command: 'git status' },
              createdAt: progressedAt,
            },
          ],
        });
      }
      return undefined;
    });
    render(<App />);

    expect(await screen.findByText(/Codex работает уже 7 сек\./)).not.toBeNull();
  });

  it('steers an active turn and can interrupt it', async () => {
    const fetchMock = installAuthenticatedApi();
    const user = userEvent.setup();
    render(<App />);
    await screen.findAllByText('Frontend task');
    await waitFor(() => expect(FakeEventSource.instances.length).toBeGreaterThan(0));
    act(() => {
      FakeEventSource.instances.at(-1)?.emit({
        id: 2,
        threadId: 'thread-1',
        turnId: 'turn-active',
        kind: 'turn',
        phase: 'started',
        payload: { status: 'inProgress', runtime: true },
        createdAt: '2026-09-27T10:01:00.000Z',
      });
    });

    const input = await screen.findByLabelText('Уточнение для активной задачи');
    const attachment = new File(['active evidence'], 'active-evidence.txt', {
      type: 'text/plain',
    });
    await user.upload(screen.getByLabelText('Выбрать вложения'), attachment);
    await user.type(input, 'Сначала исправь тесты');
    await user.click(screen.getByRole('button', { name: 'Направить задачу' }));
    expect((await screen.findByRole('status')).textContent).toContain('Уточнение принято');
    expect(screen.queryByText('active-evidence.txt')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Остановить' }));
    expect((await screen.findByRole('status')).textContent).toContain('Запрос на остановку принят');

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/threads/thread-1/steer',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            text: 'Сначала исправь тесты',
            expectedTurnId: 'turn-active',
            attachmentIds: ['attachment-1'],
          }),
        }),
      );
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/threads/thread-1/interrupt',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ turnId: 'turn-active' }),
        }),
      );
    });
  });

  it('refreshes stale CSRF after a rejected steer without retrying or losing the draft', async () => {
    const activeThread = { ...thread, status: 'active' as const, activeTurnId: 'turn-active' };
    let sessionReads = 0;
    let steerCalls = 0;
    const fetchMock = installAuthenticatedApi((url, init) => {
      if (url === '/api/auth/session') {
        sessionReads += 1;
        return jsonResponse({
          ...session,
          csrfToken: sessionReads === 1 ? 'stale-csrf' : 'fresh-csrf',
        });
      }
      if (url.includes('/api/threads?')) return jsonResponse([activeThread]);
      if (url === '/api/threads/thread-1') {
        return jsonResponse({ data: activeThread, events: [] });
      }
      if (url === '/api/threads/thread-1/steer' && init?.method === 'POST') {
        steerCalls += 1;
        if (steerCalls === 1) {
          return jsonResponse({ error: { code: 'CSRF_INVALID', message: 'CSRF_INVALID' } }, 403);
        }
        return jsonResponse({ data: { turnId: 'turn-active' } });
      }
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    const input = await screen.findByLabelText('Уточнение для активной задачи');
    await user.upload(
      screen.getByLabelText('Выбрать вложения'),
      new File(['keep me'], 'keep-me.txt', { type: 'text/plain' }),
    );
    await user.type(input, 'Не потеряй этот текст');
    await user.click(screen.getByRole('button', { name: 'Направить задачу' }));

    expect((await screen.findByRole('alert')).textContent).toContain(
      'Сессия обновлена. Текст сохранён — отправьте уточнение ещё раз.',
    );
    expect((input as HTMLTextAreaElement).value).toBe('Не потеряй этот текст');
    expect(screen.getByText('keep-me.txt')).not.toBeNull();
    expect(screen.getByText(/загружено/)).not.toBeNull();
    expect(FakeXMLHttpRequest.instances).toHaveLength(1);
    expect(steerCalls).toBe(1);
    expect(sessionReads).toBe(2);

    await user.click(screen.getByRole('button', { name: 'Направить задачу' }));
    expect((await screen.findByRole('status')).textContent).toContain('Уточнение принято');
    expect(screen.queryByText('keep-me.txt')).toBeNull();
    expect(FakeXMLHttpRequest.instances).toHaveLength(1);
    expect(steerCalls).toBe(2);
    const steerRequests = fetchMock.mock.calls.filter(
      ([request]) => requestUrl(request) === '/api/threads/thread-1/steer',
    );
    expect(new Headers(steerRequests[1]?.[1]?.headers).get('X-CSRF-Token')).toBe('fresh-csrf');
    const retriedSteerBody = steerRequests[1]?.[1]?.body;
    expect(typeof retriedSteerBody).toBe('string');
    if (typeof retriedSteerBody !== 'string') throw new Error('Expected a serialized steer body');
    expect(JSON.parse(retriedSteerBody)).toEqual({
      text: 'Не потеряй этот текст',
      expectedTurnId: 'turn-active',
      attachmentIds: ['attachment-1'],
    });
  });

  it('does not retry an uploaded active-turn attachment after an ambiguous steer result', async () => {
    const activeThread = { ...thread, status: 'active' as const, activeTurnId: 'turn-active' };
    let steerCalls = 0;
    installAuthenticatedApi((url, init) => {
      if (url.includes('/api/threads?')) return jsonResponse([activeThread]);
      if (url === '/api/threads/thread-1') return jsonResponse({ data: activeThread, events: [] });
      if (url === '/api/threads/thread-1/steer' && init?.method === 'POST') {
        steerCalls += 1;
        return jsonResponse(
          {
            error: {
              code: 'TURN_COMMAND_OUTCOME_UNKNOWN',
              message: 'Codex не подтвердил команду. Обновите чат перед повтором.',
            },
          },
          502,
        );
      }
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    const input = await screen.findByLabelText('Уточнение для активной задачи');
    await user.upload(
      screen.getByLabelText('Выбрать вложения'),
      new File(['keep me too'], 'ambiguous.txt', { type: 'text/plain' }),
    );
    await user.type(input, 'Не потеряй уточнение');
    expect(await screen.findByText('ambiguous.txt')).not.toBeNull();
    await user.click(screen.getByRole('button', { name: 'Направить задачу' }));

    expect((await screen.findByRole('alert')).textContent).toContain(
      'Обновите чат перед следующим уточнением',
    );
    expect((input as HTMLTextAreaElement).value).toBe('Не потеряй уточнение');
    expect(screen.queryByText('ambiguous.txt')).toBeNull();
    expect(FakeXMLHttpRequest.instances).toHaveLength(1);
    expect(steerCalls).toBe(1);
  });

  it('does not blindly retry an attachment after the steer response is lost', async () => {
    const activeThread = { ...thread, status: 'active' as const, activeTurnId: 'turn-active' };
    let steerCalls = 0;
    installAuthenticatedApi((url, init) => {
      if (url.includes('/api/threads?')) return jsonResponse([activeThread]);
      if (url === '/api/threads/thread-1') return jsonResponse({ data: activeThread, events: [] });
      if (url === '/api/threads/thread-1/steer' && init?.method === 'POST') {
        steerCalls += 1;
        throw new TypeError('network outcome unknown');
      }
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    const input = await screen.findByLabelText('Уточнение для активной задачи');
    await user.upload(
      screen.getByLabelText('Выбрать вложения'),
      new File(['uncertain transport'], 'transport.txt', { type: 'text/plain' }),
    );
    await user.type(input, 'Проверь после обновления');
    await user.click(screen.getByRole('button', { name: 'Направить задачу' }));

    expect((await screen.findByRole('alert')).textContent).toContain(
      'Вложения уже могли быть приняты',
    );
    expect((input as HTMLTextAreaElement).value).toBe('Проверь после обновления');
    expect(screen.queryByText('transport.txt')).toBeNull();
    expect(FakeXMLHttpRequest.instances).toHaveLength(1);
    expect(steerCalls).toBe(1);
  });

  it('shows an interrupt failure and restores the stop control', async () => {
    installAuthenticatedApi((url) => {
      if (url === '/api/threads/thread-1/interrupt')
        return jsonResponse(
          { error: { message: 'Активная задача уже завершена. Обновите чат.' } },
          409,
        );
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => expect(FakeEventSource.instances.length).toBeGreaterThan(0));
    act(() => {
      FakeEventSource.instances.at(-1)?.emit({
        id: 2,
        threadId: 'thread-1',
        turnId: 'turn-active',
        kind: 'turn',
        phase: 'started',
        payload: { status: 'inProgress', runtime: true },
        createdAt: '2026-09-27T10:01:00.000Z',
      });
    });

    await user.click(await screen.findByRole('button', { name: 'Остановить' }));
    expect((await screen.findByRole('alert')).textContent).toContain(
      'Активная задача уже завершена',
    );
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Остановить' }).disabled).toBe(
      false,
    );
  });

  it('keeps server-reported work active when the retained turn start has rolled over', async () => {
    const activeThread = {
      ...thread,
      status: 'active',
      activeTurnId: 'turn-current',
      updatedAt: '2026-09-27T10:10:00.000Z',
    };
    const retainedEvents = [
      {
        id: 20,
        threadId: 'thread-1',
        turnId: 'turn-old',
        kind: 'turn',
        phase: 'completed',
        payload: { status: 'completed' },
        createdAt: '2026-09-27T10:01:00.000Z',
      },
      {
        id: 21,
        threadId: 'thread-1',
        turnId: 'turn-current',
        kind: 'tool',
        phase: 'completed',
        payload: { item: { id: 'item-current', status: 'completed' } },
        createdAt: '2026-09-27T10:09:00.000Z',
      },
    ];
    const fetchMock = installAuthenticatedApi((url) => {
      if (url.includes('/api/threads?')) return jsonResponse([activeThread]);
      if (url === '/api/threads/thread-1')
        return jsonResponse({ data: activeThread, events: retainedEvents });
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    const input = await screen.findByLabelText('Уточнение для активной задачи');
    await user.type(input, 'Проверь текущий прогресс');
    await user.click(screen.getByRole('button', { name: 'Направить задачу' }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/threads/thread-1/steer',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            text: 'Проверь текущий прогресс',
            expectedTurnId: 'turn-current',
          }),
        }),
      ),
    );
  });

  it('keeps the composer compact and grows it with multiline input', async () => {
    installAuthenticatedApi();
    render(<App />);

    const textarea = await screen.findByLabelText<HTMLTextAreaElement>('Сообщение Codex');
    expect(textarea.rows).toBe(1);
    expect(textarea.closest('.composer')?.querySelector('.composer-controls')).not.toBeNull();
    Object.defineProperty(textarea, 'scrollHeight', { configurable: true, value: 144 });

    fireEvent.change(textarea, { target: { value: 'Первая строка\nВторая строка' } });
    expect(textarea.style.height).toBe('144px');

    fireEvent.change(textarea, { target: { value: '' } });
    expect(textarea.style.height).toBe('auto');
  });

  it('queues files from picker, clipboard and drop while a turn is active', async () => {
    const activeThread = { ...thread, status: 'active' as const, activeTurnId: 'turn-active' };
    installAuthenticatedApi((url) => {
      if (url.includes('/api/threads?')) return jsonResponse([activeThread]);
      if (url === '/api/threads/thread-1') return jsonResponse({ data: activeThread, events: [] });
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);
    await screen.findAllByText('Frontend task');
    await waitFor(() => expect(FakeEventSource.instances.length).toBeGreaterThan(0));

    const pickerFile = new File(['picker'], 'picker.txt', { type: 'text/plain' });
    await user.upload(screen.getByLabelText('Выбрать вложения'), pickerFile);
    expect(await screen.findByText('picker.txt')).not.toBeNull();

    const textarea = screen.getByLabelText('Уточнение для активной задачи');
    fireEvent.paste(textarea, {
      clipboardData: { files: [new File(['paste'], 'paste.png', { type: 'image/png' })] },
    });
    expect(await screen.findByText('paste.png')).not.toBeNull();
    await user.click(screen.getByRole('button', { name: 'Предпросмотреть paste.png' }));
    const preview = screen.getByRole('dialog', { name: 'paste.png' });
    expect(within(preview).getByRole('img', { name: 'paste.png' }).getAttribute('src')).toBe(
      'blob:preview',
    );
    expect(within(preview).queryByRole('link', { name: 'Скачать оригинал' })).toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'paste.png' })).toBeNull();

    const composer = textarea.closest('.composer');
    expect(composer).not.toBeNull();
    fireEvent.drop(composer!, {
      dataTransfer: {
        files: [new File(['drop'], 'drop.md', { type: 'text/markdown' })],
        types: ['Files'],
      },
    });
    expect(await screen.findByText('drop.md')).not.toBeNull();

    await user.click(screen.getByRole('button', { name: 'Удалить picker.txt' }));
    expect(screen.queryByText('picker.txt')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Удалить paste.png' }));
    expect(
      (URL.revokeObjectURL as unknown as { mock: { calls: unknown[][] } }).mock.calls,
    ).toContainEqual(['blob:preview']);
    expect(FakeXMLHttpRequest.instances).toHaveLength(0);
  });

  it('uploads queued attachments with progress and sends their ids with the message', async () => {
    FakeXMLHttpRequest.autoRespond = false;
    const fetchMock = installAuthenticatedApi();
    const user = userEvent.setup();
    render(<App />);
    await screen.findAllByText('Frontend task');
    await waitFor(() => expect(FakeEventSource.instances.length).toBeGreaterThan(0));

    const file = new File(['1234567890'], 'evidence.png', { type: 'image/png' });
    await user.upload(screen.getByLabelText('Выбрать вложения'), file);
    await user.type(screen.getByLabelText('Сообщение Codex'), 'Проверь изображение');
    await user.click(screen.getByRole('button', { name: 'Отправить сообщение' }));

    await waitFor(() => expect(FakeXMLHttpRequest.instances).toHaveLength(1));
    expect(
      screen.getByRole<HTMLButtonElement>('button', {
        name: 'Открыть чат проекта Frontend task',
      }).disabled,
    ).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: /^AI Chat Bot/ }).disabled).toBe(
      true,
    );
    const upload = FakeXMLHttpRequest.instances[0]!;
    expect(upload.method).toBe('POST');
    expect(upload.url).toBe('/api/threads/thread-1/attachments');
    expect(upload.headers.get('X-CSRF-Token')).toBe('csrf-token');
    expect(upload.body).toBeInstanceOf(FormData);
    act(() => upload.progress(5, 10));
    expect(await screen.findByText('Загрузка 50%')).not.toBeNull();
    act(() => upload.complete());

    await waitFor(() => {
      const turnCall = fetchMock.mock.calls.find(([input]) => requestUrl(input).endsWith('/turns'));
      expect(turnCall).toBeDefined();
      const requestBody = turnCall?.[1]?.body;
      expect(typeof requestBody).toBe('string');
      expect(JSON.parse(requestBody as string)).toEqual(
        expect.objectContaining({
          text: 'Проверь изображение',
          attachmentIds: ['attachment-1'],
        }),
      );
    });
    await waitFor(() => expect(screen.queryByText('evidence.png')).toBeNull());
  });

  it('keeps a failed upload queued with an accessible error for retry', async () => {
    FakeXMLHttpRequest.autoRespond = false;
    installAuthenticatedApi();
    const user = userEvent.setup();
    render(<App />);
    await screen.findAllByText('Frontend task');
    await waitFor(() => expect(FakeEventSource.instances.length).toBeGreaterThan(0));

    await user.upload(
      screen.getByLabelText('Выбрать вложения'),
      new File(['broken'], 'broken.txt', { type: 'text/plain' }),
    );
    await waitFor(() =>
      expect(
        screen.getByRole<HTMLButtonElement>('button', { name: 'Отправить сообщение' }).disabled,
      ).toBe(false),
    );
    await user.click(screen.getByRole('button', { name: 'Отправить сообщение' }));
    await waitFor(() => expect(FakeXMLHttpRequest.instances).toHaveLength(1));
    act(() => FakeXMLHttpRequest.instances[0]!.complete(500));

    expect(
      (await screen.findAllByText('Загрузка завершилась с ошибкой (500)')).length,
    ).toBeGreaterThan(0);
    expect(screen.getByText('broken.txt')).not.toBeNull();
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: 'Удалить broken.txt' }).disabled,
    ).toBe(false);
  });

  it('renders persisted image and file attachments from chat history accessibly', async () => {
    const attachmentEvent = {
      id: 40,
      threadId: 'thread-1',
      turnId: 'turn-with-files',
      kind: 'user-message',
      phase: 'completed',
      payload: {
        text: 'Материалы задачи',
        attachments: [
          {
            id: 'image-1',
            threadId: 'thread-1',
            name: 'макет.png',
            mediaType: 'image/png',
            kind: 'image',
            sizeBytes: 512,
            createdAt: '2026-09-27T10:00:00.000Z',
            url: '/api/threads/thread-1/attachments/image-1/content',
          },
          {
            id: 'file-1',
            threadId: 'thread-1',
            name: 'требования.pdf',
            mediaType: 'application/pdf',
            kind: 'file',
            sizeBytes: 2048,
            createdAt: '2026-09-27T10:00:00.000Z',
            url: '/api/threads/thread-1/attachments/file-1/content',
          },
        ],
      },
      createdAt: '2026-09-27T10:01:00.000Z',
    };
    installAuthenticatedApi((url) => {
      if (url === '/api/threads/thread-1') {
        return jsonResponse({ data: thread, events: [attachmentEvent] });
      }
      return undefined;
    });
    render(<App />);

    const image = await screen.findByRole('img', { name: 'макет.png' });
    expect(image.getAttribute('src')).toBe('/api/threads/thread-1/attachments/image-1/content');
    await userEvent
      .setup()
      .click(screen.getByRole('button', { name: 'Предпросмотреть макет.png' }));
    const preview = screen.getByRole('dialog', { name: 'макет.png' });
    expect(within(preview).getByRole('img', { name: 'макет.png' }).getAttribute('src')).toBe(
      '/api/threads/thread-1/attachments/image-1/content',
    );
    const original = within(preview).getByRole('link', { name: 'Скачать оригинал' });
    expect(original.getAttribute('href')).toBe('/api/threads/thread-1/attachments/image-1/content');
    expect(original.getAttribute('download')).toBe('макет.png');
    await userEvent
      .setup()
      .click(within(preview).getByRole('button', { name: 'Закрыть предпросмотр' }));
    expect(screen.queryByRole('dialog', { name: 'макет.png' })).toBeNull();
    const download = screen.getByRole('link', { name: /требования\.pdf/ });
    expect(download.getAttribute('href')).toBe('/api/threads/thread-1/attachments/file-1/content');
    expect(download.hasAttribute('download')).toBe(true);
  });

  it('cleans up only this tab staged upload when switching threads', async () => {
    const secondThread = { ...thread, id: 'thread-2', name: 'Second task' };
    const fetchMock = installAuthenticatedApi((url, init) => {
      if (url.includes('/api/threads?')) return jsonResponse([thread, secondThread]);
      if (url === '/api/threads/thread-2') return jsonResponse({ data: secondThread, events: [] });
      if (url === '/api/threads/thread-1/turns' && init?.method === 'POST')
        return jsonResponse({ error: { message: 'turn rejected' } }, 500);
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);
    await screen.findAllByText('Frontend task');
    await waitFor(() => expect(FakeEventSource.instances.length).toBeGreaterThan(0));
    await user.upload(
      screen.getByLabelText('Выбрать вложения'),
      new File(['staged'], 'staged.txt', { type: 'text/plain' }),
    );
    await waitFor(() =>
      expect(
        screen.getByRole<HTMLButtonElement>('button', { name: 'Отправить сообщение' }).disabled,
      ).toBe(false),
    );
    await user.click(screen.getByRole('button', { name: 'Отправить сообщение' }));
    expect(await screen.findByText('turn rejected')).not.toBeNull();
    await user.click(screen.getByRole('button', { name: 'Открыть чат проекта Second task' }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/threads/thread-1/attachments/attachment-1',
        expect.objectContaining({ method: 'DELETE' }),
      ),
    );
  });

  it('opens a project archive and restores a chat', async () => {
    const archivedThread = { ...thread, id: 'thread-old', name: 'Старый чат', archived: true };
    const archivedEvent = {
      id: 41,
      threadId: archivedThread.id,
      turnId: 'turn-archived',
      kind: 'agent-message',
      phase: 'completed',
      payload: { text: 'Сохранённый ответ из архива' },
      createdAt: '2026-09-26T10:01:00.000Z',
    };
    const fetchMock = installAuthenticatedApi((url) => {
      if (url.includes('archived=true')) return jsonResponse([archivedThread]);
      if (url === '/api/threads/thread-old') {
        return jsonResponse({ data: archivedThread, events: [archivedEvent] });
      }
      if (url === '/api/threads/thread-old/unarchive') {
        return jsonResponse({ data: { ...archivedThread, archived: false } });
      }
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByLabelText('Меню проекта AI Chat Bot'));
    await user.click(screen.getByRole('menuitem', { name: 'Архивированные чаты' }));
    expect((await screen.findAllByText('Старый чат')).length).toBeGreaterThan(0);
    expect(await screen.findByText('Сохранённый ответ из архива')).not.toBeNull();
    expect(screen.getByLabelText<HTMLTextAreaElement>('Сообщение Codex').disabled).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Меню чата проекта Старый чат' }));
    await user.click(screen.getByRole('menuitem', { name: 'Восстановить чат' }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/threads/thread-old/unarchive',
        expect.objectContaining({ method: 'POST' }),
      ),
    );
  });

  it('archives the selected project, removes its recent chats and selects the next project', async () => {
    const secondProject = {
      ...project,
      id: '22222222-2222-4222-8222-222222222222',
      name: 'Второй проект',
      path: '/srv/projects/second',
    };
    const secondThread = {
      ...thread,
      id: 'thread-2',
      projectId: secondProject.id,
      name: 'Задача второго проекта',
      updatedAt: '2026-09-27T11:00:00.000Z',
    };
    let archived = false;
    const fetchMock = installAuthenticatedApi((url, init) => {
      if (url === '/api/projects?archived=false') {
        return jsonResponse(archived ? [secondProject] : [project, secondProject]);
      }
      if (url === `/api/projects/${project.id}/archive` && init?.method === 'POST') {
        archived = true;
        return jsonResponse({ data: { ...project, archived: true } });
      }
      if (url.includes('/api/threads?')) {
        return jsonResponse(
          url.includes(encodeURIComponent(secondProject.id)) ? [secondThread] : [thread],
        );
      }
      if (url === '/api/threads/thread-2') {
        return jsonResponse({ data: secondThread, events: [] });
      }
      if (url === '/api/threads/thread-2/subagents') return jsonResponse({ data: [] });
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);
    await screen.findAllByText('Frontend task');

    await user.click(screen.getByRole('button', { name: 'Меню проекта AI Chat Bot' }));
    await user.click(screen.getByRole('menuitem', { name: 'Архивировать проект' }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        `/api/projects/${project.id}/archive`,
        expect.objectContaining({ method: 'POST' }),
      ),
    );
    await screen.findAllByText('Задача второго проекта');
    expect(screen.queryByRole('button', { name: 'Меню проекта AI Chat Bot' })).toBeNull();
    expect(
      within(screen.getByRole('navigation', { name: 'Недавние чаты' })).queryByText(
        'Frontend task',
      ),
    ).toBeNull();
  });

  it('archives an unselected project without replacing the selected chat and filters recents', async () => {
    const secondProject = {
      ...project,
      id: '22222222-2222-4222-8222-222222222222',
      name: 'Старый проект',
      path: '/srv/projects/old',
    };
    const secondThread = {
      ...thread,
      id: 'thread-2',
      projectId: secondProject.id,
      name: 'Старая задача',
      updatedAt: '2026-09-27T11:00:00.000Z',
    };
    installAuthenticatedApi((url, init) => {
      if (url === '/api/projects?archived=false') return jsonResponse([project, secondProject]);
      if (url === `/api/projects/${secondProject.id}/archive` && init?.method === 'POST') {
        return jsonResponse({ data: { ...secondProject, archived: true } });
      }
      if (url.includes('/api/threads?')) {
        return jsonResponse(
          url.includes(encodeURIComponent(secondProject.id)) ? [secondThread] : [thread],
        );
      }
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);
    await screen.findAllByText('Старая задача');

    await user.click(screen.getByRole('button', { name: 'Меню проекта Старый проект' }));
    await user.click(screen.getByRole('menuitem', { name: 'Архивировать проект' }));

    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Меню проекта Старый проект' })).toBeNull(),
    );
    expect(screen.getByRole('heading', { name: 'Frontend task' })).not.toBeNull();
    expect(
      within(screen.getByRole('navigation', { name: 'Недавние чаты' })).queryByText(
        'Старая задача',
      ),
    ).toBeNull();
  });

  it('restores a project from the separate archive without loading its chats there', async () => {
    const archivedProject = {
      ...project,
      id: '33333333-3333-4333-8333-333333333333',
      name: 'Архивный проект',
      path: '/srv/projects/archived',
      archived: true,
    };
    let restored = false;
    const fetchMock = installAuthenticatedApi((url, init) => {
      if (url === '/api/projects?archived=true') return jsonResponse([archivedProject]);
      if (url === '/api/projects?archived=false') {
        return jsonResponse(
          restored ? [project, { ...archivedProject, archived: false }] : [project],
        );
      }
      if (url === `/api/projects/${archivedProject.id}/unarchive` && init?.method === 'POST') {
        restored = true;
        return jsonResponse({ data: { ...archivedProject, archived: false } });
      }
      if (url.includes('/api/threads?') && url.includes(encodeURIComponent(archivedProject.id))) {
        return jsonResponse([]);
      }
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);
    const trigger = await screen.findByRole('button', { name: 'Открыть архив проектов' });
    await user.click(trigger);

    const dialog = await screen.findByRole('dialog', { name: 'Архив проектов' });
    expect(within(dialog).getByText('Архивный проект')).not.toBeNull();
    expect(
      fetchMock.mock.calls.some(([input]) =>
        requestUrl(input).includes(`projectId=${encodeURIComponent(archivedProject.id)}`),
      ),
    ).toBe(false);
    await user.click(within(dialog).getByRole('button', { name: 'Восстановить' }));

    await waitFor(() => expect(within(dialog).queryByText('Архивный проект')).toBeNull());
    expect(screen.getByRole('button', { name: /^Архивный проект/ })).not.toBeNull();
    await user.click(within(dialog).getByRole('button', { name: 'Закрыть архив проектов' }));
    expect(screen.queryByRole('dialog', { name: 'Архив проектов' })).toBeNull();
    expect(document.activeElement).toBe(trigger);

    await user.click(screen.getByRole('button', { name: /^Архивный проект/ }));
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(([input]) =>
          requestUrl(input).includes(`projectId=${encodeURIComponent(archivedProject.id)}`),
        ),
      ).toBe(true),
    );
  });

  it('keeps a restored project when an older navigation refresh finishes later', async () => {
    const archivedProject = {
      ...project,
      id: '33333333-3333-4333-8333-333333333333',
      name: 'Архивный проект',
      path: '/srv/projects/archived',
      archived: true,
    };
    let restored = false;
    let delayNextActiveProjects = false;
    let resolveOldRefresh: ((response: Response) => void) | null = null;
    const fetchMock = installAuthenticatedApi((url, init) => {
      if (url === '/api/projects?archived=true') return jsonResponse([archivedProject]);
      if (url === '/api/projects?archived=false') {
        if (delayNextActiveProjects) {
          delayNextActiveProjects = false;
          return new Promise<Response>((resolve) => {
            resolveOldRefresh = resolve;
          });
        }
        return jsonResponse(
          restored ? [project, { ...archivedProject, archived: false }] : [project],
        );
      }
      if (url === `/api/projects/${archivedProject.id}/unarchive` && init?.method === 'POST') {
        restored = true;
        return jsonResponse({ data: { ...archivedProject, archived: false } });
      }
      if (url.includes('/api/threads?') && url.includes(encodeURIComponent(archivedProject.id))) {
        return jsonResponse([]);
      }
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);
    const trigger = await screen.findByRole('button', { name: 'Открыть архив проектов' });
    await user.click(trigger);
    const dialog = await screen.findByRole('dialog', { name: 'Архив проектов' });

    delayNextActiveProjects = true;
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => expect(resolveOldRefresh).not.toBeNull());

    await user.click(within(dialog).getByRole('button', { name: 'Восстановить' }));
    await waitFor(() => expect(within(dialog).queryByText('Архивный проект')).toBeNull());
    expect(screen.getByRole('button', { name: /^Архивный проект/ })).not.toBeNull();

    const activeProjectThreadReadsBeforeRelease = fetchMock.mock.calls.filter(([input]) =>
      requestUrl(input).includes(`projectId=${encodeURIComponent(project.id)}`),
    ).length;
    act(() => {
      resolveOldRefresh?.(jsonResponse([project]));
    });
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.filter(([input]) =>
          requestUrl(input).includes(`projectId=${encodeURIComponent(project.id)}`),
        ).length,
      ).toBeGreaterThan(activeProjectThreadReadsBeforeRelease),
    );
    expect(screen.getByRole('button', { name: /^Архивный проект/ })).not.toBeNull();
  });

  it('preserves a project when active work rejects archiving and shows bounded guidance', async () => {
    installAuthenticatedApi((url, init) => {
      if (url === `/api/projects/${project.id}/archive` && init?.method === 'POST') {
        return jsonResponse(
          { error: { code: 'PROJECT_HAS_ACTIVE_WORK', message: 'internal active work details' } },
          409,
        );
      }
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);
    await screen.findAllByText('Frontend task');

    await user.click(screen.getByRole('button', { name: 'Меню проекта AI Chat Bot' }));
    await user.click(screen.getByRole('menuitem', { name: 'Архивировать проект' }));

    expect(
      await screen.findByText(
        'В проекте есть выполняющиеся или ожидающие задачи. Дождитесь их завершения или остановите активные чаты, затем повторите архивирование.',
      ),
    ).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Меню проекта AI Chat Bot' })).not.toBeNull();
    expect((await screen.findAllByText('Frontend task')).length).toBeGreaterThan(0);
    expect(screen.queryByText('internal active work details')).toBeNull();
  });

  it('shows an empty archived-projects state and closes it with Escape', async () => {
    installAuthenticatedApi();
    const user = userEvent.setup();
    render(<App />);
    const trigger = await screen.findByRole('button', { name: 'Открыть архив проектов' });

    await user.click(trigger);
    const dialog = await screen.findByRole('dialog', { name: 'Архив проектов' });
    expect(within(dialog).getByText('Архив проектов пуст.')).not.toBeNull();
    await user.keyboard('{Escape}');

    expect(screen.queryByRole('dialog', { name: 'Архив проектов' })).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('archives the selected chat and clears its stale composer context', async () => {
    let archived = false;
    const fetchMock = installAuthenticatedApi((url, init) => {
      if (url === '/api/threads/thread-1/archive' && init?.method === 'POST') {
        archived = true;
        return jsonResponse({ data: { ...thread, archived: true } });
      }
      if (url.includes('/api/threads?')) return jsonResponse(archived ? [] : [thread]);
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);
    await screen.findAllByText('Frontend task');

    await user.click(screen.getByRole('button', { name: 'Меню недавнего чата Frontend task' }));
    await user.click(screen.getByRole('menuitem', { name: 'Архивировать чат' }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/threads/thread-1/archive',
        expect.objectContaining({ method: 'POST' }),
      ),
    );
    await waitFor(() =>
      expect(screen.getByLabelText<HTMLTextAreaElement>('Сообщение Codex').disabled).toBe(true),
    );
    expect(screen.queryByText('Frontend task')).toBeNull();
  });

  it('explains that a chat with queued tasks cannot be archived and preserves its draft', async () => {
    installAuthenticatedApi((url, init) => {
      if (url === '/api/threads/thread-1/archive' && init?.method === 'POST') {
        return jsonResponse(
          {
            error: {
              code: 'QUEUED_TURNS_PENDING',
              message: 'Request failed',
            },
          },
          409,
        );
      }
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);
    await screen.findAllByText('Frontend task');
    const composer = screen.getByLabelText<HTMLTextAreaElement>('Сообщение Codex');
    fireEvent.change(composer, { target: { value: 'Важный черновик' } });
    expect(composer.value).toBe('Важный черновик');

    await user.click(screen.getByRole('button', { name: 'Меню недавнего чата Frontend task' }));
    await user.click(screen.getByRole('menuitem', { name: 'Архивировать чат' }));

    expect(
      await screen.findByText(
        'В этом чате есть задачи в очереди. Дождитесь их запуска или завершения, затем архивируйте чат.',
      ),
    ).not.toBeNull();
    const preservedComposer = screen.getByLabelText<HTMLTextAreaElement>('Сообщение Codex');
    expect(preservedComposer.value).toBe('Важный черновик');
    expect(preservedComposer.disabled).toBe(false);
    expect((await screen.findAllByText('Frontend task')).length).toBeGreaterThan(0);
  });

  it.each(['INTERNAL_ERROR', 'APP_SERVER_REQUEST_FAILED', 'REQUEST_FAILED'])(
    'shows an unconfirmed-state fallback instead of a raw archive request failure for %s',
    async (code) => {
      installAuthenticatedApi((url, init) => {
        if (url === '/api/threads/thread-1/archive' && init?.method === 'POST') {
          return jsonResponse({ error: { code, message: 'Request failed' } }, 500);
        }
        return undefined;
      });
      const user = userEvent.setup();
      render(<App />);
      await screen.findAllByText('Frontend task');

      await user.click(screen.getByRole('button', { name: 'Меню недавнего чата Frontend task' }));
      await user.click(screen.getByRole('menuitem', { name: 'Архивировать чат' }));

      expect(
        await screen.findByText(
          'Не удалось подтвердить, что чат архивирован. Обновите страницу и проверьте состояние чата перед повторной попыткой.',
        ),
      ).not.toBeNull();
      expect(screen.queryByText('Request failed')).toBeNull();
    },
  );

  it('keeps an archived chat in place when Codex is unavailable during restore', async () => {
    const archivedThread = { ...thread, id: 'thread-old', name: 'Старый чат', archived: true };
    installAuthenticatedApi((url, init) => {
      if (url.includes('archived=true')) return jsonResponse([archivedThread]);
      if (url === '/api/threads/thread-old') {
        return jsonResponse({ data: archivedThread, events: [] });
      }
      if (url === '/api/threads/thread-old/unarchive' && init?.method === 'POST') {
        return jsonResponse(
          { error: { code: 'APP_SERVER_UNAVAILABLE', message: 'Request failed' } },
          503,
        );
      }
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByLabelText('Меню проекта AI Chat Bot'));
    await user.click(screen.getByRole('menuitem', { name: 'Архивированные чаты' }));
    await screen.findAllByText('Старый чат');
    await user.click(screen.getByRole('button', { name: 'Меню чата проекта Старый чат' }));
    await user.click(screen.getByRole('menuitem', { name: 'Восстановить чат' }));

    expect(
      await screen.findByText('Codex временно недоступен. Чат не восстановлен — повторите позже.'),
    ).not.toBeNull();
    expect((await screen.findAllByText('Старый чат')).length).toBeGreaterThan(0);
    expect(screen.getByLabelText<HTMLTextAreaElement>('Сообщение Codex').disabled).toBe(true);
  });

  it('hydrates an imported thread before streaming only newer events', async () => {
    const importedThread = {
      ...thread,
      id: 'thread-imported',
      name: 'Импортированный чат',
      preview: 'История с другого клиента',
    };
    const historyEvent = {
      id: 42,
      threadId: importedThread.id,
      turnId: 'turn-imported',
      kind: 'agent-message',
      phase: 'completed',
      payload: { text: 'История с сервера' },
      createdAt: '2026-09-27T09:01:00.000Z',
    };
    const liveEvent = {
      ...historyEvent,
      id: 85,
      payload: { text: 'Новый ответ из потока' },
      createdAt: '2026-09-27T09:02:00.000Z',
    };
    let resolveImportedHistory!: (response: Response) => void;
    const importedHistory = new Promise<Response>((resolve) => {
      resolveImportedHistory = resolve;
    });
    installAuthenticatedApi((url) => {
      if (url.includes('/api/threads?')) return jsonResponse([thread, importedThread]);
      if (url === '/api/threads/thread-imported/snapshot')
        return jsonResponse({ data: importedThread, events: [historyEvent], eventCursor: 42 });
      if (url === '/api/threads/thread-imported') {
        return importedHistory;
      }
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    await user.click(
      await screen.findByRole('button', { name: 'Открыть чат проекта Импортированный чат' }),
    );
    expect(await screen.findByText('История с сервера')).not.toBeNull();
    await waitFor(() =>
      expect(FakeEventSource.instances.at(-1)?.url).toBe(
        '/api/threads/thread-imported/events?after=42',
      ),
    );

    resolveImportedHistory(
      jsonResponse({ data: importedThread, events: [historyEvent], eventCursor: 84 }),
    );
    expect(await screen.findByText('История с сервера')).not.toBeNull();
    await waitFor(() =>
      expect(FakeEventSource.instances.at(-1)?.url).toBe(
        '/api/threads/thread-imported/events?after=84',
      ),
    );

    act(() => {
      FakeEventSource.instances.at(-1)?.emit(liveEvent);
    });

    expect(screen.getAllByText('История с сервера')).toHaveLength(1);
    expect(await screen.findByText('Новый ответ из потока')).not.toBeNull();
  });

  it('renames a chat and keeps the server result in navigation and the heading', async () => {
    const renamed = { ...thread, name: 'Проверка релиза' };
    const fetchMock = installAuthenticatedApi((url, init) => {
      if (url === '/api/threads/thread-1' && init?.method === 'PATCH') {
        return jsonResponse({ data: renamed });
      }
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);
    await screen.findAllByText('Frontend task');

    await user.click(screen.getByRole('button', { name: 'Открыть недавний чат Frontend task' }));
    await user.click(screen.getByRole('button', { name: 'Меню недавнего чата Frontend task' }));
    await user.click(screen.getByRole('menuitem', { name: 'Переименовать' }));
    const input = screen.getByRole('textbox', { name: 'Название' });
    await user.clear(input);
    await user.type(input, 'Проверка релиза');
    await user.click(screen.getByRole('button', { name: 'Сохранить' }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/threads/thread-1',
        expect.objectContaining({ method: 'PATCH' }),
      ),
    );
    expect((await screen.findAllByText('Проверка релиза')).length).toBeGreaterThan(1);
  });

  it('applies the first native Codex topic name from the server stream', async () => {
    installAuthenticatedApi();
    render(<App />);
    await screen.findAllByText('Frontend task');
    await waitFor(() => expect(FakeEventSource.instances.length).toBeGreaterThan(0));

    act(() => {
      FakeEventSource.instances.at(-1)?.emit({
        id: 8,
        threadId: 'thread-1',
        turnId: null,
        kind: 'thread',
        phase: 'state',
        payload: { threadId: 'thread-1', threadName: 'Безопасное обновление сервиса' },
        createdAt: '2026-09-27T10:05:00.000Z',
      });
    });

    expect((await screen.findAllByText('Безопасное обновление сервиса')).length).toBeGreaterThan(1);
  });

  it('refreshes server-owned navigation when another device changes it', async () => {
    let remoteName = 'Frontend task';
    installAuthenticatedApi((url) => {
      if (url.includes('/api/threads?')) return jsonResponse([{ ...thread, name: remoteName }]);
      return undefined;
    });
    render(<App />);
    await screen.findAllByText('Frontend task');

    remoteName = 'Изменено с телефона';
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    expect((await screen.findAllByText('Изменено с телефона')).length).toBeGreaterThan(0);
  });

  it('leaves a project archived on another device and closes its stale chat context', async () => {
    const secondProject = {
      ...project,
      id: '22222222-2222-4222-8222-222222222222',
      name: 'Второй проект',
      path: '/srv/projects/second',
    };
    const secondThread = {
      ...thread,
      id: 'thread-2',
      projectId: secondProject.id,
      name: 'Задача второго проекта',
      updatedAt: '2026-09-27T11:00:00.000Z',
    };
    let remotelyArchived = false;
    installAuthenticatedApi((url) => {
      if (url === '/api/projects?archived=false') {
        return jsonResponse(remotelyArchived ? [secondProject] : [project, secondProject]);
      }
      if (url.includes('/api/threads?')) {
        return jsonResponse(
          url.includes(encodeURIComponent(secondProject.id)) ? [secondThread] : [thread],
        );
      }
      if (url === '/api/threads/thread-2') {
        return jsonResponse({ data: secondThread, events: [] });
      }
      if (url === '/api/threads/thread-2/subagents') return jsonResponse({ data: [] });
      return undefined;
    });
    render(<App />);
    await screen.findAllByText('Frontend task');
    await waitFor(() => expect(FakeEventSource.instances.length).toBeGreaterThan(0));
    const archivedThreadStream = FakeEventSource.instances.at(-1);
    fireEvent.change(screen.getByLabelText('Сообщение Codex'), {
      target: { value: 'Черновик старого проекта' },
    });

    remotelyArchived = true;
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    expect(await screen.findByRole('heading', { name: 'Задача второго проекта' })).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Меню проекта AI Chat Bot' })).toBeNull();
    expect(screen.getByLabelText<HTMLTextAreaElement>('Сообщение Codex').value).toBe('');
    await waitFor(() => expect(archivedThreadStream?.close).toHaveBeenCalled());
  });

  it('ignores a delayed thread response from a project after it is archived', async () => {
    const secondProject = {
      ...project,
      id: '22222222-2222-4222-8222-222222222222',
      name: 'Второй проект',
      path: '/srv/projects/second',
    };
    const secondThread = {
      ...thread,
      id: 'thread-2',
      projectId: secondProject.id,
      name: 'Задача второго проекта',
      updatedAt: '2026-09-27T11:00:00.000Z',
    };
    const delayedResolvers: Array<(response: Response) => void> = [];
    let archived = false;
    installAuthenticatedApi((url, init) => {
      if (url === '/api/navigation')
        return jsonResponse({
          data: {
            projects: archived ? [secondProject] : [project, secondProject],
            threads: archived ? [secondThread] : [thread, secondThread],
          },
        });
      if (url === '/api/projects?archived=false') {
        return jsonResponse(archived ? [secondProject] : [project, secondProject]);
      }
      if (url === `/api/projects/${project.id}/archive` && init?.method === 'POST') {
        archived = true;
        return jsonResponse({ data: { ...project, archived: true } });
      }
      if (url.includes('/api/threads?') && url.includes(encodeURIComponent(project.id))) {
        return new Promise<Response>((resolve) => delayedResolvers.push(resolve));
      }
      if (url.includes('/api/threads?') && url.includes(encodeURIComponent(secondProject.id))) {
        return jsonResponse([secondThread]);
      }
      if (url === '/api/threads/thread-2') {
        return jsonResponse({ data: secondThread, events: [] });
      }
      if (url === '/api/threads/thread-2/subagents') return jsonResponse({ data: [] });
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole('button', { name: 'Меню проекта AI Chat Bot' });

    await user.click(screen.getByRole('button', { name: 'Меню проекта AI Chat Bot' }));
    await user.click(screen.getByRole('menuitem', { name: 'Архивировать проект' }));
    expect(await screen.findByRole('heading', { name: 'Задача второго проекта' })).not.toBeNull();

    act(() => {
      for (const resolve of delayedResolvers) resolve(jsonResponse([thread]));
    });
    await waitFor(() => expect(screen.queryByText('Frontend task')).toBeNull());
    expect(screen.getByRole('heading', { name: 'Задача второго проекта' })).not.toBeNull();
  });

  it('resolves an approval and removes it after the completion event', async () => {
    const fetchMock = installAuthenticatedApi();
    const user = userEvent.setup();
    render(<App />);
    await screen.findAllByText('Frontend task');
    await waitFor(() => expect(FakeEventSource.instances.length).toBeGreaterThan(0));
    const source = FakeEventSource.instances.at(-1);
    act(() => {
      source?.emit({
        id: 3,
        threadId: 'thread-1',
        turnId: 'turn-approval',
        kind: 'approval',
        phase: 'started',
        payload: {
          id: '22222222-2222-4222-8222-222222222222',
          summary: 'Разрешить запуск тестов?',
          method: 'item/commandExecution/requestApproval',
        },
        createdAt: '2026-09-27T10:02:00.000Z',
      });
    });

    await user.click(await screen.findByRole('button', { name: 'Разрешить' }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/approvals/22222222-2222-4222-8222-222222222222/resolve',
        expect.objectContaining({ method: 'POST' }),
      ),
    );
    act(() => {
      source?.emit({
        id: 4,
        threadId: 'thread-1',
        turnId: 'turn-approval',
        kind: 'approval',
        phase: 'completed',
        payload: { id: '22222222-2222-4222-8222-222222222222' },
        createdAt: '2026-09-27T10:03:00.000Z',
      });
    });
    await waitFor(() => expect(screen.queryByText('Разрешить запуск тестов?')).toBeNull());
  });

  it('keeps a server-reported pending interaction actionable beyond the retained event tail', async () => {
    const approvalId = '22222222-2222-4222-8222-222222222222';
    const pendingApproval = {
      id: 1,
      threadId: 'thread-1',
      turnId: 'turn-approval',
      kind: 'approval' as const,
      phase: 'started' as const,
      payload: {
        id: approvalId,
        summary: 'Разрешить долгую проверку?',
        method: 'item/commandExecution/requestApproval',
      },
      createdAt: '2026-10-11T10:00:00.000Z',
    };
    const laterEvents = Array.from({ length: 130 }, (_, index) => ({
      id: index + 2,
      threadId: 'thread-1',
      turnId: 'turn-long',
      kind: 'usage' as const,
      phase: 'state' as const,
      payload: { totalTokens: index + 1 },
      createdAt: '2026-10-11T10:01:00.000Z',
    }));
    installAuthenticatedApi((url) => {
      if (url === '/api/threads/thread-1')
        return jsonResponse({
          data: thread,
          events: laterEvents,
          eventCursor: 131,
          pendingInteractionEvents: [pendingApproval],
          pendingInteractionsTruncated: true,
        });
      return undefined;
    });
    render(<App />);

    expect(await screen.findByText('Разрешить долгую проверку?')).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Разрешить' })).not.toBeNull();
    expect(
      screen.getByText('Показана только часть ожидающих действий; список ограничен сервером'),
    ).not.toBeNull();
    await waitFor(() => expect(FakeEventSource.instances.length).toBeGreaterThan(0));
    act(() => {
      FakeEventSource.instances.at(-1)?.emit({
        id: 132,
        threadId: 'thread-1',
        turnId: 'turn-approval',
        kind: 'approval',
        phase: 'completed',
        payload: { id: approvalId },
        createdAt: '2026-10-11T10:02:00.000Z',
      });
    });
    await waitFor(() => expect(screen.queryByText('Разрешить долгую проверку?')).toBeNull());
  });

  it('answers user-input questions by keyboard without echoing a secret', async () => {
    const fetchMock = installAuthenticatedApi();
    const user = userEvent.setup();
    render(<App />);
    await screen.findAllByText('Frontend task');
    await waitFor(() => expect(FakeEventSource.instances.length).toBeGreaterThan(0));
    act(() => {
      FakeEventSource.instances.at(-1)?.emit({
        id: 51,
        threadId: 'thread-1',
        turnId: 'turn-input',
        kind: 'user-input',
        phase: 'started',
        payload: {
          request: {
            id: 'input-request-1',
            method: 'item/tool/requestUserInput',
            itemId: 'item-input',
            isBlocking: true,
            status: 'pending',
            questions: [
              {
                id: 'mode',
                header: 'Режим',
                question: 'Какой режим использовать?',
                options: [{ label: 'Быстрый', description: 'Минимальная проверка' }],
                isOther: true,
                isSecret: false,
              },
              {
                id: 'token',
                header: 'Секрет',
                question: 'Введите временный токен',
                options: null,
                isOther: false,
                isSecret: true,
              },
            ],
          },
        },
        createdAt: '2026-09-27T10:04:00.000Z',
      });
    });

    await user.click(await screen.findByRole('radio', { name: 'Другое' }));
    const other = screen.getByLabelText<HTMLInputElement>('Режим: ответ');
    expect(other.maxLength).toBe(8_000);
    await user.type(other, 'Тщательный');
    const secret = screen.getByLabelText<HTMLInputElement>('Секрет: ответ');
    expect(secret.type).toBe('password');
    expect(secret.maxLength).toBe(8_000);
    await user.type(secret, 'private-token');
    await user.keyboard('{Enter}');

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/user-input-requests/input-request-1/resolve',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            answers: {
              mode: { answers: ['Тщательный'] },
              token: { answers: ['private-token'] },
            },
          }),
        }),
      ),
    );
    await waitFor(() => expect(screen.queryByLabelText('Вопросы Codex')).toBeNull());
    expect(screen.queryByDisplayValue('private-token')).toBeNull();
    expect(screen.queryByText('private-token')).toBeNull();
  });

  it('shows permission details, grants only for one turn, and removes completed cards', async () => {
    const fetchMock = installAuthenticatedApi();
    const user = userEvent.setup();
    render(<App />);
    await screen.findAllByText('Frontend task');
    await waitFor(() => expect(FakeEventSource.instances.length).toBeGreaterThan(0));
    const source = FakeEventSource.instances.at(-1);
    const permissionEvent = {
      id: 52,
      threadId: 'thread-1',
      turnId: 'turn-permission',
      kind: 'permission-approval',
      phase: 'started',
      payload: {
        request: {
          id: 'permission-request-1',
          method: 'item/permissions/requestApproval',
          itemId: 'item-permission',
          cwd: '/srv/projects/ai-chat-bot',
          reason: 'Установить зависимости',
          permissions: {
            fileSystem: { read: ['/srv/projects/ai-chat-bot'], write: ['/tmp/build'] },
            network: { enabled: true },
          },
          status: 'pending',
        },
      },
      createdAt: '2026-09-27T10:05:00.000Z',
    };
    act(() => source?.emit(permissionEvent));

    expect(await screen.findByText('Установить зависимости')).not.toBeNull();
    expect(screen.getByText('Файловая система')).not.toBeNull();
    expect(screen.getByText('Сеть')).not.toBeNull();
    expect(screen.queryByRole('button', { name: /сессию/i })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Разрешить один раз' }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/permission-requests/permission-request-1/resolve',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ decision: 'grant', scope: 'turn' }),
        }),
      ),
    );
    await waitFor(() => expect(screen.queryByLabelText('Запрос дополнительных прав')).toBeNull());

    act(() => {
      source?.emit({
        ...permissionEvent,
        id: 53,
        payload: {
          request: {
            ...permissionEvent.payload.request,
            id: 'permission-request-2',
          },
        },
      });
    });
    expect(await screen.findByLabelText('Запрос дополнительных прав')).not.toBeNull();
    await user.click(screen.getByRole('button', { name: 'Отклонить' }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/permission-requests/permission-request-2/resolve',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ decision: 'deny', scope: 'turn' }),
        }),
      ),
    );

    act(() => {
      source?.emit({
        ...permissionEvent,
        id: 54,
        payload: {
          request: {
            ...permissionEvent.payload.request,
            id: 'permission-request-3',
          },
        },
      });
    });
    expect(await screen.findByLabelText('Запрос дополнительных прав')).not.toBeNull();
    act(() => {
      source?.emit({
        id: 55,
        threadId: 'thread-1',
        turnId: 'turn-permission',
        kind: 'permission-approval',
        phase: 'completed',
        payload: { request: { id: 'permission-request-3', status: 'cancelled' } },
        createdAt: '2026-09-27T10:06:00.000Z',
      });
    });
    await waitFor(() => expect(screen.queryByLabelText('Запрос дополнительных прав')).toBeNull());
  });

  it('opens focused status and the Skills settings tab through slash commands', async () => {
    installAuthenticatedApi((url) => {
      if (!url.startsWith('/api/system/capabilities')) return undefined;
      return jsonResponse({ ...capabilities, warnings: ['Codex работает с ограничениями.'] });
    });
    const user = userEvent.setup();
    render(<App />);

    const composer = await screen.findByLabelText('Сообщение Codex');
    await waitFor(() => expect(FakeEventSource.instances.length).toBeGreaterThan(0));
    await user.type(composer, '/sta');
    expect(screen.getByRole('listbox', { name: 'Команды Codex' })).not.toBeNull();
    await user.click(screen.getByRole('option', { name: /\/status/ }));
    await user.click(composer);
    await user.keyboard('{Enter}');

    expect(await screen.findByRole('complementary', { name: 'Статус Codex' })).not.toBeNull();
    expect(screen.getByText('27% использовано · 300 мин.')).not.toBeNull();
    expect(screen.getByText((content) => content.replace(/\s/g, '') === '123456')).not.toBeNull();
    expect(screen.getByRole('heading', { name: 'Скорость ответа' })).not.toBeNull();
    expect(screen.getByText('60 ток/с')).not.toBeNull();
    expect(screen.getByText('55,5 ток/с')).not.toBeNull();
    expect(screen.getByText('Codex работает с ограничениями.')).not.toBeNull();
    expect(screen.queryByText('/srv/projects/ai-chat-bot/AGENTS.md')).toBeNull();
    expect(screen.queryByText('multi-agent-orchestrator')).toBeNull();
    expect(screen.queryByText('Обновление Codex')).toBeNull();
    expect(screen.queryByText('Ресурсы задач Codex')).toBeNull();

    const profile = screen.getByRole('button', { name: /Меню профиля/ });
    await user.click(profile);
    await user.click(screen.getByRole('button', { name: 'Настройки' }));
    expect(screen.queryByRole('complementary', { name: 'Статус Codex' })).toBeNull();
    const accountTab = screen.getByRole('tab', { name: 'Аккаунт' });
    expect(document.activeElement).toBe(accountTab);
    await user.keyboard('{ArrowRight}');
    const updatesTab = screen.getByRole('tab', { name: 'Обновления' });
    expect(updatesTab.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(updatesTab);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Настройки' })).toBeNull();
    expect(document.activeElement).toBe(profile);

    await user.type(composer, '/skills');
    await user.keyboard('{Enter}');
    const settings = await screen.findByRole('dialog', { name: 'Настройки' });
    expect(
      within(settings)
        .getByRole('tab', { name: 'Skills и инструкции' })
        .getAttribute('aria-selected'),
    ).toBe('true');
    expect(within(settings).getByText('/srv/projects/ai-chat-bot/AGENTS.md')).not.toBeNull();
    expect(within(settings).getByText('multi-agent-orchestrator')).not.toBeNull();
    await user.keyboard('{Escape}');
    expect(document.activeElement).toBe(composer);
  });

  it('inserts enabled skills from the dollar palette and settings without sending', async () => {
    const fetchMock = installAuthenticatedApi();
    const user = userEvent.setup();
    render(<App />);
    const composer = await screen.findByLabelText<HTMLTextAreaElement>('Сообщение Codex');

    fireEvent.change(composer, { target: { value: '$multi' } });
    const palette = screen.getByRole('listbox', { name: 'Skills Codex' });
    await user.click(
      await within(palette).findByRole('option', { name: /multi-agent-orchestrator/ }),
    );
    expect(composer.value).toBe('$multi-agent-orchestrator ');
    expect(
      fetchMock.mock.calls.some(([input]) => requestUrl(input) === '/api/threads/thread-1/turns'),
    ).toBe(false);

    await user.clear(composer);
    const settings = await openSettings(user, 'Skills и инструкции');
    await user.click(within(settings).getByRole('button', { name: 'Использовать' }));
    expect(screen.queryByRole('dialog', { name: 'Настройки' })).toBeNull();
    expect(composer.value).toBe('$multi-agent-orchestrator ');
    expect(document.activeElement).toBe(composer);
  });

  it('saves the account-wide automatic rate-limit reset without optimistic UI state', async () => {
    let resolveUpdate: ((response: Response) => void) | undefined;
    const updateResponse = new Promise<Response>((resolve) => {
      resolveUpdate = resolve;
    });
    const fetchMock = installAuthenticatedApi((url, init) => {
      if (url === '/api/system/rate-limit-reset' && init?.method === 'PUT') {
        return updateResponse;
      }
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    const diagnostics = await openSettings(user, 'Ресурсы');
    const checkbox = within(diagnostics).getByRole('checkbox', {
      name: 'Автоматически использовать сохранённый сброс, когда лимит Codex остановит задачу',
    });
    expect((checkbox as HTMLInputElement).checked).toBe(false);
    expect((checkbox as HTMLInputElement).disabled).toBe(false);
    expect(within(diagnostics).getByText('Доступно сохранённых сбросов: 2')).not.toBeNull();
    expect(
      within(diagnostics).getByText(
        'Сброс будет потрачен только после подтверждённой остановки из-за лимита. Он действует на весь аккаунт, сбрасывает подходящие окна и может изменить дату следующего недельного сброса.',
      ),
    ).not.toBeNull();

    await user.click(checkbox);
    expect((checkbox as HTMLInputElement).checked).toBe(false);
    expect((checkbox as HTMLInputElement).disabled).toBe(true);
    expect(within(diagnostics).getByText('Сохраняем настройку…')).not.toBeNull();
    const updateCall = fetchMock.mock.calls.find(
      ([input]) => requestUrl(input) === '/api/system/rate-limit-reset',
    );
    expect(updateCall?.[1]).toEqual(
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({
          enabled: true,
          expectedVersion: 1,
          accountBinding: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        }),
      }),
    );
    expect(new Headers(updateCall?.[1]?.headers).get('X-CSRF-Token')).toBe('csrf-token');

    resolveUpdate?.(
      jsonResponse({
        data: {
          ...capabilities.rateLimitReset,
          enabled: true,
          availableCount: 1,
          version: 2,
          updatedAt: '2026-10-08T10:01:00.000Z',
          lastOutcome: 'reset',
          lastOutcomeAt: '2026-10-08T10:01:00.000Z',
          resumedTaskCount: 3,
        },
      }),
    );
    await waitFor(() => expect((checkbox as HTMLInputElement).checked).toBe(true));
    expect((checkbox as HTMLInputElement).disabled).toBe(false);
    expect(within(diagnostics).getByText('Доступно сохранённых сбросов: 1')).not.toBeNull();
    expect(within(diagnostics).getByText('Сброс применён · продолжено задач: 3')).not.toBeNull();
  });

  it('keeps zero-credit automation available and exposes a safe failure state', async () => {
    installAuthenticatedApi((url) => {
      if (!url.startsWith('/api/system/capabilities')) return undefined;
      return jsonResponse({
        ...capabilities,
        rateLimitReset: {
          ...capabilities.rateLimitReset,
          availableCount: 0,
          state: 'failed',
          lastOutcome: 'failed',
          message: 'internal detail must not replace safe copy',
        },
      });
    });
    const user = userEvent.setup();
    render(<App />);

    await openSettings(user, 'Ресурсы');
    const checkbox = screen.getByRole('checkbox', {
      name: 'Автоматически использовать сохранённый сброс, когда лимит Codex остановит задачу',
    });
    expect((checkbox as HTMLInputElement).disabled).toBe(false);
    expect(screen.getByText('Сохранённых сбросов нет')).not.toBeNull();
    expect(screen.getByRole('alert').textContent).toBe(
      'Не удалось применить сброс — задачи остаются в ожидании.',
    );
  });

  it('disables automatic reset when the account does not support it', async () => {
    installAuthenticatedApi((url) => {
      if (!url.startsWith('/api/system/capabilities')) return undefined;
      return jsonResponse({
        ...capabilities,
        rateLimitReset: {
          ...capabilities.rateLimitReset,
          supported: false,
          availableCount: null,
        },
      });
    });
    const user = userEvent.setup();
    render(<App />);

    await openSettings(user, 'Ресурсы');
    expect(
      screen.getByRole<HTMLInputElement>('checkbox', {
        name: 'Автоматически использовать сохранённый сброс, когда лимит Codex остановит задачу',
      }).disabled,
    ).toBe(true);
    expect(screen.getByText('Количество сбросов временно недоступно')).not.toBeNull();
    expect(
      screen.getByText(
        'Автоматический сброс доступен только для поддерживаемого аккаунта ChatGPT.',
      ),
    ).not.toBeNull();
  });

  it('separates current-chat estimates from account usage across local calendar periods', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 9, 3, 12, 0, 0));
    try {
      const dailyUsageBuckets = Array.from({ length: 30 }, (_, index) => {
        const date = new Date(2026, 9, 3 - index, 12, 0, 0);
        const year = date.getFullYear();
        const month = String(date.getMonth() + 1).padStart(2, '0');
        const day = String(date.getDate()).padStart(2, '0');
        return { startDate: `${year}-${month}-${day}`, tokens: index + 1 };
      });
      const scopedCapabilities = {
        ...capabilities,
        usage: {
          summary: {
            ...capabilities.usage.summary,
            peakDailyTokens: 30,
          },
          dailyUsageBuckets,
        },
        threadUsage: {
          threadId: thread.id,
          estimated: true as const,
          inputTokens: 1000,
          cachedInputTokens: 400,
          netNewInputTokens: 600,
          outputTokens: 250,
          totalTokens: 1250,
        },
      };
      const fetchMock = installAuthenticatedApi((url) => {
        if (url === '/api/system/capabilities?threadId=thread-1') {
          return jsonResponse(scopedCapabilities);
        }
        return undefined;
      });
      const user = userEvent.setup();
      render(<App />);

      await screen.findByRole('button', { name: 'Открыть недавний чат Frontend task' });
      await user.click(await screen.findByRole('button', { name: 'Статус' }));

      const threadSection = screen.getByRole('heading', { name: 'Текущий чат' }).closest('section');
      if (!threadSection) throw new Error('Current chat usage section not found');
      const threadUsage = within(threadSection);
      expect(threadUsage.getByText('Frontend task')).not.toBeNull();
      expect(threadUsage.getByText('Входные')).not.toBeNull();
      expect(threadUsage.getByText('Кешированные входные')).not.toBeNull();
      expect(threadUsage.getByText('Новые входные')).not.toBeNull();
      expect(threadUsage.getByText('Выходные')).not.toBeNull();
      expect(threadUsage.getByText('Всего')).not.toBeNull();
      expect(threadSection.textContent?.replace(/\s/g, '')).toContain('1000');
      expect(threadSection.textContent?.replace(/\s/g, '')).toContain('1250');
      expect(threadSection.textContent).toContain('Оценка Codex');
      expect(threadSection.textContent).toContain('Reasoning-токены');

      const accountSection = screen
        .getByRole('heading', { name: 'Весь аккаунт Codex' })
        .closest('section');
      if (!accountSection) throw new Error('Account usage section not found');
      const accountUsage = within(accountSection);
      expect(accountUsage.getByText('Сегодня')).not.toBeNull();
      expect(accountUsage.getByText('Последние 7 дней')).not.toBeNull();
      expect(accountUsage.getByText('Последние 30 дней')).not.toBeNull();
      expect(accountUsage.getByText('За всё доступное время')).not.toBeNull();
      const normalizedAccountText = accountSection.textContent?.replace(/\s/g, '');
      expect(normalizedAccountText).toContain('Сегодня1');
      expect(normalizedAccountText).toContain('Последние7дней28');
      expect(normalizedAccountText).toContain('Последние30дней465');
      expect(normalizedAccountText).toContain('Завсёдоступноевремя123456');
      expect(accountSection.textContent).toMatch(/Пиковый день[\s\S]*30[\s\S]*2026/);
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/system/capabilities?threadId=thread-1',
        expect.objectContaining({ credentials: 'same-origin' }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows unavailable usage explicitly instead of inventing zero values', async () => {
    installAuthenticatedApi((url) => {
      if (url !== '/api/system/capabilities?threadId=thread-1') return undefined;
      return jsonResponse({
        ...capabilities,
        threadUsage: null,
        usage: {
          summary: {
            lifetimeTokens: null,
            currentStreakDays: null,
            longestStreakDays: null,
            peakDailyTokens: null,
            longestRunningTurnSec: null,
          },
          dailyUsageBuckets: null,
        },
      });
    });
    const user = userEvent.setup();
    render(<App />);

    await screen.findByRole('button', { name: 'Открыть недавний чат Frontend task' });
    await user.click(await screen.findByRole('button', { name: 'Статус' }));

    const threadSection = screen.getByRole('heading', { name: 'Текущий чат' }).closest('section');
    const accountSection = screen
      .getByRole('heading', { name: 'Весь аккаунт Codex' })
      .closest('section');
    expect(threadSection?.textContent).toContain('Статистика этого чата пока недоступна.');
    expect(accountSection?.querySelectorAll('dd')).toHaveLength(6);
    for (const value of accountSection?.querySelectorAll('dd') ?? []) {
      expect(value.textContent).toBe('нет данных');
    }
  });

  it('does not treat missing calendar days as zero usage', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 9, 3, 12, 0, 0));
    try {
      const partialBuckets = Array.from({ length: 29 }, (_, index) => {
        const offset = index === 0 ? 0 : index + 1;
        const bucketDate = new Date(2026, 9, 3 - offset, 12, 0, 0);
        return {
          startDate: `${bucketDate.getFullYear()}-${String(bucketDate.getMonth() + 1).padStart(2, '0')}-${String(bucketDate.getDate()).padStart(2, '0')}`,
          tokens: offset + 1,
        };
      });
      installAuthenticatedApi((url) => {
        if (url !== '/api/system/capabilities?threadId=thread-1') return undefined;
        return jsonResponse({
          ...capabilities,
          usage: { ...capabilities.usage, dailyUsageBuckets: partialBuckets },
          threadUsage: null,
        });
      });
      const user = userEvent.setup();
      render(<App />);

      await screen.findByRole('button', { name: 'Открыть недавний чат Frontend task' });
      await user.click(await screen.findByRole('button', { name: 'Статус' }));

      const accountSection = screen
        .getByRole('heading', { name: 'Весь аккаунт Codex' })
        .closest('section');
      if (!accountSection) throw new Error('Account usage section not found');
      const values = Array.from(
        accountSection.querySelectorAll('dd'),
        (value) => value.textContent,
      );
      expect(values[0]).toBe('1');
      expect(values[1]).toBe('нет данных');
      expect(values[2]).toBe('нет данных');
      expect(values[3]?.replace(/\s/g, '')).toBe('123456');
    } finally {
      vi.useRealTimers();
    }
  });

  it('refreshes an open Status for the selected chat and ignores the stale prior response', async () => {
    const secondThread = { ...thread, id: 'thread-2', name: 'Second task' };
    let resolveFirstUsage!: (response: Response) => void;
    const firstUsage = new Promise<Response>((resolve) => {
      resolveFirstUsage = resolve;
    });
    installAuthenticatedApi((url) => {
      if (url.includes('/api/threads?')) return jsonResponse([thread, secondThread]);
      if (url === '/api/threads/thread-2') return jsonResponse({ data: secondThread, events: [] });
      if (url === '/api/threads/thread-2/subagents') return jsonResponse({ data: [] });
      if (url === '/api/system/capabilities?threadId=thread-1') return firstUsage;
      if (url === '/api/system/capabilities?threadId=thread-2') {
        return jsonResponse({
          ...capabilities,
          threadUsage: {
            threadId: 'thread-2',
            estimated: true,
            inputTokens: 2_000,
            cachedInputTokens: 1_000,
            netNewInputTokens: 1_000,
            outputTokens: 222,
            totalTokens: 2_222,
          },
        });
      }
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    await screen.findByRole('button', { name: 'Открыть чат проекта Second task' });
    await user.click(await screen.findByRole('button', { name: 'Статус' }));
    await user.click(screen.getByRole('button', { name: 'Открыть чат проекта Second task' }));

    const status = await screen.findByRole('complementary', { name: 'Статус Codex' });
    await within(status).findByText('2 222', { exact: true });
    expect(within(status).getByText('Second task', { exact: true })).not.toBeNull();

    await act(async () => {
      resolveFirstUsage(
        jsonResponse({
          ...capabilities,
          threadUsage: {
            threadId: 'thread-1',
            estimated: true,
            inputTokens: 1_000,
            cachedInputTokens: 500,
            netNewInputTokens: 500,
            outputTokens: 111,
            totalTokens: 1_111,
          },
        }),
      );
      await Promise.resolve();
    });
    expect(within(status).queryByText('1 111', { exact: true })).toBeNull();
    expect(within(status).getByText('2 222', { exact: true })).not.toBeNull();
  });

  it('shows a refresh state instead of claiming that performance is unavailable', async () => {
    let resolveScopedCapability!: (response: Response) => void;
    const scopedCapability = new Promise<Response>((resolve) => {
      resolveScopedCapability = resolve;
    });
    installAuthenticatedApi((url) => {
      if (url === '/api/system/capabilities')
        return jsonResponse({ ...capabilities, threadPerformance: null });
      if (url === '/api/system/capabilities?threadId=thread-1') return scopedCapability;
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    await screen.findByRole('button', { name: 'Открыть недавний чат Frontend task' });
    await user.click(await screen.findByRole('button', { name: 'Статус' }));

    const status = await screen.findByRole('complementary', { name: 'Статус Codex' });
    expect(within(status).getByText('Обновляем замер завершённых задач…')).not.toBeNull();
    expect(
      within(status).queryByText('Замеров успешных задач после обновления пока нет.'),
    ).toBeNull();

    await act(async () => {
      resolveScopedCapability(
        jsonResponse({
          ...capabilities,
          threadPerformance: {
            threadId: thread.id,
            last: null,
            recent: {
              sampleSize: 0,
              medianGenerationTokensPerSecond: null,
              medianTimeToFirstOutputMs: null,
            },
          },
        }),
      );
      await Promise.resolve();
    });
    expect(
      await within(status).findByText('Замеров успешных задач после обновления пока нет.'),
    ).not.toBeNull();
  });

  it('reports a failed scoped performance refresh instead of claiming there are no samples', async () => {
    installAuthenticatedApi((url) => {
      if (url === '/api/system/capabilities')
        return jsonResponse({ ...capabilities, threadPerformance: null });
      if (url === '/api/system/capabilities?threadId=thread-1')
        return jsonResponse({ error: 'temporarily unavailable' }, 503);
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    await screen.findByRole('button', { name: 'Открыть недавний чат Frontend task' });
    await user.click(await screen.findByRole('button', { name: 'Статус' }));

    const status = await screen.findByRole('complementary', { name: 'Статус Codex' });
    expect(
      await within(status).findByText(
        'Не удалось обновить замер этого чата. Повторите попытку позже.',
      ),
    ).not.toBeNull();
    expect(
      within(status).queryByText('Замеров успешных задач после обновления пока нет.'),
    ).toBeNull();
    expect(within(status).getByText('Выборка этого чата не загружена.')).not.toBeNull();
  });

  it('refreshes performance when the selected turn completes while Status is open', async () => {
    let scopedReads = 0;
    const emptyPerformance = {
      threadId: thread.id,
      last: null,
      recent: {
        sampleSize: 0,
        medianGenerationTokensPerSecond: null,
        medianTimeToFirstOutputMs: null,
      },
    };
    installAuthenticatedApi((url) => {
      if (url === '/api/system/capabilities')
        return jsonResponse({ ...capabilities, threadPerformance: null });
      if (url === '/api/system/capabilities?threadId=thread-1') {
        scopedReads += 1;
        return jsonResponse({
          ...capabilities,
          threadPerformance: scopedReads === 1 ? emptyPerformance : capabilities.threadPerformance,
        });
      }
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    await screen.findByRole('button', { name: 'Открыть недавний чат Frontend task' });
    await user.click(await screen.findByRole('button', { name: 'Статус' }));
    const status = await screen.findByRole('complementary', { name: 'Статус Codex' });
    expect(
      await within(status).findByText('Замеров успешных задач после обновления пока нет.'),
    ).not.toBeNull();

    const source = FakeEventSource.instances.at(-1);
    act(() => {
      source?.emit({
        id: 73,
        threadId: thread.id,
        turnId: 'turn-performance-new',
        kind: 'turn',
        phase: 'completed',
        payload: { status: 'completed' },
        createdAt: '2026-10-09T10:30:00.000Z',
      });
    });

    await within(status).findByText('60 ток/с');
    expect(scopedReads).toBeGreaterThanOrEqual(2);
  });

  it('starts a prepared Codex update and refreshes its version after completion', async () => {
    let updateReads = 0;
    let capabilityReads = 0;
    let modelReads = 0;
    const readyUpdate = {
      state: 'ready' as const,
      currentVersion: 'codex-cli 1.2.3',
      availableVersion: 'codex-cli 1.2.4',
      candidateReleaseId: 'release-124',
      lastResult: null,
    };
    const completedUpdate = {
      state: 'current' as const,
      currentVersion: 'codex-cli 1.2.4',
      availableVersion: null,
      candidateReleaseId: null,
      lastResult: {
        status: 'succeeded' as const,
        message: 'Codex updated',
        completedAt: '2026-10-01T10:00:00.000Z',
      },
    };
    const fetchMock = installAuthenticatedApi((url, init) => {
      if (url === '/api/models') {
        modelReads += 1;
        return jsonResponse(
          modelReads > 1
            ? [
                ...models,
                {
                  id: 'gpt-new',
                  displayName: 'GPT New',
                  isDefault: false,
                  defaultReasoningEffort: 'medium',
                  supportedReasoningEfforts: [
                    { reasoningEffort: 'medium', description: 'Balanced' },
                  ],
                },
              ]
            : models,
        );
      }
      if (url.startsWith('/api/system/capabilities')) {
        capabilityReads += 1;
        return jsonResponse({
          ...capabilities,
          codexVersion: capabilityReads > 1 ? '1.2.4' : '1.2.3',
        });
      }
      if (url === '/api/system/codex-update/apply' && init?.method === 'POST') {
        return jsonResponse(
          {
            data: {
              ...readyUpdate,
              state: 'applying',
            },
          },
          202,
        );
      }
      if (url === '/api/system/codex-update') {
        updateReads += 1;
        return jsonResponse({ data: updateReads > 1 ? completedUpdate : readyUpdate });
      }
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    await openSettings(user, 'Обновления');
    expect((await screen.findAllByText('codex-cli 1.2.4')).length).toBeGreaterThan(0);
    const scopedCapabilityReadsBeforeApply = fetchMock.mock.calls.filter(
      ([input]) => requestUrl(input) === '/api/system/capabilities?threadId=thread-1',
    ).length;
    await user.click(screen.getByRole('button', { name: 'Скачать и установить' }));

    expect(await screen.findByText('Обновляем Codex…')).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Скачать и установить' })).toBeNull();
    expect(screen.getByText(/Обновление запускается только когда Codex свободен/)).not.toBeNull();
    expect(await screen.findByText('Установлена актуальная подготовленная версия.')).not.toBeNull();
    expect(await screen.findByText('Codex обновлён. Чаты и файлы сохранены.')).not.toBeNull();
    expect(modelReads).toBeGreaterThan(1);
    expect(screen.getByRole<HTMLSelectElement>('combobox', { name: 'Модель' }).value).toBe(
      'gpt-test',
    );
    expect(screen.getByRole('option', { name: 'GPT New' })).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/system/codex-update/apply',
      expect.objectContaining({ method: 'POST', body: '{}' }),
    );
    const applyCall = fetchMock.mock.calls.find(
      ([input, init]) =>
        requestUrl(input) === '/api/system/codex-update/apply' && init?.method === 'POST',
    );
    expect(new Headers(applyCall?.[1]?.headers).get('X-CSRF-Token')).toBe('csrf-token');
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.filter(
          ([input]) => requestUrl(input) === '/api/system/capabilities?threadId=thread-1',
        ).length,
      ).toBeGreaterThan(scopedCapabilityReadsBeforeApply),
    );
  });

  it('offers to download and install a discovered update without a staged candidate', async () => {
    const discoveredUpdate = {
      state: 'available' as const,
      currentVersion: 'codex-cli 1.2.3',
      latestVersion: 'codex-cli 1.2.4',
      checkedAt: '2026-10-01T16:00:00.000Z',
    };
    const unstagedUpdate = {
      state: 'unavailable' as const,
      currentVersion: 'codex-cli 1.2.3',
      availableVersion: null,
      candidateReleaseId: null,
      lastResult: null,
    };
    const fetchMock = installAuthenticatedApi((url, init) => {
      if (url === '/api/system/codex-update/discovery')
        return jsonResponse({ data: discoveredUpdate });
      if (url === '/api/system/codex-update') return jsonResponse({ data: unstagedUpdate });
      if (url === '/api/system/codex-update/apply' && init?.method === 'POST')
        return jsonResponse({ data: { ...unstagedUpdate, state: 'applying' } }, 202);
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    await openSettings(user, 'Обновления');
    const applyButton = await screen.findByRole('button', { name: 'Скачать и установить' });
    await user.click(applyButton);

    expect(await screen.findByText('Обновляем Codex…')).not.toBeNull();
    const applyCall = fetchMock.mock.calls.find(
      ([input, init]) =>
        requestUrl(input) === '/api/system/codex-update/apply' && init?.method === 'POST',
    );
    expect(applyCall?.[1]?.body).toBe('{}');
    expect(new Headers(applyCall?.[1]?.headers).get('X-CSRF-Token')).toBe('csrf-token');
  });

  it('shows the server-provided reason when the last Codex update failed', async () => {
    installAuthenticatedApi((url) => {
      if (url !== '/api/system/codex-update') return undefined;
      return jsonResponse({
        data: {
          state: 'failed',
          currentVersion: 'codex-cli 1.2.3',
          availableVersion: 'codex-cli 1.2.4',
          candidateReleaseId: 'release-124',
          lastResult: {
            status: 'failed',
            message: 'Проверка совместимости пакета не пройдена.',
            completedAt: '2026-10-01T16:00:00.000Z',
          },
        },
      });
    });
    const user = userEvent.setup();
    render(<App />);

    await openSettings(user, 'Обновления');

    expect((await screen.findByRole('alert')).textContent).toContain(
      'Проверка совместимости пакета не пройдена.',
    );
  });

  it('checks the latest Codex version automatically and supports a manual refresh', async () => {
    const availableDiscovery = {
      state: 'available' as const,
      currentVersion: 'codex-cli 1.2.3',
      latestVersion: 'codex-cli 1.2.4',
      checkedAt: '2026-10-01T16:00:00.000Z',
    };
    const currentDiscovery = {
      ...availableDiscovery,
      state: 'current' as const,
      currentVersion: 'codex-cli 1.2.4',
    };
    const fetchMock = installAuthenticatedApi((url, init) => {
      if (url === '/api/system/codex-update/discovery')
        return jsonResponse({ data: availableDiscovery });
      if (url === '/api/system/codex-update/check' && init?.method === 'POST')
        return jsonResponse({ data: currentDiscovery });
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    await openSettings(user, 'Обновления');
    expect(await screen.findByText('codex-cli 1.2.4')).not.toBeNull();
    expect(screen.getByText(/Доступна новая версия Codex/)).not.toBeNull();
    expect(screen.getByText(/Проверено/)).not.toBeNull();

    await user.click(screen.getByRole('button', { name: 'Проверить обновления' }));

    expect(await screen.findByText('Установлена последняя версия Codex.')).not.toBeNull();
    const checkCall = fetchMock.mock.calls.find(
      ([input, request]) =>
        requestUrl(input) === '/api/system/codex-update/check' && request?.method === 'POST',
    );
    expect(checkCall?.[1]?.body).toBe('{}');
    expect(new Headers(checkCall?.[1]?.headers).get('X-CSRF-Token')).toBe('csrf-token');
  });

  it('starts ChatGPT device-code sign-in from a fresh disconnected Web session', async () => {
    installAuthenticatedApi((url, init) => {
      if (url.startsWith('/api/system/capabilities'))
        return jsonResponse({ ...capabilities, authenticated: false, account: null });
      if (url === '/api/system/codex-account/login' && init?.method === 'POST')
        return jsonResponse({
          data: {
            state: 'pending',
            loginId: 'login-fresh',
            userCode: 'FRESH-CODE',
            verificationUrl: 'https://auth.openai.com/device',
            expiresAt: '2027-01-01T00:10:00.000Z',
            message: null,
          },
        });
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole('button', { name: 'Подключить Codex' }));
    await user.click(screen.getByRole('button', { name: 'Подключить подписку ChatGPT' }));
    expect(await screen.findByRole('dialog', { name: 'Подключение Codex' })).not.toBeNull();
    expect(screen.getByLabelText('Одноразовый код').textContent).toContain('FRESH-CODE');
  });

  it('starts Codex account login and presents the device code without accepting credentials', async () => {
    const pendingLogin = {
      state: 'pending',
      loginId: 'login-1',
      userCode: 'ABCD-EFGH',
      verificationUrl: 'https://auth.openai.com/device',
      expiresAt: '2027-01-01T00:10:00.000Z',
      message: null,
    };
    const fetchMock = installAuthenticatedApi((url, init) => {
      if (url === '/api/system/codex-account/login' && init?.method === 'POST')
        return jsonResponse({ data: pendingLogin });
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    await openSettings(user);
    expect(await screen.findByText('old@example.com')).not.toBeNull();
    await user.click(screen.getByRole('button', { name: 'Сменить аккаунт' }));

    expect(await screen.findByRole('dialog', { name: 'Смена аккаунта Codex' })).not.toBeNull();
    expect(screen.getByLabelText('Одноразовый код').textContent).toContain('ABCD-EFGH');
    expect(screen.getByRole('button', { name: 'Копировать код' })).not.toBeNull();
    expect(screen.getByRole('link', { name: 'Открыть auth.openai.com' }).getAttribute('href')).toBe(
      'https://auth.openai.com/device',
    );
    expect(screen.getByText('auth.openai.com', { selector: 'strong' })).not.toBeNull();
    expect(screen.getByText(/Никому не сообщайте этот код/)).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/system/codex-account/login',
      expect.objectContaining({
        method: 'POST',
      }),
    );
    const startCall = fetchMock.mock.calls.find(
      ([input, init]) =>
        requestUrl(input) === '/api/system/codex-account/login' && init?.method === 'POST',
    );
    expect((startCall?.[1]?.headers as Headers).get('X-CSRF-Token')).toBe('csrf-token');
    const startBody = startCall?.[1]?.body;
    expect(typeof startBody).toBe('string');
    if (typeof startBody !== 'string') throw new Error('Expected a JSON request body');
    expect(JSON.parse(startBody) as unknown).toEqual({ type: 'chatgptDeviceCode' });
  });

  it('polls a pending Codex account login through the safe status endpoint', async () => {
    let statusReads = 0;
    installAuthenticatedApi((url, init) => {
      if (url !== '/api/system/codex-account/login') return undefined;
      const pending = {
        state: 'pending',
        loginId: 'login-2',
        userCode: 'PEND-ING',
        verificationUrl: 'https://auth.openai.com/device',
        expiresAt: '2027-01-01T00:10:00.000Z',
        message: null,
      };
      if (init?.method === 'POST') return jsonResponse({ data: pending });
      statusReads += 1;
      return jsonResponse({ data: pending });
    });
    const user = userEvent.setup();
    render(<App />);

    await openSettings(user);
    await user.click(screen.getByRole('button', { name: 'Сменить аккаунт' }));
    expect(await screen.findByText('Ожидаем подтверждение входа…')).not.toBeNull();
    await waitFor(() => expect(statusReads).toBeGreaterThan(0), { timeout: 1_500 });
  });

  it('refreshes capabilities and reports completion after account login succeeds', async () => {
    let statusReads = 0;
    let capabilityReads = 0;
    const fetchMock = installAuthenticatedApi((url, init) => {
      if (url.startsWith('/api/system/capabilities')) {
        capabilityReads += 1;
        return jsonResponse(
          capabilityReads > 1
            ? {
                ...capabilities,
                account: { type: 'chatgpt', email: 'new@example.com', planType: 'pro' },
              }
            : capabilities,
        );
      }
      if (url !== '/api/system/codex-account/login') return undefined;
      if (init?.method === 'POST')
        return jsonResponse({
          data: {
            state: 'pending',
            loginId: 'login-3',
            userCode: 'SUCC-EEDS',
            verificationUrl: 'https://auth.openai.com/device',
            expiresAt: '2027-01-01T00:10:00.000Z',
            message: null,
          },
        });
      statusReads += 1;
      return jsonResponse({
        data: {
          state: 'succeeded',
          loginId: null,
          userCode: null,
          verificationUrl: null,
          expiresAt: null,
          message: null,
        },
      });
    });
    const user = userEvent.setup();
    render(<App />);

    await openSettings(user);
    const scopedCapabilityReadsBeforeLogin = fetchMock.mock.calls.filter(
      ([input]) => requestUrl(input) === '/api/system/capabilities?threadId=thread-1',
    ).length;
    await user.click(screen.getByRole('button', { name: 'Сменить аккаунт' }));

    expect(await screen.findByText(/Аккаунт Codex успешно сменён/)).not.toBeNull();
    expect(statusReads).toBeGreaterThan(0);
    await user.click(screen.getByRole('button', { name: 'Закрыть' }));
    expect(await screen.findByText('new@example.com')).not.toBeNull();
    expect(
      fetchMock.mock.calls.filter(
        ([input]) => requestUrl(input) === '/api/system/capabilities?threadId=thread-1',
      ).length,
    ).toBeGreaterThan(scopedCapabilityReadsBeforeLogin);
  });

  it('cancels a pending Codex account login and keeps the current account', async () => {
    const fetchMock = installAuthenticatedApi((url, init) => {
      if (url !== '/api/system/codex-account/login') return undefined;
      if (init?.method === 'POST')
        return jsonResponse({
          data: {
            state: 'pending',
            loginId: 'login-4',
            userCode: 'CANC-ELME',
            verificationUrl: 'https://auth.openai.com/device',
            expiresAt: '2027-01-01T00:10:00.000Z',
            message: null,
          },
        });
      if (init?.method === 'DELETE')
        return jsonResponse({
          data: {
            state: 'idle',
            loginId: null,
            userCode: null,
            verificationUrl: null,
            expiresAt: null,
            message: null,
          },
        });
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    await openSettings(user);
    await user.click(screen.getByRole('button', { name: 'Сменить аккаунт' }));
    expect(await screen.findByRole('button', { name: 'Отменить вход' })).not.toBeNull();
    await user.keyboard('{Escape}');

    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Смена аккаунта Codex' })).toBeNull(),
    );
    expect(await screen.findByText(/Текущий аккаунт сохранён/)).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/system/codex-account/login',
      expect.objectContaining({ method: 'DELETE' }),
    );
  });

  it('treats a successful login returned by cancel as completion instead of cancellation', async () => {
    let capabilityReads = 0;
    installAuthenticatedApi((url, init) => {
      if (url.startsWith('/api/system/capabilities')) {
        capabilityReads += 1;
        return jsonResponse(
          capabilityReads > 1
            ? {
                ...capabilities,
                account: { type: 'chatgpt', email: 'race-winner@example.com', planType: 'pro' },
              }
            : capabilities,
        );
      }
      if (url !== '/api/system/codex-account/login') return undefined;
      if (init?.method === 'POST')
        return jsonResponse({
          data: {
            state: 'pending',
            loginId: 'login-race',
            userCode: 'RACE-WINS',
            verificationUrl: 'https://auth.openai.com/device',
            expiresAt: '2027-01-01T00:10:00.000Z',
            message: null,
          },
        });
      if (init?.method === 'DELETE')
        return jsonResponse({
          data: {
            state: 'succeeded',
            loginId: null,
            userCode: null,
            verificationUrl: null,
            expiresAt: null,
            message: null,
          },
        });
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    await openSettings(user);
    await user.click(screen.getByRole('button', { name: 'Сменить аккаунт' }));
    await user.click(await screen.findByRole('button', { name: 'Отменить вход' }));

    expect(await screen.findByText(/Аккаунт Codex успешно сменён/)).not.toBeNull();
    await user.click(screen.getByRole('button', { name: 'Закрыть' }));
    expect(await screen.findByText('race-winner@example.com')).not.toBeNull();
    expect(screen.queryByText(/Текущий аккаунт сохранён/)).toBeNull();
  });

  it('shows a Russian busy message when another account login is active', async () => {
    installAuthenticatedApi((url, init) => {
      if (url === '/api/system/codex-account/login' && init?.method === 'POST')
        return jsonResponse(
          { error: { code: 'CODEX_ACCOUNT_LOGIN_BUSY', message: 'Login already in progress' } },
          409,
        );
      return undefined;
    });
    const user = userEvent.setup();
    render(<App />);

    await openSettings(user);
    await user.click(screen.getByRole('button', { name: 'Сменить аккаунт' }));

    expect((await screen.findByRole('alert')).textContent).toContain(
      'Сейчас Codex занят задачей или субагентом. Дождитесь их завершения и повторите попытку.',
    );
  });

  it('recovers an already-pending login separately from a busy runner', async () => {
    installAuthenticatedApi((url, init) => {
      if (url !== '/api/system/codex-account/login') return undefined;
      if (init?.method === 'POST')
        return jsonResponse(
          { error: { code: 'CODEX_ACCOUNT_LOGIN_PENDING', message: 'Login already pending' } },
          409,
        );
      return jsonResponse({
        data: {
          state: 'pending',
          loginId: 'login-existing',
          userCode: 'EXIS-TING',
          verificationUrl: 'https://auth.openai.com/device',
          expiresAt: '2027-01-01T00:10:00.000Z',
          message: null,
        },
      });
    });
    const user = userEvent.setup();
    render(<App />);

    await openSettings(user);
    await user.click(screen.getByRole('button', { name: 'Сменить аккаунт' }));

    expect(await screen.findByLabelText('Одноразовый код')).not.toBeNull();
    expect(screen.getByText(/Смена аккаунта уже запущена/)).not.toBeNull();
    expect(screen.queryByText(/Codex занят задачей/)).toBeNull();
  });
});
