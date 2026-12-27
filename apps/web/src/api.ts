import type { ProfileCommand, ProfileSnapshot } from '@codex-web/contracts';
import type {
  Attachment,
  AutoRateLimitResetSnapshot,
  ApprovalPolicy,
  Capability,
  CodexAccountLogin,
  CodexUpdateSnapshot,
  CodexVersionDiscovery,
  ModelOption,
  PendingApproval,
  PermissionPreset,
  Project,
  QueuedTurn,
  ReconcileQueuedTurnResult,
  ResolveUserInputRequest,
  ResourceLimitPolicy,
  ResourceLimitSnapshot,
  RuntimePreferences,
  SafeEvent,
  Session,
  Subagent,
  StartTurnResult,
  Thread,
  ThreadContinuationDraft,
  TurnNavigationEntry,
} from '@codex-web/contracts';

export type TaskState = {
  progress?: { id: number; source: string; note: string; at: string }[];
  threadId: string;
  project: string;
  revision: number;
  owner: 'pc' | 'server';
  profile: string;
  lock: { threadId: string; owner: string } | null;
  goal: null | {
    objective: string;
    status: string;
    tokensUsed: number;
    tokenBudget?: number | null;
    timeUsedSeconds: number;
  };
  entries: { id: number; note: string; action: string; at: string; owner: string }[];
};
export class ApiError extends Error {
  readonly status: number;
  readonly code: string | null;

  constructor(message: string, status: number, code: string | null = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

interface RequestOptions extends Omit<RequestInit, 'body'> {
  body?: unknown;
  csrfToken?: string;
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { body, csrfToken, ...requestOptions } = options;
  const headers = new Headers(options.headers);
  if (body !== undefined) headers.set('Content-Type', 'application/json');
  if (csrfToken) headers.set('X-CSRF-Token', csrfToken);

  const init: RequestInit = {
    ...requestOptions,
    headers,
    credentials: 'same-origin',
  };
  if (body !== undefined) init.body = JSON.stringify(body);

  const response = await fetch(path, init);

  if (!response.ok) {
    let message = `Запрос завершился с ошибкой (${response.status})`;
    let code: string | null = null;
    try {
      const payload = (await response.json()) as {
        message?: unknown;
        error?: unknown;
      };
      if (typeof payload.message === 'string') message = payload.message;
      else if (typeof payload.error === 'string') message = payload.error;
      else if (
        payload.error &&
        typeof payload.error === 'object' &&
        'message' in payload.error &&
        typeof payload.error.message === 'string'
      ) {
        message = payload.error.message;
      }
      if (
        payload.error &&
        typeof payload.error === 'object' &&
        'code' in payload.error &&
        typeof payload.error.code === 'string'
      ) {
        code = payload.error.code;
      }
    } catch {
      // The response can intentionally have no JSON body.
    }
    throw new ApiError(message, response.status, code);
  }

  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

function asList<T>(value: T[] | { data: T[] }): T[] {
  return Array.isArray(value) ? value : value.data;
}

function unwrapData<T>(value: T | { data: T }): T {
  if (value && typeof value === 'object' && 'data' in value) return value.data;
  return value;
}

export interface ThreadHistory {
  data: Thread;
  events: SafeEvent[];
  conversationEvents?: SafeEvent[];
  eventCursor?: number;
  historyState?: 'complete' | 'degraded';
  historyWarning?: string;
  historyTruncated?: boolean;
  oldestEventId?: number | null;
  pendingInteractionEvents?: SafeEvent[];
  pendingInteractionsTruncated?: boolean;
  queuedTurns?: QueuedTurn[];
  subagents?: Subagent[];
  turnNavigation?: TurnNavigationEntry[];
}

export interface ChatSchedule {
  id: string;
  threadId: string;
  instruction: string;
  intervalSeconds: number;
  state: 'active' | 'paused' | 'stopped';
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastResult: string | null;
}

export interface ChatScheduleRun {
  id: string;
  dueAt: string;
  turnId: string | null;
  state: 'queued' | 'running' | 'needsReview' | 'completed' | 'failed';
  result: string | null;
  finishedAt: string | null;
}

export interface ChatScheduleSnapshot {
  schedule: ChatSchedule | null;
  runs: ChatScheduleRun[];
  runtimeAvailable: boolean;
  runtimeError: string | null;
}

export interface SavedNavigation {
  projects: Project[];
  threads: Thread[];
}

export interface ThreadHistoryPage {
  events: SafeEvent[];
  oldestEventId: number | null;
  hasMore: boolean;
}

export interface ThreadTurnHistory {
  events: SafeEvent[];
  anchorEventId: number | null;
}

export interface AttachmentUpload {
  promise: Promise<Attachment>;
  abort: () => void;
}

export interface PushSubscriptionStatus {
  subscribed: boolean;
}

export interface ClientToken {
  id: string;
  name: string;
  scopes: Array<'submit' | 'read' | 'cancel'>;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
}

export function projectFileDownloadUrl(threadId: string, path: string): string {
  return `/api/threads/${encodeURIComponent(threadId)}/project-files/download?path=${encodeURIComponent(path)}`;
}

export interface ProjectFileAvailability {
  available: boolean;
  sizeBytes: number | null;
}

export const CONTROLLED_PROJECT_FILE_MAX_BYTES = 16 * 1024 * 1024;

export type ProjectFileDownloadResult =
  { kind: 'downloaded'; blob: Blob } | { kind: 'streaming-required' };

function boundedContentLength(response: Response): number | null {
  const contentLength = response.headers.get('Content-Length');
  const parsedLength = contentLength === null ? Number.NaN : Number(contentLength);
  return Number.isSafeInteger(parsedLength) && parsedLength >= 0 ? parsedLength : null;
}

async function projectFileAvailable(
  threadId: string,
  path: string,
  signal?: AbortSignal,
): Promise<ProjectFileAvailability> {
  const response = await fetch(projectFileDownloadUrl(threadId, path), {
    method: 'HEAD',
    credentials: 'same-origin',
    ...(signal ? { signal } : {}),
  });
  if (response.status === 404) return { available: false, sizeBytes: null };
  if (!response.ok) {
    throw new ApiError(`Не удалось проверить файл (${response.status})`, response.status);
  }
  return {
    available: true,
    sizeBytes: boundedContentLength(response),
  };
}

async function downloadProjectFile(
  threadId: string,
  path: string,
  signal?: AbortSignal,
): Promise<ProjectFileDownloadResult> {
  const response = await fetch(projectFileDownloadUrl(threadId, path), {
    method: 'GET',
    credentials: 'same-origin',
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) {
    throw new ApiError(
      response.status === 404
        ? 'Файл больше недоступен на сервере'
        : `Не удалось скачать файл (${response.status})`,
      response.status,
    );
  }
  const sizeBytes = boundedContentLength(response);
  if (sizeBytes === null || sizeBytes > CONTROLLED_PROJECT_FILE_MAX_BYTES) {
    await response.body?.cancel();
    return { kind: 'streaming-required' };
  }
  return { kind: 'downloaded', blob: await response.blob() };
}

function uploadAttachment(
  csrfToken: string,
  threadId: string,
  file: File,
  onProgress: (percent: number) => void,
): AttachmentUpload {
  const xhr = new XMLHttpRequest();
  const promise = new Promise<Attachment>((resolve, reject) => {
    xhr.open('POST', `/api/threads/${encodeURIComponent(threadId)}/attachments`);
    xhr.withCredentials = true;
    xhr.setRequestHeader('X-CSRF-Token', csrfToken);
    xhr.upload.addEventListener('progress', (event) => {
      if (event.lengthComputable && event.total > 0) {
        onProgress(Math.min(100, Math.round((event.loaded / event.total) * 100)));
      }
    });
    xhr.addEventListener('load', () => {
      if (xhr.status < 200 || xhr.status >= 300) {
        let message = `Загрузка завершилась с ошибкой (${xhr.status})`;
        try {
          const payload = JSON.parse(xhr.responseText) as { message?: unknown; error?: unknown };
          if (typeof payload.message === 'string') message = payload.message;
          else if (typeof payload.error === 'string') message = payload.error;
        } catch {
          // The response can intentionally have no JSON body.
        }
        reject(new ApiError(message, xhr.status));
        return;
      }
      try {
        const payload = JSON.parse(xhr.responseText) as Attachment | { data: Attachment };
        resolve(unwrapData(payload));
      } catch {
        reject(new ApiError('Сервер вернул некорректный ответ загрузки', xhr.status));
      }
    });
    xhr.addEventListener('error', () => reject(new ApiError('Не удалось загрузить файл', 0)));
    xhr.addEventListener('abort', () => reject(new ApiError('Загрузка отменена', 0)));

    const body = new FormData();
    body.append('file', file, file.name);
    xhr.send(body);
  });
  return { promise, abort: () => xhr.abort() };
}

async function transcribeAudio(csrfToken: string, file: File): Promise<{ text: string }> {
  const body = new FormData();
  body.append('file', file, file.name);
  const idempotencyKey = crypto.randomUUID();
  const send = () =>
    fetch('/api/audio/transcriptions', {
      method: 'POST',
      body,
      credentials: 'same-origin',
      headers: { 'X-CSRF-Token': csrfToken, 'Idempotency-Key': idempotencyKey },
    });
  let response: Response;
  try {
    response = await send();
  } catch {
    response = await send();
  }
  if (!response.ok) {
    let message = `Распознавание завершилось с ошибкой (${response.status})`;
    try {
      const payload = (await response.json()) as { message?: unknown; error?: unknown };
      if (typeof payload.message === 'string') message = payload.message;
      else if (typeof payload.error === 'string') message = payload.error;
      else if (
        payload.error &&
        typeof payload.error === 'object' &&
        'message' in payload.error &&
        typeof payload.error.message === 'string'
      ) {
        message = payload.error.message;
      }
    } catch {
      // The response can intentionally have no JSON body.
    }
    throw new ApiError(message, response.status);
  }
  return unwrapData((await response.json()) as { text: string } | { data: { text: string } });
}

export const api = {
  profiles: () => request<ProfileSnapshot>('/api/system/profiles'),
  updateProfiles: (csrfToken: string, body: ProfileCommand) =>
    request<ProfileSnapshot>('/api/system/profiles', { csrfToken, body, method: 'POST' }),
  session: () => request<Session>('/api/auth/session'),
  login: (username: string, password: string) =>
    request<Session>('/api/auth/login', { method: 'POST', body: { username, password } }),
  logout: (csrfToken: string) => request<void>('/api/auth/logout', { method: 'POST', csrfToken }),
  clientTokens: async () =>
    asList(await request<ClientToken[] | { data: ClientToken[] }>('/api/client-tokens')),
  createClientToken: async (
    csrfToken: string,
    input: { name: string; scopes: ClientToken['scopes']; expiresAt: string },
  ) =>
    unwrapData(
      await request<(ClientToken & { token: string }) | { data: ClientToken & { token: string } }>(
        '/api/client-tokens',
        { method: 'POST', csrfToken, body: input },
      ),
    ),
  revokeClientToken: (csrfToken: string, id: string) =>
    request<void>(`/api/client-tokens/${encodeURIComponent(id)}`, { method: 'DELETE', csrfToken }),
  runtimePreferences: async () =>
    unwrapData(
      await request<RuntimePreferences | { data: RuntimePreferences }>('/api/preferences/runtime'),
    ),
  updateRuntimePreferences: async (
    csrfToken: string,
    input: Omit<RuntimePreferences, 'updatedAt'>,
  ) =>
    unwrapData(
      await request<RuntimePreferences | { data: RuntimePreferences }>('/api/preferences/runtime', {
        method: 'PUT',
        csrfToken,
        body: input,
      }),
    ),
  updateAutoRateLimitReset: async (
    csrfToken: string,
    input: { enabled: boolean; expectedVersion: number; accountBinding: string },
  ) =>
    unwrapData(
      await request<AutoRateLimitResetSnapshot | { data: AutoRateLimitResetSnapshot }>(
        '/api/system/rate-limit-reset',
        {
          method: 'PUT',
          csrfToken,
          body: input,
        },
      ),
    ),
  resourceLimits: async () =>
    unwrapData(
      await request<ResourceLimitSnapshot | { data: ResourceLimitSnapshot }>(
        '/api/system/resource-limits',
      ),
    ),
  updateResourceLimits: async (
    csrfToken: string,
    desired: ResourceLimitPolicy,
    expectedVersion: number,
  ) =>
    unwrapData(
      await request<ResourceLimitSnapshot | { data: ResourceLimitSnapshot }>(
        '/api/system/resource-limits',
        {
          method: 'PUT',
          csrfToken,
          body: { desired, expectedVersion },
        },
      ),
    ),
  applyResourceLimits: async (csrfToken: string, expectedVersion: number, idempotencyKey: string) =>
    unwrapData(
      await request<ResourceLimitSnapshot | { data: ResourceLimitSnapshot }>(
        '/api/system/resource-limits/apply',
        {
          method: 'POST',
          csrfToken,
          body: { idempotencyKey, expectedVersion },
        },
      ),
    ),
  projects: async (archived = false) =>
    asList(
      await request<Project[] | { data: Project[] }>(`/api/projects?archived=${String(archived)}`),
    ),
  createProject: async (csrfToken: string, input: { name: string; path: string }) =>
    unwrapData(
      await request<Project | { data: Project }>('/api/projects', {
        method: 'POST',
        csrfToken,
        body: input,
      }),
    ),
  archiveProject: async (csrfToken: string, projectId: string) =>
    unwrapData(
      await request<Project | { data: Project }>(
        `/api/projects/${encodeURIComponent(projectId)}/archive`,
        {
          method: 'POST',
          csrfToken,
        },
      ),
    ),
  unarchiveProject: async (csrfToken: string, projectId: string) =>
    unwrapData(
      await request<Project | { data: Project }>(
        `/api/projects/${encodeURIComponent(projectId)}/unarchive`,
        {
          method: 'POST',
          csrfToken,
        },
      ),
    ),
  models: async () => asList(await request<ModelOption[] | { data: ModelOption[] }>('/api/models')),
  navigation: async () =>
    unwrapData(await request<SavedNavigation | { data: SavedNavigation }>('/api/navigation')),
  threads: async (projectId: string, archived = false) =>
    asList(
      await request<Thread[] | { data: Thread[] }>(
        `/api/threads?projectId=${encodeURIComponent(projectId)}&archived=${String(archived)}`,
      ),
    ),
  thread: (threadId: string) =>
    request<ThreadHistory>(`/api/threads/${encodeURIComponent(threadId)}`),
  threadSnapshot: (threadId: string) =>
    request<ThreadHistory>(`/api/threads/${encodeURIComponent(threadId)}/snapshot`),
  threadHistory: (threadId: string, before: number, limit = 120) =>
    request<ThreadHistoryPage>(
      `/api/threads/${encodeURIComponent(threadId)}/history?before=${encodeURIComponent(String(before))}&limit=${encodeURIComponent(String(limit))}`,
    ),
  threadTurnHistory: (threadId: string, turnId: string, navigationId: number) =>
    request<ThreadTurnHistory>(
      `/api/threads/${encodeURIComponent(threadId)}/turns/${encodeURIComponent(turnId)}/history?navigationId=${encodeURIComponent(String(navigationId))}`,
    ),
  continuationDraft: (threadId: string) =>
    request<ThreadContinuationDraft | { data: ThreadContinuationDraft }>(
      `/api/threads/${encodeURIComponent(threadId)}/continuation-draft`,
    ).then(unwrapData),
  subagents: async (threadId: string) =>
    asList(
      await request<Subagent[] | { data: Subagent[] }>(
        `/api/threads/${encodeURIComponent(threadId)}/subagents`,
      ),
    ),
  interruptSubagent: (csrfToken: string, threadId: string, subagentId: string) =>
    request<{ data: { interruptRequested: true } }>(
      `/api/threads/${encodeURIComponent(threadId)}/subagents/${encodeURIComponent(subagentId)}/interrupt`,
      { method: 'POST', csrfToken },
    ),
  renameThread: async (csrfToken: string, threadId: string, name: string) =>
    unwrapData(
      await request<Thread | { data: Thread }>(`/api/threads/${encodeURIComponent(threadId)}`, {
        method: 'PATCH',
        csrfToken,
        body: { name },
      }),
    ),
  attachments: async (threadId: string) =>
    asList(
      await request<Attachment[] | { data: Attachment[] }>(
        `/api/threads/${encodeURIComponent(threadId)}/attachments`,
      ),
    ),
  deleteAttachment: (csrfToken: string, threadId: string, attachmentId: string) =>
    request<void>(
      `/api/threads/${encodeURIComponent(threadId)}/attachments/${encodeURIComponent(attachmentId)}`,
      { method: 'DELETE', csrfToken },
    ),
  sides: async (id: string) =>
    (await request<{ data: Thread[] }>(`/api/threads/${encodeURIComponent(id)}/side`)).data,
  side: async (csrfToken: string, id: string, key: string) =>
    (
      await request<{ data: Thread }>(`/api/threads/${encodeURIComponent(id)}/side`, {
        method: 'POST',
        csrfToken,
        body: { key },
      })
    ).data,
  startThread: (
    csrfToken: string,
    input: {
      projectId: string;
      model?: string;
      reasoningEffort?: string;
      permissionPreset: PermissionPreset;
      approvalPolicy: ApprovalPolicy;
    },
  ) =>
    request<Thread | { data: Thread }>('/api/threads', {
      method: 'POST',
      csrfToken,
      body: input,
    }).then(unwrapData),
  startTurn: (
    csrfToken: string,
    threadId: string,
    input: {
      text: string;
      model?: string;
      reasoningEffort?: string;
      permissionPreset: PermissionPreset;
      approvalPolicy: ApprovalPolicy;
      idempotencyKey: string;
      attachmentIds?: string[];
    },
  ) =>
    request<StartTurnResult | { data: StartTurnResult }>(
      `/api/threads/${encodeURIComponent(threadId)}/turns`,
      {
        method: 'POST',
        csrfToken,
        body: input,
      },
    ).then(unwrapData),
  queuedTurns: async (threadId: string) =>
    asList(
      await request<QueuedTurn[] | { data: QueuedTurn[] }>(
        `/api/threads/${encodeURIComponent(threadId)}/queued-turns`,
      ),
    ),
  task: (id: string) =>
    request<{ data: TaskState }>(`/api/threads/${encodeURIComponent(id)}/task`).then((r) => r.data),
  changeTask: (csrfToken: string, id: string, body: Record<string, unknown>) =>
    request(`/api/threads/${encodeURIComponent(id)}/task`, { method: 'POST', csrfToken, body }),
  chatSchedule: (threadId: string) =>
    request<ChatScheduleSnapshot | { data: ChatScheduleSnapshot }>(
      `/api/threads/${encodeURIComponent(threadId)}/schedule`,
    ).then(unwrapData),
  createChatSchedule: (
    csrfToken: string,
    threadId: string,
    input: {
      instruction: string;
      intervalSeconds: number;
      model?: string;
      reasoningEffort?: string;
      permissionPreset?: PermissionPreset;
      approvalPolicy?: ApprovalPolicy;
    },
  ) =>
    request<ChatSchedule | { data: ChatSchedule }>(
      `/api/threads/${encodeURIComponent(threadId)}/schedule`,
      { method: 'POST', csrfToken, body: input },
    ).then(unwrapData),
  updateChatSchedule: (
    csrfToken: string,
    threadId: string,
    input: { instruction?: string; intervalSeconds?: number; action?: 'pause' | 'resume' | 'stop' },
  ) =>
    request<ChatSchedule | { data: ChatSchedule }>(
      `/api/threads/${encodeURIComponent(threadId)}/schedule`,
      { method: 'PATCH', csrfToken, body: input },
    ).then(unwrapData),
  cancelQueuedTurn: (csrfToken: string, threadId: string, queuedTurnId: number) =>
    request<void>(
      `/api/threads/${encodeURIComponent(threadId)}/queued-turns/${encodeURIComponent(String(queuedTurnId))}`,
      { method: 'DELETE', csrfToken },
    ),
  reconcileQueuedTurn: (csrfToken: string, threadId: string, queuedTurnId: number) =>
    request<ReconcileQueuedTurnResult | { data: ReconcileQueuedTurnResult }>(
      `/api/threads/${encodeURIComponent(threadId)}/queued-turns/${encodeURIComponent(String(queuedTurnId))}/reconcile`,
      { method: 'POST', csrfToken, body: { action: 'check' } },
    ).then(unwrapData),
  dismissAmbiguousQueuedTurn: (csrfToken: string, threadId: string, queuedTurnId: number) =>
    request<ReconcileQueuedTurnResult | { data: ReconcileQueuedTurnResult }>(
      `/api/threads/${encodeURIComponent(threadId)}/queued-turns/${encodeURIComponent(String(queuedTurnId))}/reconcile`,
      { method: 'POST', csrfToken, body: { action: 'dismissLocal' } },
    ).then(unwrapData),
  uploadAttachment,
  transcribeAudio,
  projectFileAvailable,
  downloadProjectFile,
  steer: async (
    csrfToken: string,
    threadId: string,
    input: { text: string; expectedTurnId: string; attachmentIds?: string[] },
  ) =>
    unwrapData(
      await request<{ turnId: string } | { data: { turnId: string } }>(
        `/api/threads/${encodeURIComponent(threadId)}/steer`,
        {
          method: 'POST',
          csrfToken,
          body: input,
        },
      ),
    ),
  interrupt: async (csrfToken: string, threadId: string, turnId: string) =>
    unwrapData(
      await request<{ interrupted: boolean } | { data: { interrupted: boolean } }>(
        `/api/threads/${encodeURIComponent(threadId)}/interrupt`,
        {
          method: 'POST',
          csrfToken,
          body: { turnId },
        },
      ),
    ),
  archiveThread: async (csrfToken: string, threadId: string) =>
    unwrapData(
      await request<Thread | { data: Thread }>(
        `/api/threads/${encodeURIComponent(threadId)}/archive`,
        {
          method: 'POST',
          csrfToken,
        },
      ),
    ),
  unarchiveThread: async (csrfToken: string, threadId: string) =>
    unwrapData(
      await request<Thread | { data: Thread }>(
        `/api/threads/${encodeURIComponent(threadId)}/unarchive`,
        {
          method: 'POST',
          csrfToken,
        },
      ),
    ),
  pushSubscriptionStatus: async (csrfToken: string, threadId: string, endpoint: string) =>
    unwrapData(
      await request<PushSubscriptionStatus | { data: PushSubscriptionStatus }>(
        `/api/threads/${encodeURIComponent(threadId)}/push-subscriptions/status`,
        {
          method: 'POST',
          csrfToken,
          body: { endpoint },
        },
      ),
    ),
  savePushSubscription: async (
    csrfToken: string,
    threadId: string,
    subscription: PushSubscriptionJSON,
  ) =>
    unwrapData(
      await request<PushSubscriptionStatus | { data: PushSubscriptionStatus }>(
        `/api/threads/${encodeURIComponent(threadId)}/push-subscriptions`,
        {
          method: 'PUT',
          csrfToken,
          body: subscription,
        },
      ),
    ),
  deletePushSubscription: (csrfToken: string, threadId: string, endpoint: string) =>
    request<void>(`/api/threads/${encodeURIComponent(threadId)}/push-subscriptions`, {
      method: 'DELETE',
      csrfToken,
      body: { endpoint },
    }),
  resolveApproval: (
    csrfToken: string,
    approvalId: string,
    decision: 'accept' | 'acceptForSession' | 'decline' | 'cancel',
  ) =>
    request<void>(`/api/approvals/${encodeURIComponent(approvalId)}/resolve`, {
      method: 'POST',
      csrfToken,
      body: { decision },
    }),
  resolveUserInput: (
    csrfToken: string,
    requestId: string,
    answers: ResolveUserInputRequest['answers'],
  ) =>
    request<void>(`/api/user-input-requests/${encodeURIComponent(requestId)}/resolve`, {
      method: 'POST',
      csrfToken,
      body: { answers },
    }),
  resolvePermission: (csrfToken: string, requestId: string, decision: 'grant' | 'deny') =>
    request<void>(`/api/permission-requests/${encodeURIComponent(requestId)}/resolve`, {
      method: 'POST',
      csrfToken,
      body: { decision, scope: 'turn' },
    }),
  capabilities: (threadId?: string | null) =>
    request<Capability>(
      threadId
        ? `/api/system/capabilities?${new URLSearchParams({ threadId }).toString()}`
        : '/api/system/capabilities',
    ),
  automaticUpdates: async (csrfToken?: string, enabled?: boolean) =>
    (
      await request<{ data: { enabled: boolean } }>(
        '/api/system/automatic-updates',
        csrfToken ? { method: 'PUT', csrfToken, body: { enabled } } : {},
      )
    ).data.enabled,
  codexUpdate: async () =>
    unwrapData(
      await request<CodexUpdateSnapshot | { data: CodexUpdateSnapshot }>(
        '/api/system/codex-update',
      ),
    ),
  codexUpdateDiscovery: async () =>
    unwrapData(
      await request<CodexVersionDiscovery | { data: CodexVersionDiscovery }>(
        '/api/system/codex-update/discovery',
      ),
    ),
  checkCodexUpdate: async (csrfToken: string) =>
    unwrapData(
      await request<CodexVersionDiscovery | { data: CodexVersionDiscovery }>(
        '/api/system/codex-update/check',
        { method: 'POST', csrfToken, body: {} },
      ),
    ),
  applyCodexUpdate: async (csrfToken: string) =>
    unwrapData(
      await request<CodexUpdateSnapshot | { data: CodexUpdateSnapshot }>(
        '/api/system/codex-update/apply',
        { method: 'POST', csrfToken, body: {} },
      ),
    ),
  codexAccountLogin: async () =>
    unwrapData(
      await request<CodexAccountLogin | { data: CodexAccountLogin }>(
        '/api/system/codex-account/login',
      ),
    ),
  startCodexAccountLogin: async (csrfToken: string) =>
    unwrapData(
      await request<CodexAccountLogin | { data: CodexAccountLogin }>(
        '/api/system/codex-account/login',
        { method: 'POST', csrfToken, body: { type: 'chatgptDeviceCode' } },
      ),
    ),
  connectCodexApiKey: async (csrfToken: string, apiKey: string) =>
    unwrapData(
      await request<
        { type: 'apiKey'; connected: true } | { data: { type: 'apiKey'; connected: true } }
      >('/api/system/codex-account/api-key', {
        method: 'POST',
        csrfToken,
        body: { apiKey },
      }),
    ),
  cancelCodexAccountLogin: async (csrfToken: string) =>
    unwrapData(
      await request<CodexAccountLogin | { data: CodexAccountLogin }>(
        '/api/system/codex-account/login',
        { method: 'DELETE', csrfToken },
      ),
    ),
};

export type {
  Attachment,
  AutoRateLimitResetSnapshot,
  Capability,
  CodexAccountLogin,
  CodexUpdateSnapshot,
  CodexVersionDiscovery,
  ModelOption,
  PendingApproval,
  Project,
  QueuedTurn,
  ResourceLimitPolicy,
  ResourceLimitSnapshot,
  RuntimePreferences,
  SafeEvent,
  Session,
  Subagent,
  StartTurnResult,
  Thread,
  ThreadContinuationDraft,
  TurnNavigationEntry,
};
