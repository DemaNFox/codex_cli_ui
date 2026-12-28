import {
  ClipboardEvent,
  DragEvent,
  FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  lazy,
  Suspense,
} from 'react';
import { createPortal } from 'react-dom';
import type {
  ApprovalPolicy,
  PermissionPreset,
  ResolveUserInputRequest,
  UserInputQuestion,
} from '@codex-web/contracts';

import { AccountMenu, type MenuProps } from './AccountMenu.js';
import { AccountProfiles } from './AccountProfiles.js';
import { ApiError, api } from './api.js';
import { ClientTokenSettings } from './ClientTokenSettings.js';
import { ChatSchedulePanel } from './ChatSchedulePanel.js';
import { AgentMessageContent } from './AgentMessageContent.js';
import { ImagePreviewDialog } from './ImagePreviewDialog.js';
import { normalizeProjectFilePath, ProjectFileDownload } from './ProjectFileDownload.js';
import {
  clearNavigationCache,
  readNavigationCache,
  writeNavigationCache,
} from './navigationCache.js';
import {
  clearThreadHistoryCache,
  disableThreadHistoryCacheWrites,
  enableThreadHistoryCacheWrites,
  readThreadHistoryCache,
  writeThreadHistoryCache,
} from './threadHistoryCache.js';
import type {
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
  Thread,
  ThreadContinuationDraft,
  TurnNavigationEntry,
} from './api.js';
import { useThreadEvents } from './useThreadEvents.js';
import { SideChat } from './SideChat.js';
import { VoiceInputButton } from './VoiceInputButton.js';

const NextWorkspace = lazy(() =>
  import('./next/NextWorkspace.js').then((module) => ({ default: module.NextWorkspace })),
);

type LoadState = 'loading' | 'ready' | 'signed-out';
type SettingsTab = 'account' | 'updates' | 'resources' | 'skills' | 'clients';
type PushNotificationState =
  | 'unavailable'
  | 'insecure'
  | 'unsupported'
  | 'checking'
  | 'subscribed'
  | 'unsubscribed'
  | 'denied'
  | 'error';

const MAX_ATTACHMENTS_PER_TURN = 8;
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const MAX_THREAD_ATTACHMENT_BYTES = 50 * 1024 * 1024;
const ACCOUNT_LOGIN_POLL_INTERVAL_MS = 500;
const ACCOUNT_LOGIN_MAX_POLLS = 1_800;
const CODEX_UPDATE_POLL_INTERVAL_MS = 1_000;
const QUEUED_TURN_POLL_INTERVAL_MS = 2_000;
const EVENT_TIME_FORMATTER = new Intl.DateTimeFormat('ru-RU', {
  dateStyle: 'short',
  timeStyle: 'medium',
});

function pushSupportIssue(): 'insecure' | 'unsupported' | null {
  if (!window.isSecureContext) return 'insecure';
  if (
    typeof Notification === 'undefined' ||
    !('serviceWorker' in navigator) ||
    typeof PushManager === 'undefined'
  ) {
    return 'unsupported';
  }
  return null;
}

function vapidKeyBuffer(value: string): ArrayBuffer {
  const padding = '='.repeat((4 - (value.length % 4)) % 4);
  const binary = window.atob((value + padding).replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes.buffer;
}

function pushNotificationLabel(state: PushNotificationState): string {
  switch (state) {
    case 'subscribed':
      return 'Отключить уведомления для этого чата';
    case 'checking':
      return 'Проверяем подписку на уведомления…';
    case 'insecure':
      return 'Уведомления доступны только по HTTPS или на localhost';
    case 'denied':
      return 'Уведомления запрещены в настройках браузера';
    case 'unsupported':
      return 'Этот браузер не поддерживает push-уведомления';
    case 'unavailable':
      return 'Уведомления не настроены на сервере';
    case 'error':
      return 'Не удалось проверить подписку на уведомления';
    default:
      return 'Включить уведомления для этого чата';
  }
}

function fitComposerInput(input: HTMLTextAreaElement): void {
  input.style.height = 'auto';
  if (input.value) input.style.height = `${input.scrollHeight}px`;
}

interface QueuedAttachment {
  localId: string;
  file: File;
  previewUrl: string | null;
  progress: number;
  status: 'queued' | 'uploading' | 'uploaded' | 'error';
  uploaded: Attachment | null;
  error: string | null;
}

interface PreviewImage {
  name: string;
  src: string;
  originalUrl?: string;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} Б`;
  if (bytes < 1024 * 1024) return `${Math.ceil(bytes / 1024)} КБ`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
}

function formatResourceBytes(bytes: number): string {
  return `${(bytes / 1024 ** 3).toLocaleString('ru', { maximumFractionDigits: 1 })} ГБ`;
}

function formatDuration(startedAt: string, completedAt: string | null): string {
  const elapsed = Math.max(
    0,
    Date.parse(completedAt ?? new Date().toISOString()) - Date.parse(startedAt),
  );
  if (!Number.isFinite(elapsed)) return 'время неизвестно';
  const minutes = Math.floor(elapsed / 60_000);
  const seconds = Math.floor((elapsed % 60_000) / 1000);
  return minutes ? `${minutes} мин. ${seconds} сек.` : `${seconds} сек.`;
}

function useActiveTurnDuration(
  events: SafeEvent[],
  activeTurnId: string | null,
  active: boolean,
): string | null {
  const timing = useMemo(() => {
    if (!active || !activeTurnId) return null;
    const timestamps = events
      .filter((event) => event.turnId === activeTurnId)
      .map((event) => Date.parse(event.createdAt))
      .filter(Number.isFinite);
    return timestamps.length
      ? { startedAt: Math.min(...timestamps), latestAt: Math.max(...timestamps) }
      : null;
  }, [active, activeTurnId, events]);
  const [now, setNow] = useState(() => Date.now());
  const observationRef = useRef({ key: '', observedAt: now });
  const observationKey = timing ? `${activeTurnId}:${timing.latestAt}` : '';
  if (observationRef.current.key !== observationKey) {
    observationRef.current = { key: observationKey, observedAt: Date.now() };
  }

  useEffect(() => {
    if (!active || !timing) return undefined;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active, timing]);

  if (!timing) return null;
  const sinceLatestObserved = Math.max(0, now - observationRef.current.observedAt);
  const effectiveNow = Math.max(now, timing.latestAt + sinceLatestObserved);
  return formatDuration(
    new Date(timing.startedAt).toISOString(),
    new Date(effectiveNow).toISOString(),
  );
}

function formatResetTime(value: number | null): string {
  return value === null ? 'неизвестно' : new Date(value * 1000).toLocaleString('ru');
}

function formatMetric(value: number | null): string {
  return value === null ? 'нет данных' : value.toLocaleString('ru');
}

function formatMilliseconds(value: number | null): string {
  if (value === null) return 'нет данных';
  if (value < 1_000) return `${value.toLocaleString('ru')} мс`;
  return `${(value / 1_000).toLocaleString('ru', { maximumFractionDigits: 2 })} сек.`;
}

function formatTokensPerSecond(value: number | null): string {
  return value === null
    ? 'нет данных'
    : `${value.toLocaleString('ru', { maximumFractionDigits: 1 })} ток/с`;
}

function localCalendarKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function parseLocalCalendarDate(value: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12);
  return localCalendarKey(date) === value ? date : null;
}

function formatLocalCalendarDate(value: string): string | null {
  const date = parseLocalCalendarDate(value);
  return date
    ? new Intl.DateTimeFormat('ru-RU', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
      }).format(date)
    : null;
}

function calendarUsageTotal(
  buckets: NonNullable<NonNullable<Capability['usage']>['dailyUsageBuckets']>,
  days: number,
  now = new Date(),
): number | null {
  const byDate = new Map(buckets.map((bucket) => [bucket.startDate, bucket.tokens]));
  let total = 0;
  for (let offset = 0; offset < days; offset += 1) {
    const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() - offset, 12);
    const tokens = byDate.get(localCalendarKey(date));
    if (tokens === undefined) return null;
    total += tokens;
  }
  return total;
}

function peakUsageLabel(usage: NonNullable<Capability['usage']>): string {
  const peakTokens = usage.summary.peakDailyTokens;
  if (peakTokens === null) return 'нет данных';
  const matchingBucket = usage.dailyUsageBuckets
    ?.filter((bucket) => bucket.tokens === peakTokens)
    .sort((left, right) => right.startDate.localeCompare(left.startDate))[0];
  const dateLabel = matchingBucket ? formatLocalCalendarDate(matchingBucket.startDate) : null;
  return dateLabel ? `${formatMetric(peakTokens)} · ${dateLabel}` : formatMetric(peakTokens);
}

function formatEventDateTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : EVENT_TIME_FORMATTER.format(date);
}

function positionAtLatestImmediately(scroll: HTMLDivElement): void {
  const previousScrollBehavior = scroll.style.scrollBehavior;
  scroll.style.scrollBehavior = 'auto';
  scroll.scrollTop = scroll.scrollHeight;
  scroll.style.scrollBehavior = previousScrollBehavior;
}

const SLASH_COMMANDS = [
  { command: '/side', label: 'Открыть боковой чат' },
  { command: '/status', label: 'Статус, лимиты и использование' },
  { command: '/skills', label: 'Доступные скиллы и instruction sources' },
] as const;

function attachmentsFrom(event: SafeEvent): Attachment[] {
  if (!Array.isArray(event.payload.attachments)) return [];
  return event.payload.attachments.filter((item): item is Attachment => {
    if (!item || typeof item !== 'object') return false;
    const value = item as Record<string, unknown>;
    return (
      typeof value.id === 'string' &&
      typeof value.threadId === 'string' &&
      typeof value.name === 'string' &&
      typeof value.mediaType === 'string' &&
      (value.kind === 'image' || value.kind === 'file') &&
      typeof value.sizeBytes === 'number' &&
      typeof value.createdAt === 'string' &&
      typeof value.url === 'string'
    );
  });
}

const SUBAGENT_STATUSES = new Set<Subagent['status']>([
  'pendingInit',
  'running',
  'interrupted',
  'completed',
  'errored',
  'shutdown',
  'notFound',
]);
const TERMINAL_SUBAGENT_STATUSES = new Set<Subagent['status']>([
  'interrupted',
  'completed',
  'errored',
  'shutdown',
  'notFound',
]);

function shouldReplaceSubagent(current: Subagent, incoming: Subagent): boolean {
  const currentTime = Date.parse(current.lastActivityAt);
  const incomingTime = Date.parse(incoming.lastActivityAt);
  if (incomingTime > currentTime) return true;
  if (incomingTime < currentTime || Number.isNaN(incomingTime)) return false;
  if (Number.isNaN(currentTime)) return true;
  const currentTerminal = TERMINAL_SUBAGENT_STATUSES.has(current.status);
  const incomingTerminal = TERMINAL_SUBAGENT_STATUSES.has(incoming.status);
  if (currentTerminal !== incomingTerminal) return incomingTerminal;
  return true;
}

function mergeSubagents(current: Subagent[], incoming: readonly Subagent[]): Subagent[] {
  if (!incoming.length) return current;
  const next = new Map(current.map((subagent) => [subagent.id, subagent]));
  for (const update of incoming) {
    const existing = next.get(update.id);
    if (!existing || shouldReplaceSubagent(existing, update)) next.set(update.id, update);
  }
  return [...next.values()];
}

function subagentFrom(event: SafeEvent): Subagent | null {
  if (event.kind !== 'subagent') return null;
  const value = event.payload.subagent;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const nullableString = (item: unknown) => item === null || typeof item === 'string';
  if (
    typeof record.id !== 'string' ||
    typeof record.rootThreadId !== 'string' ||
    typeof record.parentThreadId !== 'string' ||
    !nullableString(record.agentPath) ||
    !nullableString(record.nickname) ||
    !nullableString(record.role) ||
    !nullableString(record.model) ||
    !nullableString(record.reasoningEffort) ||
    typeof record.status !== 'string' ||
    !SUBAGENT_STATUSES.has(record.status as Subagent['status']) ||
    !nullableString(record.message) ||
    typeof record.startedAt !== 'string' ||
    typeof record.lastActivityAt !== 'string' ||
    !nullableString(record.completedAt)
  )
    return null;
  return record as unknown as Subagent;
}

function threadRuntimeFrom(
  event: SafeEvent,
): { status: Thread['status']; activeTurnId: string | null } | null {
  const value = event.payload.threadRuntime;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    if (event.kind !== 'turn' || event.payload.runtime !== true) return null;
    const status: Thread['status'] =
      event.phase === 'started' ||
      event.payload.status === 'inProgress' ||
      event.payload.status === 'interruptRequested'
        ? 'active'
        : event.phase === 'failed'
          ? 'systemError'
          : 'idle';
    return { status, activeTurnId: status === 'active' ? event.turnId : null };
  }
  const runtime = value as Record<string, unknown>;
  if (
    !['notLoaded', 'idle', 'active', 'systemError', 'unknown'].includes(
      typeof runtime.status === 'string' ? runtime.status : '',
    )
  )
    return null;
  if (runtime.activeTurnId !== null && typeof runtime.activeTurnId !== 'string') return null;
  return {
    status: runtime.status as Thread['status'],
    activeTurnId: runtime.activeTurnId,
  };
}

function safeAttachmentUrl(value: string): string | null {
  return value.startsWith('/api/threads/') ? value : null;
}

function AttachmentList({
  attachments,
  onPreview,
}: {
  attachments: Attachment[];
  onPreview: (image: PreviewImage) => void;
}) {
  if (!attachments.length) return null;
  return (
    <ul className="message-attachments" aria-label="Вложения сообщения">
      {attachments.map((attachment) => {
        const url = safeAttachmentUrl(attachment.url);
        return (
          <li key={attachment.id}>
            {attachment.kind === 'image' && url ? (
              <button
                type="button"
                className="attachment-image-button"
                aria-label={`Предпросмотреть ${attachment.name}`}
                onClick={() => onPreview({ name: attachment.name, src: url, originalUrl: url })}
              >
                <img src={url} alt={attachment.name} loading="lazy" />
                <span>{attachment.name}</span>
              </button>
            ) : url ? (
              <a href={url} download={attachment.name}>
                <span className="attachment-file-icon" aria-hidden="true">
                  ↧
                </span>
                <span>
                  <strong>{attachment.name}</strong>
                  <small>{formatBytes(attachment.sizeBytes)}</small>
                </span>
              </a>
            ) : (
              <span className="attachment-unavailable">
                {attachment.name} · вложение недоступно
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function errorMessage(error: unknown): string {
  if (
    error instanceof ApiError &&
    ['PROJECT_PATH_CHANGED', 'PROJECT_PATH_NO_LONGER_ALLOWED'].includes(error.code ?? '')
  )
    return 'Папка проекта перемещена или недоступна. Проверьте зарегистрированный путь перед продолжением.';
  if (
    error instanceof ApiError &&
    (error.code === 'TURN_CAPACITY_EXHAUSTED' || error.code === 'RESOURCE_CAPACITY_EXHAUSTED')
  ) {
    return 'Сейчас заняты все безопасные слоты задач. Дождитесь завершения или остановите один из чатов с пометкой «В работе» и отправьте снова. Текст сохранён.';
  }
  return error instanceof Error ? error.message : 'Неизвестная ошибка';
}

function archiveErrorMessage(error: unknown, action: 'archive' | 'restore'): string {
  if (error instanceof ApiError) {
    if (error.code === 'THREAD_ARCHIVE_BUSY')
      return 'Чат ещё активен. Завершите работу или ответьте на запрос подтверждения перед архивацией.';
    if (error.code === 'QUEUED_TURNS_PENDING') {
      return 'В этом чате есть задачи в очереди. Дождитесь их запуска или завершения, затем архивируйте чат.';
    }
    if (error.code === 'APP_SERVER_UNAVAILABLE') {
      return action === 'archive'
        ? 'Codex временно недоступен. Чат не архивирован — повторите позже.'
        : 'Codex временно недоступен. Чат не восстановлен — повторите позже.';
    }
  }
  return action === 'archive'
    ? 'Не удалось подтвердить, что чат архивирован. Обновите страницу и проверьте состояние чата перед повторной попыткой.'
    : 'Не удалось подтвердить, что чат восстановлен. Обновите страницу и проверьте состояние чата перед повторной попыткой.';
}

function projectArchiveErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'PROJECT_HAS_ACTIVE_WORK') {
      return 'В проекте есть выполняющиеся или ожидающие задачи. Дождитесь их завершения или остановите активные чаты, затем повторите архивирование.';
    }
    if (error.code === 'PROJECT_ARCHIVED') {
      return 'Проект уже архивирован. Откройте архив проектов, чтобы восстановить его.';
    }
  }
  return 'Не удалось подтвердить, что проект архивирован. Обновите страницу и проверьте его состояние перед повторной попыткой.';
}

function queuedTurnCancelErrorMessage(error: unknown): string {
  if (error instanceof ApiError && (error.status === 404 || error.status === 409)) {
    return 'Не удалось отменить задачу: возможно, она уже запущена или исчезла из очереди. Карточка сохранена — обновите чат, чтобы сверить состояние.';
  }
  return 'Не удалось отменить задачу. Карточка сохранена — повторите попытку или обновите чат.';
}

function queuedTurnReconcileErrorMessage(error: unknown): string {
  if (error instanceof ApiError && (error.status === 404 || error.status === 409)) {
    return 'Состояние задачи уже изменилось. Она не отправлена повторно — обновите чат, чтобы увидеть актуальный результат.';
  }
  return 'Не удалось проверить задачу в Codex. Она не отправлена повторно и остаётся на проверке.';
}

function queuedTurnKey(threadId: string, queuedTurnId: number): string {
  return `${threadId}:${queuedTurnId}`;
}

function valueText(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const parts = value.map(valueText).filter((part): part is string => part !== null);
    return parts.length ? parts.join('\n') : null;
  }
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  for (const key of ['text', 'message', 'summary', 'output', 'delta', 'diff', 'command']) {
    const nested = valueText(record[key]);
    if (nested) return nested;
  }
  return null;
}

function eventText(event: SafeEvent): string {
  const item = eventItem(event);
  if (item?.type === 'commandExecution' && typeof item.aggregatedOutput === 'string')
    return item.aggregatedOutput;
  if (item?.type === 'reasoning' && Array.isArray(item.summary)) {
    const summary = item.summary
      .filter((part): part is string => typeof part === 'string')
      .join('\n');
    if (summary) return summary;
  }
  if (item?.type === 'fileChange' && Array.isArray(item.changes)) {
    const paths = item.changes.flatMap((value) => {
      if (!value || typeof value !== 'object') return [];
      const path = (value as Record<string, unknown>).path;
      return typeof path === 'string' ? [path] : [];
    });
    if (paths.length) return paths.join('\n');
  }
  const text = valueText(event.payload);
  if (text) return text;
  if (
    (event.kind === 'user-message' || event.kind === 'agent-message') &&
    Array.isArray(event.payload.attachments)
  ) {
    return '';
  }
  return `${event.kind}: ${event.phase}`;
}

const MAX_TURN_NAVIGATION_LABEL_LENGTH = 2_000;

function turnNavigationLabel(text: string): string {
  const bounded =
    text.length <= MAX_TURN_NAVIGATION_LABEL_LENGTH
      ? text
      : `${text.slice(0, MAX_TURN_NAVIGATION_LABEL_LENGTH - 13)}…[truncated]`;
  return (
    bounded.replace(/\s+/gu, ' ').trim().slice(0, MAX_TURN_NAVIGATION_LABEL_LENGTH) ||
    'Задача без текста'
  );
}

function agentMessagePhase(event: SafeEvent): 'commentary' | 'final_answer' | null {
  if (event.kind !== 'agent-message') return null;
  const phase = event.payload.messagePhase;
  return phase === 'commentary' || phase === 'final_answer' ? phase : null;
}

type TurnCompletionState = 'completed' | 'failed' | 'interrupted';

function turnCompletionStates(events: readonly SafeEvent[]): Map<string, TurnCompletionState> {
  const states = new Map<string, TurnCompletionState>();
  for (const event of events) {
    if (
      event.kind !== 'turn' ||
      (event.phase !== 'completed' && event.phase !== 'failed') ||
      !event.turnId
    )
      continue;
    const nestedTurn =
      event.payload.turn && typeof event.payload.turn === 'object'
        ? (event.payload.turn as Record<string, unknown>)
        : null;
    const status =
      typeof event.payload.status === 'string'
        ? event.payload.status
        : typeof nestedTurn?.status === 'string'
          ? nestedTurn.status
          : null;
    if (status === 'interrupted') states.set(event.turnId, 'interrupted');
    else if (status === 'failed' || event.phase === 'failed') states.set(event.turnId, 'failed');
    else states.set(event.turnId, 'completed');
  }
  return states;
}

function eventTitle(event: SafeEvent): string {
  if (event.kind === 'turn' && event.payload.status === 'interruptRequested')
    return 'Остановка запрошена';
  if (event.kind === 'tool') {
    const itemType = eventItem(event)?.type;
    if (itemType === 'commandExecution')
      return event.phase === 'completed' ? 'Выполнил команду' : 'Выполняет команду';
    if (itemType === 'fileChange')
      return event.phase === 'completed' ? 'Изменил файлы' : 'Изменяет файлы';
    if (itemType === 'reasoning')
      return event.phase === 'completed' ? 'Завершил анализ' : 'Анализирует';
  }
  const titles: Partial<Record<SafeEvent['kind'], Partial<Record<SafeEvent['phase'], string>>>> = {
    plan: { started: 'Составляет план', completed: 'План обновлён', failed: 'План не выполнен' },
    command: {
      started: 'Выполняет команду',
      completed: 'Выполнил команду',
      failed: 'Команда завершилась с ошибкой',
    },
    'file-change': {
      started: 'Изменяет файлы',
      completed: 'Изменил файлы',
      failed: 'Не удалось изменить файлы',
    },
    tool: {
      started: 'Использует инструмент',
      completed: 'Выполнил действие',
      failed: 'Действие завершилось с ошибкой',
    },
    turn: { failed: 'Задача завершилась с ошибкой' },
    warning: { state: 'Предупреждение' },
    error: { failed: 'Ошибка' },
  };
  const fallbacks: Partial<Record<SafeEvent['kind'], string>> = {
    plan: 'Обновил план',
    command: 'Работает в терминале',
    'file-change': 'Редактирует файлы',
    tool: 'Выполняет действие',
    usage: 'Использование',
    warning: 'Предупреждение',
    error: 'Ошибка',
    turn: 'Задача',
  };
  return titles[event.kind]?.[event.phase] ?? fallbacks[event.kind] ?? 'Событие';
}

function eventItem(event: SafeEvent): Record<string, unknown> | null {
  const item = event.payload.item;
  return item && typeof item === 'object' ? (item as Record<string, unknown>) : null;
}

function fileChangePreview(item: Record<string, unknown>): string | null {
  if (!Array.isArray(item.changes)) return null;
  const paths = item.changes.flatMap((value) => {
    if (!value || typeof value !== 'object') return [];
    const path = (value as Record<string, unknown>).path;
    return typeof path === 'string' ? [path] : [];
  });
  if (!paths.length) return null;
  const visible = paths.slice(0, 2).join(', ');
  return paths.length > 2 ? `${visible} и ещё ${paths.length - 2}` : visible;
}

const FILE_CHANGE_REMOVAL_KINDS = new Set(['delete', 'deleted', 'remove', 'removed']);
const INLINE_MARKDOWN_LINK = /(!?)\[[^\]\r\n]*\]\(\s*(?:<([^>\r\n]+)>|([^\s)]+))/gu;
const MARKDOWN_REFERENCE_DEFINITION =
  /^[ \t]{0,3}\[([^\]\r\n]+)\]:[ \t]*(?:<([^>\r\n]+)>|([^\s]+))/gmu;
const MARKDOWN_REFERENCE_LINK = /(!?)\[([^\]\r\n]+)\](?:\[([^\]\r\n]*)\])?/gu;
const MAX_MARKDOWN_LINKS = 500;
const MAX_MARKDOWN_REFERENCE_DEFINITIONS = 200;

function generatedFilePath(value: unknown): string | null {
  return normalizeProjectFilePath(value);
}

function explicitGeneratedFilePath(href: string): string | null {
  if (href.startsWith('/') || href.startsWith('#') || /^(?:https?:)?\/\//iu.test(href)) return null;
  return normalizeProjectFilePath(href);
}

function markdownReferenceLabel(value: string): string {
  return value.trim().replace(/\s+/gu, ' ').toLowerCase();
}

function markdownIndentWidth(line: string): number {
  let width = 0;
  for (const character of line) {
    if (character === ' ') width += 1;
    else if (character === '\t') width += 4 - (width % 4);
    else break;
  }
  return width;
}

function markdownColumnWidth(value: string): number {
  let width = 0;
  for (const character of value) {
    if (character === '\t') width += 4 - (width % 4);
    else width += 1;
  }
  return width;
}

function startsMarkdownBlock(line: string): boolean {
  const candidate = line.replace(/^ {0,3}/u, '');
  return (
    /^(?:#{1,6}(?:[ \t]|$)|>|(?:[-*_][ \t]*){3,}$)/u.test(candidate) ||
    /^<[A-Za-z!/]/u.test(candidate)
  );
}

function markdownOutsideCode(markdown: string): string {
  const masked = markdown.split('');
  const mask = (start: number, end: number) => {
    for (let index = start; index < end; index += 1) {
      if (masked[index] !== '\r' && masked[index] !== '\n') masked[index] = ' ';
    }
  };

  let offset = 0;
  let fence: { character: '`' | '~'; length: number } | null = null;
  let listContentIndent: number | null = null;
  let indentedCodeOpen = false;
  let paragraphOpen = false;
  let previousBlank = true;
  const lineParts = markdown.split(/(\r\n|\r|\n)/u);
  for (let index = 0; index < lineParts.length; index += 2) {
    const line = lineParts[index] ?? '';
    const newline = lineParts[index + 1] ?? '';
    const candidate = line.replace(/^ {0,3}/u, '');
    const fenceRun = candidate.match(/^(`+|~+)/u)?.[0];
    const listMarker = line.match(/^( {0,3})(?:[-+*]|\d{1,9}[.)])([ \t]+)/u)?.[0];
    const indent = markdownIndentWidth(line);
    const blank = line.trim() === '';
    if (fence) {
      mask(offset, offset + line.length);
      paragraphOpen = false;
      if (
        fenceRun?.[0] === fence.character &&
        fenceRun.length >= fence.length &&
        candidate.slice(fenceRun.length).trim() === ''
      ) {
        fence = null;
      }
    } else if (fenceRun && fenceRun.length >= 3) {
      fence = { character: fenceRun[0] as '`' | '~', length: fenceRun.length };
      mask(offset, offset + line.length);
      paragraphOpen = false;
      indentedCodeOpen = false;
    } else if (!blank && listMarker) {
      listContentIndent = markdownColumnWidth(listMarker);
      paragraphOpen = false;
      indentedCodeOpen = false;
    } else if (!blank && listContentIndent !== null && indent >= listContentIndent) {
      if (indent >= listContentIndent + 4) mask(offset, offset + line.length);
      paragraphOpen = false;
      indentedCodeOpen = false;
    } else if (!blank) {
      listContentIndent = null;
      if (indent >= 4 && (indentedCodeOpen || previousBlank || !paragraphOpen)) {
        mask(offset, offset + line.length);
        indentedCodeOpen = true;
        paragraphOpen = false;
      } else {
        indentedCodeOpen = false;
        paragraphOpen = !startsMarkdownBlock(line);
      }
    } else {
      paragraphOpen = false;
    }
    previousBlank = blank;
    offset += line.length + newline.length;
  }

  const outsideFences = masked.join('');
  for (let index = 0; index < outsideFences.length;) {
    if (outsideFences[index] !== '`') {
      index += 1;
      continue;
    }
    let runEnd = index;
    while (outsideFences[runEnd] === '`') runEnd += 1;
    const runLength = runEnd - index;
    let closing = -1;
    for (let candidate = runEnd; candidate < outsideFences.length; candidate += 1) {
      if (outsideFences[candidate] !== '`') continue;
      let candidateEnd = candidate;
      while (outsideFences[candidateEnd] === '`') candidateEnd += 1;
      if (candidateEnd - candidate === runLength) {
        closing = candidateEnd;
        break;
      }
      candidate = candidateEnd - 1;
    }
    if (closing < 0) {
      index = runEnd;
      continue;
    }
    mask(index, closing);
    index = closing;
  }

  for (let index = 0; index < markdown.length; index += 1) {
    if (markdown[index] !== '[' || masked[index] === ' ') continue;
    let backslashes = 0;
    for (let cursor = index - 1; cursor >= 0 && markdown[cursor] === '\\'; cursor -= 1) {
      backslashes += 1;
    }
    if (backslashes % 2 === 1) masked[index] = ' ';
  }
  return masked.join('');
}

function explicitGeneratedFilePaths(markdown: string): Set<string> {
  const linkSource = markdownOutsideCode(markdown);
  const paths = new Set<string>();
  let scannedLinks = 0;
  for (const match of linkSource.matchAll(INLINE_MARKDOWN_LINK)) {
    if (scannedLinks >= MAX_MARKDOWN_LINKS) break;
    scannedLinks += 1;
    if (match[1] === '!') continue;
    const href = match[2] ?? match[3];
    const path = href ? explicitGeneratedFilePath(href) : null;
    if (path) paths.add(path);
  }

  const definitions = new Map<string, string>();
  let scannedDefinitions = 0;
  for (const match of linkSource.matchAll(MARKDOWN_REFERENCE_DEFINITION)) {
    if (scannedDefinitions >= MAX_MARKDOWN_REFERENCE_DEFINITIONS) break;
    scannedDefinitions += 1;
    const label = match[1];
    const href = match[2] ?? match[3];
    if (!label || !href) continue;
    const path = explicitGeneratedFilePath(href);
    const normalizedLabel = markdownReferenceLabel(label);
    if (path && !definitions.has(normalizedLabel)) definitions.set(normalizedLabel, path);
  }
  if (!definitions.size) return paths;

  scannedLinks = 0;
  for (const match of linkSource.matchAll(MARKDOWN_REFERENCE_LINK)) {
    if (scannedLinks >= MAX_MARKDOWN_LINKS) break;
    scannedLinks += 1;
    if (match[1] === '!') continue;
    const afterMatch = linkSource[match.index + match[0].length];
    if (afterMatch === '(' || afterMatch === ':') continue;
    const visibleLabel = match[2];
    if (!visibleLabel) continue;
    const referenceLabel = match[3] || visibleLabel;
    const path = definitions.get(markdownReferenceLabel(referenceLabel));
    if (path) paths.add(path);
  }
  return paths;
}

function fileChangeKind(change: Record<string, unknown>): string | null {
  if (typeof change.kind === 'string') return change.kind;
  if (change.kind && typeof change.kind === 'object') {
    const type = (change.kind as Record<string, unknown>).type;
    if (typeof type === 'string') return type;
  }
  return typeof change.type === 'string' ? change.type : null;
}

function generatedFileChanges(event: SafeEvent): Array<{ path: string; removed: boolean }> {
  if (event.phase === 'failed') return [];
  const item = eventItem(event);
  const changes: unknown[] = [];
  if (event.kind === 'file-change' && Array.isArray(event.payload.changes)) {
    changes.push(...(event.payload.changes as unknown[]));
  }
  if (item?.type === 'fileChange' && Array.isArray(item.changes)) {
    changes.push(...(item.changes as unknown[]));
  }
  return changes.flatMap((value) => {
    if (!value || typeof value !== 'object') return [];
    const change = value as Record<string, unknown>;
    const kind = fileChangeKind(change)?.toLowerCase();
    const path = generatedFilePath(change.path);
    return path ? [{ path, removed: kind ? FILE_CHANGE_REMOVAL_KINDS.has(kind) : false }] : [];
  });
}

function GeneratedFileLinks({ threadId, paths }: { threadId: string; paths: readonly string[] }) {
  if (!paths.length) return null;
  return (
    <section className="generated-files" aria-label="Созданные и изменённые файлы">
      <span className="generated-files-label">Файлы</span>
      <ul>
        {paths.map((path) => {
          return (
            <li key={path}>
              <ProjectFileDownload threadId={threadId} path={path}>
                <span aria-hidden="true">↓</span>
                <span>{path}</span>
              </ProjectFileDownload>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function eventPreview(event: SafeEvent): string | null {
  const source = event.payload;
  const item = eventItem(event);
  const itemType = typeof item?.type === 'string' ? item.type : null;
  const toolName =
    typeof item?.tool === 'string'
      ? [typeof item.server === 'string' ? item.server : item.namespace, item.tool]
          .filter((part): part is string => typeof part === 'string' && part.length > 0)
          .join(' · ')
      : null;
  const reasoningSummary =
    itemType === 'reasoning' && Array.isArray(item?.summary)
      ? item.summary.find((part): part is string => typeof part === 'string' && part.length > 0)
      : null;
  const candidates = [
    source.command,
    source.summary,
    source.message,
    source.name,
    source.tool,
    source.method,
    item?.title,
    item?.name,
    item?.command,
    itemType === 'fileChange' && item ? fileChangePreview(item) : null,
    reasoningSummary,
    toolName,
    itemType,
  ];
  let value = candidates.find((candidate): candidate is string => typeof candidate === 'string');
  if (!value) return null;
  if (value === item?.type) {
    value =
      {
        commandExecution: 'команда',
        fileChange: 'изменение файлов',
        mcpToolCall: 'внешний инструмент',
        reasoning: 'анализ',
      }[value] ?? '';
  }
  const compact = value.replace(/\s+/g, ' ').trim();
  if (!compact) return null;
  return compact.length <= 92 ? compact : `${compact.slice(0, 89)}…`;
}

function eventIdentity(event: SafeEvent): string | null {
  const source = event.payload;
  const item =
    source.item && typeof source.item === 'object'
      ? (source.item as Record<string, unknown>)
      : null;
  for (const candidate of [source.itemId, item?.id]) {
    if (typeof candidate === 'string' && candidate)
      return `${event.turnId ?? 'thread'}:${event.kind}:${candidate}`;
  }
  return null;
}

function mergeActivityPayload(
  started: Record<string, unknown>,
  finished: Record<string, unknown>,
): Record<string, unknown> {
  const startedItem =
    started.item && typeof started.item === 'object'
      ? (started.item as Record<string, unknown>)
      : null;
  const finishedItem =
    finished.item && typeof finished.item === 'object'
      ? (finished.item as Record<string, unknown>)
      : null;
  return {
    ...started,
    ...finished,
    ...(startedItem || finishedItem ? { item: { ...startedItem, ...finishedItem } } : {}),
  };
}

function pendingApprovalFrom(event: SafeEvent): PendingApproval | null {
  if (event.kind !== 'approval' || event.phase === 'completed') return null;
  const payload = event.payload;
  const nested = payload.approval;
  const value =
    nested && typeof nested === 'object' ? (nested as Record<string, unknown>) : payload;
  if (typeof value.id !== 'string') return null;
  return {
    id: value.id,
    threadId: event.threadId,
    turnId: typeof event.turnId === 'string' ? event.turnId : null,
    rpcRequestId:
      typeof value.rpcRequestId === 'number' || typeof value.rpcRequestId === 'string'
        ? value.rpcRequestId
        : value.id,
    method: typeof value.method === 'string' ? value.method : 'approval',
    summary: typeof value.summary === 'string' ? value.summary : 'Codex запрашивает разрешение',
    details:
      value.details && typeof value.details === 'object'
        ? (value.details as Record<string, unknown>)
        : {},
    status: 'pending',
    createdAt: event.createdAt,
  };
}

function approvalEventId(event: SafeEvent): string | null {
  const nested = event.payload.approval;
  const value =
    nested && typeof nested === 'object' ? (nested as Record<string, unknown>) : event.payload;
  return typeof value.id === 'string' ? value.id : null;
}

interface UserInputRequest {
  id: string;
  questions: UserInputQuestion[];
}

interface PermissionRequest {
  id: string;
  cwd: string;
  reason: string | null;
  permissions: Record<string, unknown>;
}

function requestPayload(event: SafeEvent): Record<string, unknown> | null {
  const request = event.payload.request;
  return request && typeof request === 'object' ? (request as Record<string, unknown>) : null;
}

function requestEventId(event: SafeEvent): string | null {
  const request = requestPayload(event);
  return request && typeof request.id === 'string' ? request.id : null;
}

function userInputRequestFrom(event: SafeEvent): UserInputRequest | null {
  if (event.kind !== 'user-input') return null;
  const request = requestPayload(event);
  if (!request || request.status !== 'pending' || typeof request.id !== 'string') return null;
  if (!Array.isArray(request.questions)) return null;
  const questions = request.questions.filter((question): question is UserInputQuestion => {
    if (!question || typeof question !== 'object') return false;
    const value = question as Record<string, unknown>;
    return (
      typeof value.id === 'string' &&
      typeof value.header === 'string' &&
      typeof value.question === 'string' &&
      (value.options === null || Array.isArray(value.options)) &&
      typeof value.isOther === 'boolean' &&
      typeof value.isSecret === 'boolean'
    );
  });
  return questions.length === request.questions.length ? { id: request.id, questions } : null;
}

function permissionRequestFrom(event: SafeEvent): PermissionRequest | null {
  if (event.kind !== 'permission-approval') return null;
  const request = requestPayload(event);
  if (!request || request.status !== 'pending' || typeof request.id !== 'string') return null;
  return {
    id: request.id,
    cwd: typeof request.cwd === 'string' ? request.cwd : 'Не указан',
    reason: typeof request.reason === 'string' ? request.reason : null,
    permissions:
      request.permissions && typeof request.permissions === 'object'
        ? (request.permissions as Record<string, unknown>)
        : {},
  };
}

function Login({ onLogin }: { onLogin: (session: Session) => void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      onLogin(await api.login(username, password));
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="login-shell">
      <form className="login-card" onSubmit={(event) => void submit(event)}>
        <div className="brand-mark" aria-hidden="true">
          C
        </div>
        <p className="eyebrow">PRIVATE WORKSPACE</p>
        <h1>Codex Server</h1>
        <p className="muted">Рабочее пространство на вашем Ubuntu-сервере</p>
        <label>
          Логин
          <input
            autoComplete="username"
            value={username}
            onChange={(event) => setUsername(event.target.value)}
            required
            autoFocus
          />
        </label>
        <label>
          Пароль
          <input
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            required
            minLength={12}
          />
        </label>
        {error && (
          <div className="notice error" role="alert">
            {error}
          </div>
        )}
        <button className="primary wide" disabled={busy}>
          {busy ? 'Входим…' : 'Войти'}
        </button>
      </form>
    </main>
  );
}

function CreateProjectForm({
  onCreate,
  onCancel,
}: {
  onCreate: (name: string, path: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [name, setName] = useState('');
  const [path, setPath] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    try {
      await onCreate(name, path);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="project-form" onSubmit={(event) => void submit(event)}>
      <label>
        Название
        <input value={name} onChange={(event) => setName(event.target.value)} required />
      </label>
      <label>
        Путь на сервере
        <input
          value={path}
          onChange={(event) => setPath(event.target.value)}
          placeholder="/srv/projects/app"
          required
        />
      </label>
      <div className="button-row">
        <button className="primary" disabled={busy}>
          Добавить
        </button>
        <button type="button" className="ghost" onClick={onCancel}>
          Отмена
        </button>
      </div>
    </form>
  );
}

function ContextMenu({
  label,
  children,
  disabled = false,
}: {
  label: string;
  children: (close: () => void) => ReactNode;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState({ top: 0, left: 8 });
  const rootRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const closeOutside = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!rootRef.current?.contains(target) && !menuRef.current?.contains(target)) setOpen(false);
    };
    document.addEventListener('mousedown', closeOutside);
    return () => document.removeEventListener('mousedown', closeOutside);
  }, [open]);

  return (
    <div
      className="row-menu"
      ref={rootRef}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          setOpen(false);
          rootRef.current?.querySelector<HTMLButtonElement>('.menu-trigger')?.focus();
        }
      }}
    >
      <button
        type="button"
        className="icon-button menu-trigger"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={(event) => {
          if (!open) {
            const rect = event.currentTarget.getBoundingClientRect();
            setPosition({
              top: rect.bottom + 4,
              left: Math.max(8, Math.min(window.innerWidth - 188, rect.right - 180)),
            });
          }
          setOpen((value) => !value);
        }}
      >
        ⋯
      </button>
      {open &&
        createPortal(
          <div className="menu-popover" role="menu" style={position} ref={menuRef}>
            {children(() => setOpen(false))}
          </div>,
          document.body,
        )}
    </div>
  );
}

function NavigationSidebar({
  projects,
  threads,
  recentThreads,
  selectedProjectId,
  selectedThreadId,
  archived,
  onSelectProject,
  onSelectThread,
  onNew,
  onNewInProject,
  onShowArchived,
  onArchive,
  onRestore,
  onRename,
  onBack,
  onCreate,
  archivedProjectsOpen,
  archivedProjects,
  archivedProjectsLoading,
  archivedProjectsError,
  restoringProjectIds,
  onOpenArchivedProjects,
  onCloseArchivedProjects,
  onArchiveProject,
  onRestoreProject,
  onLogout,
  menu,
  onOpenSettings,
  settingsButtonRef,
  username,
  disabled,
  newChatDisabled,
  mobileOpen,
  onMobileClose,
}: {
  projects: Project[];
  threads: Thread[];
  recentThreads: Thread[];
  selectedProjectId: string | null;
  selectedThreadId: string | null;
  archived: boolean;
  onSelectProject: (id: string) => void;
  onSelectThread: (projectId: string, threadId: string) => void;
  onNew: () => void;
  onNewInProject: (projectId: string) => void;
  onShowArchived: (id: string) => void;
  onArchive: (id: string) => void;
  onRestore: (id: string) => void;
  onRename: (id: string, name: string) => Promise<void>;
  onBack: () => void;
  onCreate: (name: string, path: string) => Promise<void>;
  archivedProjectsOpen: boolean;
  archivedProjects: Project[];
  archivedProjectsLoading: boolean;
  archivedProjectsError: string | null;
  restoringProjectIds: ReadonlySet<string>;
  onOpenArchivedProjects: () => void;
  onCloseArchivedProjects: () => void;
  onArchiveProject: (id: string) => void;
  onRestoreProject: (id: string) => void;
  onLogout: () => void;
  menu: MenuProps;
  onOpenSettings: () => void;
  settingsButtonRef: RefObject<HTMLButtonElement | null>;
  username: string;
  disabled: boolean;
  newChatDisabled: boolean;
  mobileOpen: boolean;
  onMobileClose: () => void;
}) {
  const [creating, setCreating] = useState(false);
  const [renameTarget, setRenameTarget] = useState<Thread | null>(null);
  const archivedProjectsTriggerRef = useRef<HTMLButtonElement>(null);
  const archivedProjectsWasOpenRef = useRef(false);
  const [expandedProjectId, setExpandedProjectId] = useState<string | null>(selectedProjectId);
  useEffect(() => {
    setExpandedProjectId((current) => {
      if (selectedProjectId) return selectedProjectId;
      return current && projects.some((project) => project.id === current) ? current : null;
    });
  }, [projects, selectedProjectId]);
  useEffect(() => {
    if (archivedProjectsWasOpenRef.current && !archivedProjectsOpen) {
      archivedProjectsTriggerRef.current?.focus();
    }
    archivedProjectsWasOpenRef.current = archivedProjectsOpen;
  }, [archivedProjectsOpen]);

  const threadRows = (items: Thread[], showProject: boolean, archivedRows = false) =>
    items.map((thread) => {
      const project = projects.find((candidate) => candidate.id === thread.projectId);
      const running = thread.status === 'active';
      const displayName = thread.name || thread.preview || 'Новый чат';
      return (
        <div
          className={`thread-row ${thread.id === selectedThreadId ? 'selected' : ''}`}
          key={thread.id}
        >
          <button
            aria-label={`${showProject ? 'Открыть недавний чат' : 'Открыть чат проекта'} ${displayName}${running ? ' — в работе' : ''}`}
            onClick={() => onSelectThread(thread.projectId, thread.id)}
            disabled={disabled}
          >
            <span className="thread-row-title">
              <strong>{displayName}</strong>
              {running && <span className="thread-running-dot" aria-hidden="true" />}
            </span>
            <small>
              {showProject && project ? `${project.name} · ` : ''}
              {new Date(thread.updatedAt).toLocaleString('ru')}
            </small>
          </button>
          <ContextMenu
            label={`${showProject ? 'Меню недавнего чата' : 'Меню чата проекта'} ${thread.name || thread.preview || 'Новый чат'}`}
            disabled={disabled}
          >
            {(close) => (
              <>
                <button
                  role="menuitem"
                  onClick={() => {
                    close();
                    setRenameTarget(thread);
                  }}
                >
                  Переименовать
                </button>
                <button
                  role="menuitem"
                  onClick={() => {
                    close();
                    if (archivedRows) onRestore(thread.id);
                    else onArchive(thread.id);
                  }}
                >
                  {archivedRows ? 'Восстановить чат' : 'Архивировать чат'}
                </button>
              </>
            )}
          </ContextMenu>
        </div>
      );
    });

  return (
    <aside
      id="workspace-navigation"
      className={`navigation-sidebar ${mobileOpen ? 'mobile-open' : ''}`}
      aria-label="Навигация"
    >
      <div className="app-brand">
        <span className="mini-mark">C</span>
        <strong>Codex Server</strong>
        <button
          className="mobile-nav-close"
          type="button"
          onClick={onMobileClose}
          aria-label="Закрыть навигацию"
        >
          ×
        </button>
      </div>
      <div className="navigation-scroll">
        <button
          className="new-chat-button"
          onClick={onNew}
          disabled={!projects.length || disabled || newChatDisabled}
        >
          <span aria-hidden="true">＋</span>
          Новый чат
        </button>
        <div className="section-heading">
          <span>Проекты</span>
          <span className="section-heading-actions">
            <button
              ref={archivedProjectsTriggerRef}
              className="icon-button"
              onClick={onOpenArchivedProjects}
              aria-label="Открыть архив проектов"
              title="Архив проектов"
              disabled={disabled}
            >
              ◫
            </button>
            <button
              className="icon-button"
              onClick={() => setCreating(true)}
              aria-label="Добавить проект"
              disabled={disabled}
            >
              ＋
            </button>
          </span>
        </div>
        {creating && (
          <CreateProjectForm
            onCreate={async (name, path) => {
              await onCreate(name, path);
              setCreating(false);
            }}
            onCancel={() => setCreating(false)}
          />
        )}
        <nav className="project-list" aria-label="Проекты">
          {projects.map((project) => (
            <div className="project-group" key={project.id}>
              <div className={`project-row ${project.id === selectedProjectId ? 'selected' : ''}`}>
                <button
                  className="project-button"
                  aria-expanded={expandedProjectId === project.id}
                  onClick={() => {
                    const next = expandedProjectId === project.id ? null : project.id;
                    setExpandedProjectId(next);
                    if (next) onSelectProject(project.id);
                  }}
                  disabled={disabled}
                >
                  <span className="project-chevron" aria-hidden="true">
                    {expandedProjectId === project.id ? '⌄' : '›'}
                  </span>
                  <span>
                    <strong>{project.name}</strong>
                    <small>{project.path}</small>
                  </span>
                </button>
                <button
                  className="icon-button subtle"
                  aria-label={`Новый чат в проекте ${project.name}`}
                  title="Новый чат в проекте"
                  disabled={disabled || newChatDisabled}
                  onClick={() => onNewInProject(project.id)}
                >
                  ＋
                </button>
                <ContextMenu label={`Меню проекта ${project.name}`} disabled={disabled}>
                  {(close) => (
                    <>
                      <button
                        role="menuitem"
                        onClick={() => {
                          close();
                          setExpandedProjectId(project.id);
                          onShowArchived(project.id);
                        }}
                      >
                        Архивированные чаты
                      </button>
                      <button
                        role="menuitem"
                        onClick={() => {
                          close();
                          onArchiveProject(project.id);
                        }}
                      >
                        Архивировать проект
                      </button>
                    </>
                  )}
                </ContextMenu>
              </div>
              {expandedProjectId === project.id && project.id === selectedProjectId && (
                <div className="project-threads">
                  {archived && (
                    <div className="archive-heading">
                      <span>Архив</span>
                      <button className="ghost" onClick={onBack} disabled={disabled}>
                        Назад
                      </button>
                    </div>
                  )}
                  {threadRows(threads, false, archived)}
                  {!threads.length && (
                    <p className="empty-hint">
                      {archived ? 'Архив пуст.' : 'Здесь пока нет чатов.'}
                    </p>
                  )}
                </div>
              )}
            </div>
          ))}
        </nav>
        {!projects.length && !creating && (
          <p className="empty-hint">Добавьте первый проект на сервере.</p>
        )}
        <div className="section-heading recent-heading">
          <span>Недавние</span>
        </div>
        <nav className="recent-list" aria-label="Недавние чаты">
          {threadRows(recentThreads, true)}
          {!recentThreads.length && <p className="empty-hint">Недавних чатов пока нет.</p>}
        </nav>
      </div>
      <AccountMenu
        {...menu}
        trigger={settingsButtonRef}
        username={username}
        onSettings={onOpenSettings}
        onLogout={onLogout}
      />
      {renameTarget && (
        <RenameThreadDialog
          thread={renameTarget}
          onCancel={() => setRenameTarget(null)}
          onRename={async (name) => {
            await onRename(renameTarget.id, name);
            setRenameTarget(null);
          }}
        />
      )}
      {archivedProjectsOpen && (
        <ArchivedProjectsDialog
          projects={archivedProjects}
          loading={archivedProjectsLoading}
          error={archivedProjectsError}
          restoringProjectIds={restoringProjectIds}
          onRestore={onRestoreProject}
          onClose={onCloseArchivedProjects}
        />
      )}
    </aside>
  );
}

function ArchivedProjectsDialog({
  projects,
  loading,
  error,
  restoringProjectIds,
  onRestore,
  onClose,
}: {
  projects: Project[];
  loading: boolean;
  error: string | null;
  restoringProjectIds: ReadonlySet<string>;
  onRestore: (id: string) => void;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => closeRef.current?.focus(), []);

  return createPortal(
    <div
      className="dialog-backdrop"
      onMouseDown={(event) => event.target === event.currentTarget && onClose()}
    >
      <section
        ref={dialogRef}
        className="archived-projects-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="archived-projects-title"
        aria-busy={loading}
        tabIndex={-1}
        onKeyDown={(event) => {
          if (event.key === 'Escape') onClose();
          if (event.key !== 'Tab') return;
          const controls = dialogRef.current?.querySelectorAll<HTMLElement>(
            'button:not(:disabled), [href], input:not(:disabled), [tabindex]:not([tabindex="-1"])',
          );
          if (!controls?.length) return;
          const first = controls[0];
          const last = controls[controls.length - 1];
          if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last?.focus();
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first?.focus();
          }
        }}
      >
        <header>
          <div>
            <h2 id="archived-projects-title">Архив проектов</h2>
            <p>Архивные проекты скрыты вместе со своими чатами из основной навигации.</p>
          </div>
          <button
            ref={closeRef}
            className="icon-button"
            onClick={onClose}
            aria-label="Закрыть архив проектов"
          >
            ×
          </button>
        </header>
        {loading && (
          <p className="empty-hint" role="status">
            Загружаем архив проектов…
          </p>
        )}
        {!loading && error && (
          <div className="notice error" role="alert">
            {error}
          </div>
        )}
        {!loading && !error && !projects.length && (
          <p className="empty-hint">Архив проектов пуст.</p>
        )}
        {!loading && !error && projects.length > 0 && (
          <ul className="archived-project-list">
            {projects.map((project) => {
              const restoring = restoringProjectIds.has(project.id);
              return (
                <li key={project.id}>
                  <span>
                    <strong>{project.name}</strong>
                    <small>{project.path}</small>
                  </span>
                  <button
                    className="secondary"
                    disabled={restoring}
                    onClick={() => onRestore(project.id)}
                  >
                    {restoring ? 'Восстанавливаем…' : 'Восстановить'}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>,
    document.body,
  );
}

function RenameThreadDialog({
  thread,
  onRename,
  onCancel,
}: {
  thread: Thread;
  onRename: (name: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [name, setName] = useState(thread.name || thread.preview || '');
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => inputRef.current?.select(), []);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    try {
      await onRename(name.trim());
    } finally {
      setBusy(false);
    }
  }

  return createPortal(
    <div
      className="dialog-backdrop"
      onMouseDown={(event) => event.target === event.currentTarget && onCancel()}
    >
      <form
        className="rename-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="rename-thread-title"
        onSubmit={(event) => void submit(event)}
        onKeyDown={(event) => event.key === 'Escape' && onCancel()}
      >
        <h2 id="rename-thread-title">Переименовать чат</h2>
        <label>
          Название
          <input
            ref={inputRef}
            value={name}
            onChange={(event) => setName(event.target.value)}
            maxLength={200}
            required
          />
        </label>
        <div className="button-row">
          <button className="primary" disabled={busy || !name.trim()}>
            {busy ? 'Сохраняем…' : 'Сохранить'}
          </button>
          <button type="button" className="ghost" onClick={onCancel} disabled={busy}>
            Отмена
          </button>
        </div>
      </form>
    </div>,
    document.body,
  );
}

function ContinueThreadDialog({
  draft,
  loading,
  creating,
  error,
  onConfirm,
  onClose,
}: {
  draft: ThreadContinuationDraft | null;
  loading: boolean;
  creating: boolean;
  error: string | null;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const insufficient = draft?.completeness === 'insufficient' || !draft?.text.trim();

  useEffect(() => closeRef.current?.focus(), []);

  return createPortal(
    <div
      className="dialog-backdrop"
      onMouseDown={(event) => event.target === event.currentTarget && !creating && onClose()}
    >
      <section
        ref={dialogRef}
        className="continue-thread-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="continue-thread-title"
        aria-busy={loading || creating}
        tabIndex={-1}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && !creating) onClose();
          if (event.key !== 'Tab') return;
          const controls = dialogRef.current?.querySelectorAll<HTMLElement>(
            'button:not(:disabled), textarea:not(:disabled), [href], [tabindex]:not([tabindex="-1"])',
          );
          if (!controls?.length) return;
          const first = controls[0];
          const last = controls[controls.length - 1];
          if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last?.focus();
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first?.focus();
          }
        }}
      >
        <header>
          <div>
            <h2 id="continue-thread-title">Продолжить в новом чате</h2>
            <p>Создадим чистый чат и перенесём только краткий контекст. Старый чат не изменится.</p>
          </div>
          <button
            ref={closeRef}
            className="icon-button"
            type="button"
            disabled={creating}
            onClick={onClose}
            aria-label="Закрыть перенос в новый чат"
          >
            ×
          </button>
        </header>
        {loading && (
          <p className="empty-hint" role="status">
            Подготавливаем краткий контекст…
          </p>
        )}
        {error && (
          <div className="notice error" role="alert">
            {error}
          </div>
        )}
        {!loading && draft && (
          <>
            {draft.completeness === 'local-fallback' && (
              <div className="notice warning" role="status">
                Контекст собран из сохранённой истории: свежая сверка с Codex сейчас недоступна.
              </div>
            )}
            {draft.warnings.map((warning) => (
              <div className="notice warning" role="status" key={warning}>
                {warning}
              </div>
            ))}
            {insufficient ? (
              <p className="empty-hint">
                В этом чате пока недостаточно доступной истории для безопасного переноса.
              </p>
            ) : (
              <label className="continuation-preview">
                Контекст для нового чата
                <textarea readOnly value={draft.text} aria-label="Контекст для нового чата" />
              </label>
            )}
          </>
        )}
        <footer>
          <button className="secondary" type="button" disabled={creating} onClick={onClose}>
            Отмена
          </button>
          <button
            className="primary"
            type="button"
            disabled={loading || creating || insufficient}
            onClick={onConfirm}
          >
            {creating ? 'Создаём…' : 'Создать новый чат'}
          </button>
        </footer>
      </section>
    </div>,
    document.body,
  );
}

function ApprovalCard({
  approval,
  onResolve,
}: {
  approval: PendingApproval;
  onResolve: (decision: 'accept' | 'acceptForSession' | 'decline' | 'cancel') => void;
}) {
  return (
    <section className="approval-card" aria-label="Запрос разрешения">
      <div className="approval-icon">!</div>
      <div>
        <p className="eyebrow">ТРЕБУЕТСЯ РЕШЕНИЕ</p>
        <h3>{approval.summary}</h3>
        {Object.keys(approval.details).length > 0 && (
          <pre>{JSON.stringify(approval.details, null, 2)}</pre>
        )}
        <div className="button-row">
          <button className="primary" onClick={() => onResolve('accept')}>
            Разрешить
          </button>
          <button className="secondary" onClick={() => onResolve('acceptForSession')}>
            На сессию
          </button>
          <button className="danger" onClick={() => onResolve('decline')}>
            Отклонить
          </button>
        </div>
      </div>
    </section>
  );
}

const OTHER_VALUE = '__other__';

function UserInputCard({
  request,
  onResolve,
}: {
  request: UserInputRequest;
  onResolve: (answers: ResolveUserInputRequest['answers']) => Promise<void>;
}) {
  const [selections, setSelections] = useState<Record<string, string>>({});
  const [typedAnswers, setTypedAnswers] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  function answerFor(question: UserInputQuestion): string {
    if (question.options?.length) {
      const selected = selections[question.id] ?? '';
      return selected === OTHER_VALUE ? (typedAnswers[question.id] ?? '') : selected;
    }
    return typedAnswers[question.id] ?? '';
  }

  const incomplete = request.questions.some((question) => !answerFor(question).trim());

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (incomplete || busy) return;
    const answers = Object.fromEntries(
      request.questions.map((question) => [question.id, { answers: [answerFor(question).trim()] }]),
    );
    setTypedAnswers((current) => {
      const next = { ...current };
      for (const question of request.questions) {
        if (question.isSecret) delete next[question.id];
      }
      return next;
    });
    setBusy(true);
    try {
      await onResolve(answers);
    } catch {
      // The workspace surfaces the request error and leaves the card available for retry.
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="approval-card interaction-card"
      aria-label="Вопросы Codex"
      onSubmit={(event) => void submit(event)}
    >
      <div className="approval-icon">?</div>
      <div className="interaction-content">
        <p className="eyebrow">НУЖЕН ВАШ ОТВЕТ</p>
        {request.questions.map((question) => {
          const useTypedAnswer =
            !question.options?.length || selections[question.id] === OTHER_VALUE;
          return (
            <fieldset className="question-field" key={question.id}>
              <legend>{question.header}</legend>
              <p>{question.question}</p>
              {question.options?.map((option) => (
                <label className="choice-row" key={option.label}>
                  <input
                    type="radio"
                    name={`${request.id}-${question.id}`}
                    value={option.label}
                    checked={selections[question.id] === option.label}
                    onChange={() =>
                      setSelections((current) => ({ ...current, [question.id]: option.label }))
                    }
                  />
                  <span>
                    <strong>{option.label}</strong>
                    {option.description && <small>{option.description}</small>}
                  </span>
                </label>
              ))}
              {question.isOther && question.options?.length ? (
                <label className="choice-row">
                  <input
                    type="radio"
                    name={`${request.id}-${question.id}`}
                    value={OTHER_VALUE}
                    checked={selections[question.id] === OTHER_VALUE}
                    onChange={() =>
                      setSelections((current) => ({ ...current, [question.id]: OTHER_VALUE }))
                    }
                  />
                  <span>Другое</span>
                </label>
              ) : null}
              {useTypedAnswer && (
                <input
                  aria-label={`${question.header}: ответ`}
                  type={question.isSecret ? 'password' : 'text'}
                  autoComplete={question.isSecret ? 'off' : undefined}
                  maxLength={8_000}
                  value={typedAnswers[question.id] ?? ''}
                  onChange={(event) =>
                    setTypedAnswers((current) => ({
                      ...current,
                      [question.id]: event.target.value,
                    }))
                  }
                />
              )}
            </fieldset>
          );
        })}
        <button className="primary" disabled={incomplete || busy}>
          {busy ? 'Отправляем…' : 'Ответить'}
        </button>
      </div>
    </form>
  );
}

const permissionLabels: Record<string, string> = {
  filesystem: 'Файловая система',
  fileSystem: 'Файловая система',
  network: 'Сеть',
  read: 'Чтение',
  write: 'Запись',
  paths: 'Пути',
  roots: 'Каталоги',
  enabled: 'Доступ',
};

function permissionValue(value: unknown): string {
  if (typeof value === 'boolean') return value ? 'разрешено' : 'не запрошено';
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (Array.isArray(value)) return value.map(permissionValue).join(', ');
  if (value && typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>)
      .map(([key, nested]) => `${permissionLabels[key] ?? key}: ${permissionValue(nested)}`)
      .join('; ');
  }
  return 'не указано';
}

function PermissionCard({
  request,
  onResolve,
}: {
  request: PermissionRequest;
  onResolve: (decision: 'grant' | 'deny') => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);

  async function resolve(decision: 'grant' | 'deny') {
    setBusy(true);
    try {
      await onResolve(decision);
    } catch {
      // The workspace surfaces the request error and leaves the card available for retry.
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="approval-card interaction-card" aria-label="Запрос дополнительных прав">
      <div className="approval-icon">!</div>
      <div className="interaction-content">
        <p className="eyebrow">ДОПОЛНИТЕЛЬНЫЕ ПРАВА</p>
        <h3>{request.reason ?? 'Codex запрашивает дополнительные права'}</h3>
        <p className="permission-cwd">
          Рабочий каталог: <code>{request.cwd}</code>
        </p>
        <dl className="permission-list">
          {Object.entries(request.permissions).map(([name, value]) => (
            <div key={name}>
              <dt>{permissionLabels[name] ?? name}</dt>
              <dd>{permissionValue(value)}</dd>
            </div>
          ))}
        </dl>
        <div className="button-row">
          <button className="primary" disabled={busy} onClick={() => void resolve('grant')}>
            Разрешить один раз
          </button>
          <button className="danger" disabled={busy} onClick={() => void resolve('deny')}>
            Отклонить
          </button>
        </div>
      </div>
    </section>
  );
}

function ActivityEvent({ event }: { event: SafeEvent }) {
  const preview = eventPreview(event);
  const details = eventText(event);
  const hasDetails = details !== `${event.kind}: ${event.phase}` && details !== preview;
  const content = (
    <>
      <span className="activity-dot" aria-hidden="true" />
      <span className="activity-title">{eventTitle(event)}</span>
      {preview && <small>{preview}</small>}
      <time className="event-time" dateTime={event.createdAt}>
        {formatEventDateTime(event.createdAt)}
      </time>
    </>
  );
  return hasDetails ? (
    <details className={`activity-row ${event.kind}`} open={event.kind === 'error'}>
      <summary>{content}</summary>
      <pre>{details}</pre>
    </details>
  ) : (
    <div className={`activity-row ${event.kind}`}>
      <div className="activity-line">{content}</div>
    </div>
  );
}

function ActivityGroup({
  events,
  anchorId,
}: {
  events: SafeEvent[];
  anchorId: string | undefined;
}) {
  const [expanded, setExpanded] = useState(false);
  const firstEvent = events[0];
  if (!firstEvent) return null;
  const visibleEvents = expanded ? events : events.slice(-3);
  const duration = formatDuration(firstEvent.createdAt, events.at(-1)?.createdAt ?? null);

  return (
    <section
      className="activity-group"
      aria-label={`Ход работы: ${events.length} действий`}
      id={anchorId}
      tabIndex={anchorId ? -1 : undefined}
    >
      <button
        className="activity-group-toggle"
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((current) => !current)}
      >
        <span>Ход работы</span>
        <small>
          {events.length} действий · {duration}
        </small>
        <i aria-hidden="true">{expanded ? '⌃' : '⌄'}</i>
      </button>
      <div className="activity-group-items">
        {visibleEvents.map((event) => (
          <ActivityEvent event={event} key={event.id} />
        ))}
      </div>
      {!expanded && events.length > 3 && (
        <p className="activity-group-hint">Показаны 3 последних действия</p>
      )}
    </section>
  );
}

function Transcript({
  events,
  serverTurnNavigation,
  onNavigateTurn,
  loadingTurnNavigationKey,
  onPreviewImage,
}: {
  events: SafeEvent[];
  serverTurnNavigation: TurnNavigationEntry[] | null;
  onNavigateTurn: (target: {
    key: string;
    anchorId: string;
    turnId: string | null;
    label: string;
    requiresHistoryRestore: boolean;
    serverBacked: boolean;
    navigationId: number | null;
  }) => void;
  loadingTurnNavigationKey: string | null;
  onPreviewImage: (image: PreviewImage) => void;
}) {
  const displayEvents = useMemo(() => {
    const output: SafeEvent[] = [];
    const startedActivities = new Map<string, SafeEvent>();
    const finishedActivities = new Set(
      events
        .filter((event) => event.phase === 'completed' || event.phase === 'failed')
        .map(eventIdentity)
        .filter((identity): identity is string => identity !== null),
    );
    for (const sourceEvent of events) {
      const sourceIdentity = eventIdentity(sourceEvent);
      if (sourceEvent.phase === 'started' && sourceIdentity)
        startedActivities.set(sourceIdentity, sourceEvent);
      const started = sourceIdentity ? startedActivities.get(sourceIdentity) : null;
      const event =
        started && (sourceEvent.phase === 'completed' || sourceEvent.phase === 'failed')
          ? {
              ...sourceEvent,
              payload: mergeActivityPayload(started.payload, sourceEvent.payload),
            }
          : sourceEvent;
      if (
        event.kind === 'approval' ||
        event.kind === 'user-input' ||
        event.kind === 'permission-approval' ||
        event.kind === 'thread' ||
        event.kind === 'usage' ||
        (event.kind === 'turn' &&
          event.phase !== 'failed' &&
          event.payload.status !== 'interruptRequested')
      )
        continue;
      const identity = eventIdentity(event);
      if (event.phase === 'started' && identity && finishedActivities.has(identity)) continue;
      if (event.kind === 'tool' && event.phase !== 'failed' && !eventPreview(event)) continue;
      if (event.kind === 'agent-message' && event.phase === 'delta') {
        const previous = output.at(-1);
        if (previous?.kind === 'agent-message' && previous.turnId === event.turnId) {
          output[output.length - 1] = {
            ...event,
            payload: { text: `${eventText(previous)}${eventText(event)}` },
          };
          continue;
        }
      }
      output.push(event);
    }
    return output;
  }, [events]);
  const turnCompletionById = useMemo(() => turnCompletionStates(events), [events]);
  const completedTurnIds = useMemo(
    () =>
      new Set(
        [...turnCompletionById.entries()]
          .filter(([, state]) => state === 'completed')
          .map(([turnId]) => turnId),
      ),
    [turnCompletionById],
  );
  const generatedFilesByTurnId = useMemo(() => {
    const filesByTurn = new Map<string, Map<string, true>>();
    for (const event of events) {
      if (!event.turnId) continue;
      const changes = generatedFileChanges(event);
      if (!changes.length) continue;
      const turnFiles = filesByTurn.get(event.turnId) ?? new Map<string, true>();
      for (const change of changes) {
        if (change.removed) turnFiles.delete(change.path);
        else turnFiles.set(change.path, true);
      }
      filesByTurn.set(event.turnId, turnFiles);
    }
    const result = new Map<string, string[]>();
    for (const [turnId, paths] of filesByTurn) {
      result.set(turnId, [...paths.keys()]);
    }
    return result;
  }, [events]);
  const finalAgentMessageIds = useMemo(() => {
    const result = new Set<number>();
    const legacyCandidates = new Map<string, number>();
    for (const event of displayEvents) {
      if (event.kind !== 'agent-message' || event.phase !== 'completed') continue;
      const messagePhase = agentMessagePhase(event);
      if (messagePhase === 'final_answer' && event.turnId && completedTurnIds.has(event.turnId)) {
        result.add(event.id);
      }
      if (messagePhase === null && event.turnId && completedTurnIds.has(event.turnId)) {
        legacyCandidates.set(event.turnId, event.id);
      }
    }
    for (const id of legacyCandidates.values()) result.add(id);
    return result;
  }, [completedTurnIds, displayEvents]);
  const summarizedTurnIds = useMemo(() => {
    const result = new Set<string>();
    for (const event of displayEvents) {
      if (
        event.turnId &&
        completedTurnIds.has(event.turnId) &&
        finalAgentMessageIds.has(event.id)
      ) {
        result.add(event.turnId);
      }
    }
    return result;
  }, [completedTurnIds, displayEvents, finalAgentMessageIds]);
  const visibleEvents = useMemo(
    () =>
      displayEvents.filter((event) => {
        if (!event.turnId || !summarizedTurnIds.has(event.turnId)) return true;
        return event.kind === 'user-message' || finalAgentMessageIds.has(event.id);
      }),
    [displayEvents, finalAgentMessageIds, summarizedTurnIds],
  );
  const turnNavigation = useMemo(() => {
    const retainedUserMessages: SafeEvent[] = [];
    const firstVisibleByTurn = new Map<string, SafeEvent>();
    for (const event of visibleEvents) {
      if (event.turnId && !firstVisibleByTurn.has(event.turnId)) {
        firstVisibleByTurn.set(event.turnId, event);
      }
      if (event.kind === 'user-message') retainedUserMessages.push(event);
    }
    const messageLabel = (event: SafeEvent) => turnNavigationLabel(eventText(event));
    if (!serverTurnNavigation) {
      return retainedUserMessages.map((event) => ({
        key: `event-turn-${event.id}`,
        anchorId: `turn-message-${event.id}`,
        turnId: event.turnId,
        label: messageLabel(event),
        requiresHistoryRestore: false,
        serverBacked: false,
        navigationId: null,
      }));
    }
    const claimedMessageIds = new Set<number>();
    const navigation: Array<{
      key: string;
      anchorId: string;
      turnId: string | null;
      label: string;
      requiresHistoryRestore: boolean;
      serverBacked: boolean;
      navigationId: number | null;
    }> = serverTurnNavigation.map((entry) => {
      const exactMessage = retainedUserMessages.find(
        (event) =>
          !claimedMessageIds.has(event.id) &&
          event.turnId === entry.turnId &&
          messageLabel(event) === entry.label,
      );
      if (exactMessage) {
        claimedMessageIds.add(exactMessage.id);
        const hasLoadedFinal = visibleEvents.some(
          (event) => event.turnId === entry.turnId && finalAgentMessageIds.has(event.id),
        );
        return {
          key: `server-turn-${entry.id}`,
          anchorId: `turn-message-${exactMessage.id}`,
          turnId: entry.turnId,
          label: entry.label,
          requiresHistoryRestore:
            !turnCompletionById.has(entry.turnId) ||
            (completedTurnIds.has(entry.turnId) && !hasLoadedFinal),
          serverBacked: true,
          navigationId: entry.id,
        };
      }
      const firstVisible = firstVisibleByTurn.get(entry.turnId);
      const anchorId = firstVisible
        ? firstVisible.kind === 'user-message'
          ? `turn-message-${firstVisible.id}`
          : `turn-retained-${firstVisible.id}`
        : 'transcript-start';
      return {
        key: `server-turn-${entry.id}`,
        anchorId,
        turnId: entry.turnId,
        label: entry.label,
        requiresHistoryRestore: true,
        serverBacked: true,
        navigationId: entry.id,
      };
    });
    for (const event of retainedUserMessages) {
      if (claimedMessageIds.has(event.id)) continue;
      navigation.push({
        key: `event-turn-${event.id}`,
        anchorId: `turn-message-${event.id}`,
        turnId: event.turnId,
        label: messageLabel(event),
        requiresHistoryRestore: false,
        serverBacked: false,
        navigationId: null,
      });
    }
    return navigation;
  }, [
    completedTurnIds,
    finalAgentMessageIds,
    serverTurnNavigation,
    turnCompletionById,
    visibleEvents,
  ]);
  const showTurnNavigation =
    turnNavigation.length > 1 || turnNavigation.some((turn) => turn.requiresHistoryRestore);
  const retainedTurnAnchorIds = useMemo(
    () => new Set(turnNavigation.map((turn) => turn.anchorId)),
    [turnNavigation],
  );
  const blocks = useMemo(() => {
    const output: Array<
      { type: 'message'; event: SafeEvent } | { type: 'activities'; events: SafeEvent[] }
    > = [];
    for (const event of visibleEvents) {
      if (event.kind === 'user-message' || event.kind === 'agent-message') {
        output.push({ type: 'message', event });
        continue;
      }
      const previous = output.at(-1);
      if (previous?.type === 'activities' && previous.events.at(-1)?.turnId === event.turnId) {
        previous.events.push(event);
      } else {
        output.push({ type: 'activities', events: [event] });
      }
    }
    return output;
  }, [visibleEvents]);

  if (!visibleEvents.length && !turnNavigation.length) {
    return (
      <div className="welcome-state">
        <div className="welcome-orb">C</div>
        <h2>Что будем делать?</h2>
        <p>Опишите задачу — Codex выполнит её непосредственно на сервере.</p>
      </div>
    );
  }

  return (
    <div className={`transcript-shell${showTurnNavigation ? ' has-turn-navigation' : ''}`}>
      {showTurnNavigation && (
        <nav className="turn-navigation" aria-label="Переходы по задачам">
          {turnNavigation.map((turn, index) => (
            <button
              className="turn-jump"
              type="button"
              key={turn.key}
              aria-label={`Перейти к задаче ${index + 1}: ${turn.label}`}
              title={turn.label}
              data-preview={turn.label}
              aria-busy={loadingTurnNavigationKey === turn.key}
              disabled={loadingTurnNavigationKey !== null}
              onClick={() => onNavigateTurn(turn)}
            >
              <span aria-hidden="true" />
            </button>
          ))}
        </nav>
      )}
      <div id="transcript-start" className="transcript" aria-live="polite" tabIndex={-1}>
        {blocks.map((block) => {
          if (block.type === 'message') {
            const attachments = attachmentsFrom(block.event);
            const text = eventText(block.event);
            const finalAnswer = finalAgentMessageIds.has(block.event.id);
            const explicitAnswer = agentMessagePhase(block.event) === 'final_answer';
            const incompleteAnswerState =
              explicitAnswer && !finalAnswer && block.event.turnId
                ? (turnCompletionById.get(block.event.turnId) ?? 'active')
                : explicitAnswer && !finalAnswer
                  ? 'active'
                  : null;
            const incompleteAnswerLabel =
              incompleteAnswerState === 'failed'
                ? 'Ответ получен · задача завершилась с ошибкой'
                : incompleteAnswerState === 'interrupted'
                  ? 'Ответ получен · работа остановлена'
                  : incompleteAnswerState === 'active'
                    ? 'Ответ получен · работа продолжается'
                    : null;
            const generatedFiles =
              finalAnswer && block.event.turnId && completedTurnIds.has(block.event.turnId)
                ? (generatedFilesByTurnId.get(block.event.turnId) ?? [])
                : [];
            const explicitGeneratedFiles =
              finalAnswer && block.event.kind === 'agent-message'
                ? explicitGeneratedFilePaths(text)
                : new Set<string>();
            const fallbackGeneratedFiles = generatedFiles.filter(
              (path) => !explicitGeneratedFiles.has(path),
            );
            const turnAnchorId =
              block.event.kind === 'user-message' && block.event.turnId
                ? `turn-message-${block.event.id}`
                : retainedTurnAnchorIds.has(`turn-retained-${block.event.id}`)
                  ? `turn-retained-${block.event.id}`
                  : undefined;
            return (
              <article
                className={`message ${block.event.kind === 'user-message' ? 'user' : 'agent'}${finalAnswer ? ' final-answer' : incompleteAnswerLabel ? ' answer-in-progress' : ''}`}
                key={block.event.id}
                id={turnAnchorId}
                tabIndex={turnAnchorId ? -1 : undefined}
                aria-label={
                  finalAnswer
                    ? 'Итоговый ответ Codex'
                    : incompleteAnswerLabel
                      ? `${incompleteAnswerLabel} Codex`
                      : undefined
                }
              >
                <div className="message-meta">
                  <span className="message-role">
                    {block.event.kind === 'user-message'
                      ? block.event.payload.source === 'schedule'
                        ? '⏱ Расписание'
                        : 'Вы'
                      : 'Codex'}
                  </span>
                  {finalAnswer && (
                    <span className="final-answer-badge">
                      <span aria-hidden="true">✓</span> Итоговый ответ
                    </span>
                  )}
                  {incompleteAnswerLabel && (
                    <span className={`answer-state-badge ${incompleteAnswerState}`} role="status">
                      <span aria-hidden="true">
                        {incompleteAnswerState === 'active' ? '◌' : '!'}
                      </span>{' '}
                      {incompleteAnswerLabel}
                    </span>
                  )}
                  <time className="event-time" dateTime={block.event.createdAt}>
                    {formatEventDateTime(block.event.createdAt)}
                  </time>
                </div>
                {text &&
                  (block.event.kind === 'agent-message' ? (
                    <AgentMessageContent text={text} threadId={block.event.threadId} />
                  ) : (
                    <div className="message-text">{text}</div>
                  ))}
                {finalAnswer && (
                  <GeneratedFileLinks
                    threadId={block.event.threadId}
                    paths={fallbackGeneratedFiles}
                  />
                )}
                <AttachmentList attachments={attachments} onPreview={onPreviewImage} />
              </article>
            );
          }
          const firstEvent = block.events[0]!;
          const anchorId = retainedTurnAnchorIds.has(`turn-retained-${firstEvent.id}`)
            ? `turn-retained-${firstEvent.id}`
            : undefined;
          return (
            <ActivityGroup
              events={block.events}
              anchorId={anchorId}
              key={`activities-${firstEvent.id}`}
            />
          );
        })}
      </div>
    </div>
  );
}

const RESOURCE_STATE_LABELS: Record<ResourceLimitSnapshot['state'], string> = {
  applied: 'Применено',
  'pending-idle': 'Ожидает завершения текущих задач',
  applying: 'Применяется…',
  degraded: 'Не удалось применить',
};

function ResourceSettings({
  snapshot,
  busy,
  error,
  onRefresh,
  onSave,
  onApply,
}: {
  snapshot: ResourceLimitSnapshot | null;
  busy: boolean;
  error: string | null;
  onRefresh: () => void;
  onSave: (desired: ResourceLimitPolicy) => Promise<void>;
  onApply: () => Promise<void>;
}) {
  const [draft, setDraft] = useState<ResourceLimitPolicy | null>(snapshot?.desired ?? null);

  useEffect(() => setDraft(snapshot?.desired ?? null), [snapshot?.version]);

  if (!snapshot || !draft) return <p className="empty-hint compact">Загрузка ресурсов…</p>;

  const custom = draft.mode === 'custom';
  const normalizedDraft: ResourceLimitPolicy = custom
    ? draft
    : {
        mode: 'auto',
        cpuCores: null,
        memoryBytes: null,
        tasks: null,
        maxParallelAgents: null,
      };
  const dirty = JSON.stringify(normalizedDraft) !== JSON.stringify(snapshot.desired);
  const maxMemoryGiB = snapshot.capacity.memoryBytes / 1024 ** 3;
  const memoryGiB = draft.memoryBytes === null ? '' : draft.memoryBytes / 1024 ** 3;
  const safeAgentMaximum = Math.max(
    1,
    Math.min(
      8,
      Math.floor(draft.cpuCores ?? snapshot.effective.cpuCores),
      Math.floor(
        Math.max(0, (draft.memoryBytes ?? snapshot.effective.memoryBytes) - 2 * 1024 ** 3) /
          (3 * 1024 ** 3),
      ),
    ),
  );
  const fieldsValid =
    !custom ||
    (draft.cpuCores !== null &&
      draft.cpuCores > 0 &&
      draft.cpuCores <= snapshot.capacity.cpuCores &&
      draft.memoryBytes !== null &&
      draft.memoryBytes > 0 &&
      draft.memoryBytes <= snapshot.capacity.memoryBytes &&
      draft.tasks !== null &&
      draft.tasks >= 64 &&
      draft.tasks <= snapshot.capacity.tasks &&
      (draft.maxParallelAgents === null ||
        (draft.maxParallelAgents > 0 && draft.maxParallelAgents <= safeAgentMaximum)));

  const setNumber = (key: keyof ResourceLimitPolicy, value: string, multiplier = 1) => {
    const parsed = value === '' ? null : Number(value) * multiplier;
    setDraft((current) => (current ? { ...current, [key]: parsed } : current));
  };

  return (
    <section className="resource-settings" aria-labelledby="resource-settings-title">
      <div className="resource-heading">
        <div>
          <h3 id="resource-settings-title">Ресурсы задач Codex</h3>
          <small>Настройки хранятся на сервере и действуют на всех устройствах.</small>
        </div>
        <button className="text-button" type="button" onClick={onRefresh} disabled={busy}>
          Обновить
        </button>
      </div>
      <div className={`resource-state ${snapshot.state}`} role="status">
        <strong>{RESOURCE_STATE_LABELS[snapshot.state]}</strong>
        <span>
          Сейчас: {snapshot.effective.cpuCores.toLocaleString('ru')} CPU ·{' '}
          {formatResourceBytes(snapshot.effective.memoryBytes)} · {snapshot.effective.tasks}{' '}
          процессов · {snapshot.effective.maxParallelAgents} агентов
        </span>
      </div>
      <p className="resource-capacity">
        Доступно на машине: {snapshot.capacity.cpuCores.toLocaleString('ru')} CPU ·{' '}
        {formatResourceBytes(snapshot.capacity.memoryBytes)} ·{' '}
        {snapshot.capacity.tasks.toLocaleString('ru')} процессов. Автоматический режим не превышает
        этот потолок.
      </p>
      {snapshot.warning && <div className="notice warning">{snapshot.warning}</div>}
      {error && (
        <div className="notice error" role="alert">
          {error}
        </div>
      )}
      <fieldset className="resource-mode" disabled={busy}>
        <legend>Режим</legend>
        <label>
          <input
            type="radio"
            name="resource-mode"
            checked={draft.mode === 'auto'}
            onChange={() =>
              setDraft({
                mode: 'auto',
                cpuCores: null,
                memoryBytes: null,
                tasks: null,
                maxParallelAgents: null,
              })
            }
          />
          Автоматически — без дополнительного ограничения
        </label>
        <label>
          <input
            type="radio"
            name="resource-mode"
            checked={custom}
            onChange={() =>
              setDraft({
                mode: 'custom',
                cpuCores: snapshot.desired.cpuCores ?? snapshot.effective.cpuCores,
                memoryBytes: snapshot.desired.memoryBytes ?? snapshot.effective.memoryBytes,
                tasks: snapshot.desired.tasks ?? snapshot.effective.tasks,
                maxParallelAgents:
                  snapshot.desired.maxParallelAgents ?? snapshot.effective.maxParallelAgents,
              })
            }
          />
          Настроить вручную
        </label>
      </fieldset>
      {custom && (
        <div className="resource-fields">
          <label>
            CPU, ядер
            <input
              aria-label="Лимит CPU, ядер"
              type="number"
              min="0.25"
              max={snapshot.capacity.cpuCores}
              step="0.1"
              value={draft.cpuCores ?? ''}
              onChange={(event) => setNumber('cpuCores', event.target.value)}
              disabled={busy}
            />
            <small>Максимум: {snapshot.capacity.cpuCores.toLocaleString('ru')}</small>
          </label>
          <label>
            Память, ГБ
            <input
              aria-label="Лимит памяти, ГБ"
              type="number"
              min="0.1"
              max={maxMemoryGiB}
              step="0.1"
              value={memoryGiB}
              onChange={(event) => setNumber('memoryBytes', event.target.value, 1024 ** 3)}
              disabled={busy}
            />
            <small>
              Максимум: {formatResourceBytes(snapshot.capacity.memoryBytes)} · свободно{' '}
              {formatResourceBytes(snapshot.capacity.memoryAvailableBytes)}
            </small>
          </label>
          <label>
            Процессы
            <input
              aria-label="Лимит процессов"
              type="number"
              min="64"
              max={snapshot.capacity.tasks}
              step="1"
              value={draft.tasks ?? ''}
              onChange={(event) => setNumber('tasks', event.target.value)}
              disabled={busy}
            />
            <small>Максимум: {snapshot.capacity.tasks.toLocaleString('ru')}</small>
          </label>
          <label>
            Параллельные агенты (включая основной)
            <input
              aria-label="Максимум параллельных агентов"
              type="number"
              min="1"
              max={safeAgentMaximum}
              step="1"
              value={draft.maxParallelAgents ?? ''}
              onChange={(event) => setNumber('maxParallelAgents', event.target.value)}
              disabled={busy}
            />
            <small>Безопасный максимум для выбранных CPU/RAM: {safeAgentMaximum}</small>
          </label>
        </div>
      )}
      {dirty && <p className="resource-unsaved">Изменения ещё не сохранены.</p>}
      <div className="resource-actions">
        <button
          className="secondary"
          type="button"
          disabled={!dirty || !fieldsValid || busy}
          onClick={() => void onSave(normalizedDraft)}
        >
          {busy ? 'Сохранение…' : 'Сохранить'}
        </button>
        <button
          type="button"
          className="secondary"
          disabled={dirty || snapshot.state === 'applied' || snapshot.state === 'applying' || busy}
          onClick={() => void onApply()}
        >
          Применить
        </button>
      </div>
    </section>
  );
}

const AUTO_RESET_STATE_LABELS: Record<AutoRateLimitResetSnapshot['state'], string> = {
  idle: 'Готово',
  waiting: 'Задачи ожидают сброса',
  redeeming: 'Применяем сохранённый сброс…',
  recovering: 'Возобновляем задачи…',
  failed: 'Автоматический сброс не выполнен',
};

function AutoRateLimitResetSettings({
  snapshot,
  busy,
  error,
  onSave,
}: {
  snapshot: AutoRateLimitResetSnapshot;
  busy: boolean;
  error: string | null;
  onSave: (enabled: boolean) => Promise<void>;
}) {
  const descriptionId = 'auto-rate-limit-reset-description';
  const availableText =
    snapshot.availableCount === null
      ? 'Количество сбросов временно недоступно'
      : snapshot.availableCount === 0
        ? 'Сохранённых сбросов нет'
        : `Доступно сохранённых сбросов: ${snapshot.availableCount.toLocaleString('ru')}`;
  const outcomeText =
    snapshot.lastOutcome === 'reset'
      ? `Сброс применён · продолжено задач: ${snapshot.resumedTaskCount.toLocaleString('ru')}`
      : snapshot.lastOutcome === 'alreadyRedeemed'
        ? `Сброс уже был применён · продолжено задач: ${snapshot.resumedTaskCount.toLocaleString('ru')}`
        : snapshot.lastOutcome === 'noCredit'
          ? 'Сбросов нет — задачи остаются в ожидании.'
          : snapshot.lastOutcome === 'nothingToReset'
            ? 'Подходящих для сброса окон сейчас нет.'
            : snapshot.lastOutcome === 'failed'
              ? 'Не удалось применить сброс — задачи остаются в ожидании.'
              : null;
  const failure = snapshot.state === 'failed' || snapshot.lastOutcome === 'failed';

  return (
    <section className="auto-rate-limit-reset" aria-labelledby="auto-rate-limit-reset-title">
      <div className="auto-rate-limit-reset-heading">
        <div>
          <h3 id="auto-rate-limit-reset-title">Автоматический сброс лимитов</h3>
          <small>Настройка действует только для текущего аккаунта Codex.</small>
        </div>
        <span className={`auto-rate-limit-reset-state ${snapshot.state}`} role="status">
          {AUTO_RESET_STATE_LABELS[snapshot.state]}
        </span>
      </div>
      <label className="auto-rate-limit-reset-control">
        <input
          type="checkbox"
          checked={snapshot.enabled}
          disabled={!snapshot.supported || busy}
          aria-describedby={descriptionId}
          onChange={(event) => void onSave(event.currentTarget.checked)}
        />
        <span>
          Автоматически использовать сохранённый сброс, когда лимит Codex остановит задачу
        </span>
      </label>
      <p id={descriptionId} className="auto-rate-limit-reset-warning">
        Сброс будет потрачен только после подтверждённой остановки из-за лимита. Он действует на
        весь аккаунт, сбрасывает подходящие окна и может изменить дату следующего недельного сброса.
      </p>
      {!snapshot.supported && (
        <p className="auto-rate-limit-reset-note">
          Автоматический сброс доступен только для поддерживаемого аккаунта ChatGPT.
        </p>
      )}
      <p className="auto-rate-limit-reset-availability">{availableText}</p>
      {busy && (
        <p className="auto-rate-limit-reset-notice" role="status" aria-live="polite">
          Сохраняем настройку…
        </p>
      )}
      {outcomeText && (
        <p
          className={`auto-rate-limit-reset-notice ${failure ? 'error' : 'success'}`}
          role={failure ? 'alert' : 'status'}
          aria-live={failure ? 'assertive' : 'polite'}
        >
          {outcomeText}
        </p>
      )}
      {snapshot.message && !outcomeText && (
        <p
          className={`auto-rate-limit-reset-notice ${failure ? 'error' : ''}`}
          role={failure ? 'alert' : 'status'}
          aria-live={failure ? 'assertive' : 'polite'}
        >
          {snapshot.message}
        </p>
      )}
      {error && (
        <p className="auto-rate-limit-reset-notice error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

function SubagentMenu({
  subagents,
  interruptingIds,
  onInterrupt,
}: {
  subagents: Subagent[];
  interruptingIds: ReadonlySet<string>;
  onInterrupt: (subagentId: string) => void;
}) {
  if (!subagents.length) return null;
  const statusLabel = (status: Subagent['status']) => {
    if (status === 'pendingInit') return 'Запускается';
    if (status === 'running') return 'Работает';
    if (status === 'completed') return 'Завершён';
    if (status === 'errored') return 'Ошибка';
    if (status === 'interrupted') return 'Остановлен';
    if (status === 'shutdown') return 'Выключен';
    if (status === 'notFound') return 'Недоступен';
    return status;
  };
  const activeSubagents = subagents.filter(
    (subagent) => subagent.status === 'pendingInit' || subagent.status === 'running',
  );
  const completedSubagents = subagents.filter(
    (subagent) => subagent.status !== 'pendingInit' && subagent.status !== 'running',
  );
  const renderSubagent = (subagent: Subagent) => (
    <li key={subagent.id}>
      <div className="subagent-card-heading">
        <strong>{subagent.nickname || subagent.agentPath || 'Агент'}</strong>
        <div className="subagent-card-controls">
          <span className={`subagent-status ${subagent.status}`}>
            {statusLabel(subagent.status)}
          </span>
          {(subagent.status === 'pendingInit' || subagent.status === 'running') && (
            <button
              type="button"
              className="subagent-interrupt"
              disabled={interruptingIds.has(subagent.id)}
              aria-label={`Остановить агента ${subagent.nickname || subagent.agentPath || subagent.id}`}
              onClick={() => onInterrupt(subagent.id)}
            >
              {interruptingIds.has(subagent.id) ? 'Останавливаем…' : 'Остановить'}
            </button>
          )}
        </div>
      </div>
      {subagent.role && <p>{subagent.role}</p>}
      {subagent.message && <small>{subagent.message}</small>}
      <footer>
        {subagent.model && <span>{subagent.model}</span>}
        {subagent.reasoningEffort && <span>{subagent.reasoningEffort}</span>}
        <time dateTime={subagent.startedAt}>
          {formatDuration(subagent.startedAt, subagent.completedAt)}
        </time>
      </footer>
    </li>
  );
  return (
    <details className="subagent-menu">
      <summary
        aria-label={`Агенты задачи: активных ${activeSubagents.length}, всего ${subagents.length}`}
      >
        <span className={activeSubagents.length ? 'subagent-live-dot' : ''} aria-hidden="true" />
        <span>Агенты</span>
        <strong>{activeSubagents.length}</strong>
        <small>/ {subagents.length}</small>
      </summary>
      <section className="subagent-popover" aria-label="Агенты задачи">
        <header>
          <div>
            <h2>Агенты задачи</h2>
            <small>
              Активны {activeSubagents.length} из {subagents.length}
            </small>
          </div>
        </header>
        {activeSubagents.length > 0 && (
          <div className="subagent-group">
            <h2>Активные</h2>
            <ul>{activeSubagents.map(renderSubagent)}</ul>
          </div>
        )}
        {completedSubagents.length > 0 && (
          <details className="subagent-history">
            <summary>Завершённые и остановленные · {completedSubagents.length}</summary>
            <ul>{completedSubagents.map(renderSubagent)}</ul>
          </details>
        )}
      </section>
    </details>
  );
}

function CodexUpdateSettings({
  csrfToken,
  snapshot,
  discovery,
  busy,
  discoveryBusy,
  error,
  discoveryError,
  onApply,
  onCheck,
}: {
  csrfToken: string;
  snapshot: CodexUpdateSnapshot | null;
  discovery: CodexVersionDiscovery | null;
  busy: boolean;
  discoveryBusy: boolean;
  error: string | null;
  discoveryError: string | null;
  onApply: () => void;
  onCheck: () => void;
}) {
  const [automatic, autoSet] = useState<boolean | null>(null);
  const [autoError, autoFail] = useState(false);
  useEffect(() => {
    let live = true;
    void api
      .automaticUpdates()
      .then((value) => {
        if (live) autoSet(value);
      })
      .catch(() => {
        if (live) autoFail(true);
      });
    return () => {
      live = false;
    };
  }, []);
  const toggle = async (enabled: boolean) => {
    autoSet(null);
    autoFail(false);
    try {
      autoSet(await api.automaticUpdates(csrfToken, enabled));
    } catch {
      autoFail(true);
    }
  };
  const canApply =
    snapshot?.state === 'ready' ||
    (snapshot?.state === 'unavailable' && discovery?.state === 'available');
  return (
    <section className="codex-update" aria-labelledby="codex-update-title">
      <h3 id="codex-update-title">Обновление Codex</h3>
      <label>
        <input
          type="checkbox"
          checked={automatic === true}
          disabled={automatic === null || busy}
          onChange={(event) => void toggle(event.currentTarget.checked)}
        />{' '}
        Автоматически обновлять Codex CLI и подготовленные пакеты Web UI
      </label>
      <p>
        Проверка каждые 15 минут. Обновление дождётся окончания работы и подтверждений. Очередь
        продолжится после проверки готовности.
      </p>
      {autoError && (
        <p role="alert">Проверьте состояние автообновления, открыв вкладку повторно.</p>
      )}
      <dl className="status-grid codex-update-versions">
        <dt>Установлена</dt>
        <dd>{snapshot?.currentVersion ?? discovery?.currentVersion ?? 'нет данных'}</dd>
        <dt>Последняя</dt>
        <dd>{discovery?.latestVersion ?? 'не удалось определить'}</dd>
        {snapshot?.availableVersion && (
          <>
            <dt>Подготовлена</dt>
            <dd>{snapshot.availableVersion}</dd>
          </>
        )}
      </dl>
      {discovery ? (
        <>
          <p className={`codex-update-state ${discovery.state}`} role="status">
            {discovery.state === 'available' && 'Доступна новая версия Codex.'}
            {discovery.state === 'current' && 'Установлена последняя версия Codex.'}
            {discovery.state === 'failed' && 'Не удалось проверить доступную версию Codex.'}
          </p>
          <small className="codex-update-checked-at">
            Проверено {formatEventDateTime(discovery.checkedAt)}
          </small>
        </>
      ) : (
        <p className="empty-hint compact">Проверяем доступную версию…</p>
      )}
      <button
        className="secondary codex-update-button"
        type="button"
        disabled={discoveryBusy}
        onClick={onCheck}
      >
        {discoveryBusy ? 'Проверяем…' : 'Проверить обновления'}
      </button>
      {discoveryError && (
        <p className="notice error" role="alert">
          {discoveryError}
        </p>
      )}
      {snapshot && (
        <p className="codex-update-state" role="status">
          {snapshot.state === 'ready' && 'Обновление готово к установке.'}
          {snapshot.state === 'applying' && 'Обновляем Codex…'}
          {snapshot.state === 'current' && 'Установлена актуальная подготовленная версия.'}
          {snapshot.state === 'unavailable' && 'Подготовленное обновление отсутствует.'}
          {snapshot.state === 'failed' && 'Обновление не установлено.'}
          {snapshot.state === 'rollback_failed' &&
            'Обновление не установлено, автоматический откат не завершён.'}
        </p>
      )}
      {snapshot?.lastResult && snapshot.lastResult.status !== 'succeeded' && (
        <p className="notice error" role="alert">
          {snapshot.lastResult.message}
        </p>
      )}
      {canApply && (
        <button
          className="primary codex-update-button"
          type="button"
          disabled={busy}
          onClick={onApply}
        >
          {busy ? 'Запускаем…' : 'Скачать и установить'}
        </button>
      )}
      <p className="codex-update-note">
        Обновление запускается только когда Codex свободен и ненадолго перезапускает его. Чаты и
        файлы сохраняются.
      </p>
      {error && (
        <p className="notice error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

function SettingsDialog({
  activeTab,
  csrfToken,
  capability,
  codexUpdate,
  codexUpdateBusy,
  codexUpdateError,
  codexUpdateDiscovery,
  codexUpdateDiscoveryBusy,
  codexUpdateDiscoveryError,
  resourceLimits,
  resourceBusy,
  resourceError,
  autoRateLimitResetBusy,
  autoRateLimitResetError,
  thread,
  accountSwitchButtonRef,
  onTabChange,
  onClose,
  onStartAccountLogin,
  refreshProfiles,
  onSaveApiKey,
  onApplyCodexUpdate,
  onCheckCodexUpdate,
  onRefreshResources,
  onSaveResources,
  onApplyResources,
  onSaveAutoRateLimitReset,
  onUseSkill,
}: {
  activeTab: SettingsTab;
  csrfToken: string;
  capability: Capability | null;
  codexUpdate: CodexUpdateSnapshot | null;
  codexUpdateBusy: boolean;
  codexUpdateError: string | null;
  codexUpdateDiscovery: CodexVersionDiscovery | null;
  codexUpdateDiscoveryBusy: boolean;
  codexUpdateDiscoveryError: string | null;
  resourceLimits: ResourceLimitSnapshot | null;
  resourceBusy: boolean;
  resourceError: string | null;
  autoRateLimitResetBusy: boolean;
  autoRateLimitResetError: string | null;
  thread: Thread | null;
  accountSwitchButtonRef: RefObject<HTMLButtonElement | null>;
  onTabChange: (tab: SettingsTab) => void;
  onClose: () => void;
  onStartAccountLogin: () => void;
  refreshProfiles: () => Promise<void>;
  onSaveApiKey: (apiKey: string) => Promise<void>;
  onApplyCodexUpdate: () => void;
  onCheckCodexUpdate: () => void;
  onRefreshResources: () => void;
  onSaveResources: (desired: ResourceLimitPolicy) => Promise<void>;
  onApplyResources: () => Promise<void>;
  onSaveAutoRateLimitReset: (enabled: boolean) => Promise<void>;
  onUseSkill: (name: string) => void;
}) {
  const dialogRef = useRef<HTMLElement>(null);
  const [apiKeyDraft, setApiKeyDraft] = useState('');
  const [apiKeyBusy, setApiKeyBusy] = useState(false);
  const [apiKeyError, setApiKeyError] = useState<string | null>(null);
  const [apiKeySaved, setApiKeySaved] = useState(false);
  useEffect(() => {
    dialogRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== 'Tab') return;
      const controls = [
        ...(dialogRef.current?.querySelectorAll<HTMLElement>(
          'button:not(:disabled):not([tabindex="-1"]), a[href]:not([tabindex="-1"]), input:not(:disabled):not([tabindex="-1"]), select:not(:disabled):not([tabindex="-1"]), [tabindex]:not([tabindex="-1"])',
        ) ?? []),
      ].filter((element) => element.offsetParent !== null);
      const first = controls[0];
      const last = controls.at(-1);
      if (!first || !last) return;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose]);
  const tabs: Array<{ id: SettingsTab; label: string }> = [
    { id: 'account', label: 'Аккаунт' },
    { id: 'updates', label: 'Обновления' },
    { id: 'resources', label: 'Ресурсы' },
    { id: 'skills', label: 'Skills и инструкции' },
    { id: 'clients', label: 'Внешние клиенты' },
  ];
  return createPortal(
    <div className="dialog-backdrop settings-backdrop">
      <section
        ref={dialogRef}
        className="settings-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-title"
      >
        <header>
          <div>
            <p className="eyebrow">CODEX SETTINGS</p>
            <h2 id="settings-title">Настройки</h2>
          </div>
          <button
            className="icon-button"
            type="button"
            onClick={onClose}
            aria-label="Закрыть настройки"
          >
            ×
          </button>
        </header>
        <div className="settings-tabs" role="tablist" aria-label="Разделы настроек">
          {tabs.map((tab) => (
            <button
              key={tab.id}
              id={`settings-tab-${tab.id}`}
              type="button"
              role="tab"
              aria-selected={activeTab === tab.id}
              aria-controls="settings-panel"
              tabIndex={activeTab === tab.id ? 0 : -1}
              onClick={() => onTabChange(tab.id)}
              onKeyDown={(event) => {
                if (
                  event.key !== 'ArrowLeft' &&
                  event.key !== 'ArrowRight' &&
                  event.key !== 'Home' &&
                  event.key !== 'End'
                )
                  return;
                event.preventDefault();
                const currentIndex = tabs.findIndex((candidate) => candidate.id === tab.id);
                const next =
                  event.key === 'Home'
                    ? tabs[0]!
                    : event.key === 'End'
                      ? tabs.at(-1)!
                      : tabs[
                          (currentIndex + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) %
                            tabs.length
                        ]!;
                dialogRef.current
                  ?.querySelector<HTMLElement>(`[role="tab"][id="settings-tab-${next.id}"]`)
                  ?.focus();
                onTabChange(next.id);
              }}
            >
              {tab.label}
            </button>
          ))}
        </div>
        <div
          className="settings-content"
          id="settings-panel"
          role="tabpanel"
          aria-labelledby={`settings-tab-${activeTab}`}
        >
          {activeTab === 'account' && (
            <section>
              <h3>Аккаунт Codex</h3>
              <dl className="status-grid">
                <dt>Аккаунт</dt>
                <dd>{capability?.account?.email ?? 'не указан'}</dd>
                <dt>План</dt>
                <dd>{capability?.account?.planType ?? 'нет данных'}</dd>
                <dt>Авторизация</dt>
                <dd>
                  {!capability ? 'статус не получен' : capability.authenticated ? 'активна' : 'нет'}
                </dd>
                <dt>Режим</dt>
                <dd>
                  {capability?.account?.type === 'chatgpt'
                    ? 'Подписка ChatGPT'
                    : capability?.account?.type === 'apiKey'
                      ? 'OpenAI API · отдельная оплата'
                      : 'не выбран'}
                </dd>
                <dt>Codex</dt>
                <dd>{capability?.codexVersion ?? 'нет данных'}</dd>
                <dt>App Server</dt>
                <dd>
                  {!capability
                    ? 'статус не получен'
                    : capability.appServerReady
                      ? 'готов'
                      : 'недоступен'}
                </dd>
              </dl>
              <button
                ref={accountSwitchButtonRef}
                className="secondary account-switch-button"
                type="button"
                onClick={onStartAccountLogin}
              >
                {!capability
                  ? 'Подключить или сменить аккаунт'
                  : capability.authenticated
                    ? 'Сменить аккаунт'
                    : 'Подключить подписку ChatGPT'}
              </button>
              <AccountProfiles
                key={capability?.account?.email ?? 'offline'}
                csrfToken={csrfToken}
                refresh={refreshProfiles}
              />
              <form
                className="codex-api-key-form"
                autoComplete="off"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (apiKeyBusy || !apiKeyDraft.trim()) return;
                  const key = apiKeyDraft.trim();
                  setApiKeyDraft('');
                  setApiKeyError(null);
                  setApiKeySaved(false);
                  setApiKeyBusy(true);
                  void onSaveApiKey(key)
                    .then(() => setApiKeySaved(true))
                    .catch((cause: unknown) => setApiKeyError(errorMessage(cause)))
                    .finally(() => setApiKeyBusy(false));
                }}
              >
                <label htmlFor="codex-api-key">Или подключить OpenAI API-ключ</label>
                <input
                  id="codex-api-key"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  value={apiKeyDraft}
                  onChange={(event) => setApiKeyDraft(event.target.value)}
                  disabled={apiKeyBusy}
                  placeholder="sk-…"
                />
                <p>
                  API-ключ оплачивается отдельно от подписки ChatGPT. Ключ хранит только Codex на
                  сервере.
                </p>
                <button
                  type="submit"
                  className="secondary"
                  disabled={apiKeyBusy || !apiKeyDraft.trim()}
                >
                  {apiKeyBusy ? 'Подключаем…' : 'Подключить API-ключ'}
                </button>
                {apiKeyError && (
                  <p className="notice error" role="alert">
                    {apiKeyError}
                  </p>
                )}
                {apiKeySaved && (
                  <p className="notice success" role="status">
                    Codex переключён на API-ключ.
                  </p>
                )}
              </form>
            </section>
          )}
          {activeTab === 'updates' && (
            <CodexUpdateSettings
              csrfToken={csrfToken}
              snapshot={codexUpdate}
              discovery={codexUpdateDiscovery}
              busy={codexUpdateBusy}
              discoveryBusy={codexUpdateDiscoveryBusy}
              error={codexUpdateError}
              discoveryError={codexUpdateDiscoveryError}
              onApply={onApplyCodexUpdate}
              onCheck={onCheckCodexUpdate}
            />
          )}
          {activeTab === 'resources' && (
            <>
              <ResourceSettings
                snapshot={resourceLimits}
                busy={resourceBusy}
                error={resourceError}
                onRefresh={onRefreshResources}
                onSave={onSaveResources}
                onApply={onApplyResources}
              />
              {capability && (
                <AutoRateLimitResetSettings
                  snapshot={capability.rateLimitReset}
                  busy={autoRateLimitResetBusy}
                  error={autoRateLimitResetError}
                  onSave={onSaveAutoRateLimitReset}
                />
              )}
            </>
          )}
          {activeTab === 'skills' && (
            <>
              <section className="settings-section">
                <h3>Инструкции текущего чата</h3>
                <ul className="path-list">
                  {thread?.instructionSources.map((path) => (
                    <li key={path}>{path}</li>
                  ))}
                  {!thread?.instructionSources.length && <li>Нет данных для текущего чата</li>}
                </ul>
              </section>
              <section className="settings-section">
                <h3>Skills</h3>
                <p className="usage-scope-note">
                  Вставьте skill в поле сообщения — отправка останется за вами.
                </p>
                <ul className="skill-list settings-skill-list">
                  {capability?.skills.map((skill) => (
                    <li key={`${skill.name}:${skill.path}`}>
                      <span>
                        <strong>{skill.name}</strong>
                        <small>
                          {skill.enabled ? 'включён' : 'выключен'} · {skill.path}
                        </small>
                      </span>
                      <button
                        type="button"
                        className="secondary"
                        disabled={!skill.enabled}
                        onClick={() => onUseSkill(skill.name)}
                      >
                        Использовать
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            </>
          )}
          {activeTab === 'clients' && <ClientTokenSettings csrfToken={csrfToken} />}
        </div>
      </section>
    </div>,
    document.body,
  );
}

function Diagnostics({
  capability,
  thread,
  refreshing,
  refreshError,
  onClose,
}: {
  capability: Capability | null;
  thread: Thread | null;
  refreshing: boolean;
  refreshError: string | null;
  onClose: () => void;
}) {
  const performance = capability?.threadPerformance;
  const matchingPerformance = thread && performance?.threadId === thread.id ? performance : null;
  const performanceRefreshing = refreshing && thread !== null;
  return (
    <aside id="codex-diagnostics" className="diagnostics" aria-label="Статус Codex">
      <header>
        <div>
          <p className="eyebrow">CODEX STATUS</p>
          <h2>Статус</h2>
        </div>
        <button
          className="icon-button"
          onClick={onClose}
          aria-label="Закрыть диагностику"
          autoFocus
        >
          ×
        </button>
      </header>
      {!capability ? (
        <p>Загрузка…</p>
      ) : (
        <>
          {capability.profileName && (
            <strong className="profile-name">Профиль · {capability.profileName}</strong>
          )}
          <h3>Лимиты аккаунта</h3>
          {capability.rateLimits?.length ? (
            <div className="rate-limit-list">
              {capability.rateLimits.map((limit, limitIndex) => (
                <section className="rate-limit" key={limit.limitId ?? `limit-${limitIndex}`}>
                  <strong>{limit.limitName ?? limit.limitId ?? 'Лимит Codex'}</strong>
                  <small>{limit.planType ?? 'текущий план'}</small>
                  {[limit.primary, limit.secondary].filter(Boolean).map((window, index) => (
                    <div className="rate-window" key={`${limit.limitId}:${index}`}>
                      <span>
                        {window!.usedPercent}% использовано ·{' '}
                        {window!.windowDurationMins === null
                          ? 'окно неизвестно'
                          : `${window!.windowDurationMins} мин.`}
                      </span>
                      <progress
                        max="100"
                        value={window!.usedPercent}
                        aria-label={`${limit.limitName ?? limit.limitId ?? 'Лимит Codex'}: использовано ${window!.usedPercent}%`}
                      />
                      <small>Сброс: {formatResetTime(window!.resetsAt)}</small>
                    </div>
                  ))}
                </section>
              ))}
            </div>
          ) : (
            <p className="empty-hint compact">Данные о лимитах недоступны.</p>
          )}
          <section className="usage-scope" aria-labelledby="thread-usage-title">
            <h3 id="thread-usage-title">Текущий чат</h3>
            {thread ? (
              <>
                <p className="usage-scope-name">{thread.name}</p>
                <p className="usage-scope-note">
                  Период: {formatEventDateTime(thread.createdAt)} — сейчас
                </p>
              </>
            ) : (
              <p className="usage-scope-note">Чат не выбран.</p>
            )}
            {thread && capability.threadUsage?.threadId === thread.id ? (
              <>
                <p className="usage-estimate">Оценка Codex по этому чату</p>
                <dl className="status-grid usage-grid">
                  <dt>Входные</dt>
                  <dd>{formatMetric(capability.threadUsage.inputTokens)}</dd>
                  <dt>Кешированные входные</dt>
                  <dd>{formatMetric(capability.threadUsage.cachedInputTokens)}</dd>
                  <dt>Новые входные</dt>
                  <dd>{formatMetric(capability.threadUsage.netNewInputTokens)}</dd>
                  <dt>Выходные</dt>
                  <dd>{formatMetric(capability.threadUsage.outputTokens)}</dd>
                  <dt>Всего</dt>
                  <dd>{formatMetric(capability.threadUsage.totalTokens)}</dd>
                </dl>
              </>
            ) : (
              <p className="empty-hint compact">Статистика этого чата пока недоступна.</p>
            )}
            <p className="usage-scope-note">
              Reasoning-токены в исторической оценке чата Codex отдельно не возвращает.
            </p>
          </section>
          <section className="usage-scope" aria-labelledby="account-usage-title">
            <h3 id="account-usage-title">Весь аккаунт Codex</h3>
            <p className="usage-scope-note">
              Вся токен-активность аккаунта Codex · календарные даты браузера
            </p>
            <dl className="status-grid usage-grid">
              <dt>Сегодня</dt>
              <dd>
                {formatMetric(
                  capability.usage?.dailyUsageBuckets
                    ? calendarUsageTotal(capability.usage.dailyUsageBuckets, 1)
                    : null,
                )}
              </dd>
              <dt>Последние 7 дней</dt>
              <dd>
                {formatMetric(
                  capability.usage?.dailyUsageBuckets
                    ? calendarUsageTotal(capability.usage.dailyUsageBuckets, 7)
                    : null,
                )}
              </dd>
              <dt>Последние 30 дней</dt>
              <dd>
                {formatMetric(
                  capability.usage?.dailyUsageBuckets
                    ? calendarUsageTotal(capability.usage.dailyUsageBuckets, 30)
                    : null,
                )}
              </dd>
              <dt>За всё доступное время</dt>
              <dd>{formatMetric(capability.usage?.summary.lifetimeTokens ?? null)}</dd>
              <dt>Пиковый день</dt>
              <dd>{capability.usage ? peakUsageLabel(capability.usage) : 'нет данных'}</dd>
              <dt>Текущая серия</dt>
              <dd>
                {capability.usage?.summary.currentStreakDays === null || !capability.usage
                  ? 'нет данных'
                  : `${capability.usage.summary.currentStreakDays} дн.`}
              </dd>
            </dl>
          </section>
          <section className="usage-scope performance-scope" aria-labelledby="performance-title">
            <h3 id="performance-title">Скорость ответа</h3>
            <p className="usage-scope-note">
              Оценка потока рассчитана по выходным токенам Codex между первым и последним текстовыми
              фрагментами, полученными сервером. Это не паспортная скорость модели. Полное время
              задачи включает reasoning и инструменты.
            </p>
            {matchingPerformance?.last ? (
              <>
                <h4>Последний ответ</h4>
                <dl className="status-grid usage-grid">
                  <dt>Оценка потока</dt>
                  <dd>
                    {formatTokensPerSecond(matchingPerformance.last.generationTokensPerSecond)}
                  </dd>
                  <dt>До первого текстового фрагмента</dt>
                  <dd>{formatMilliseconds(matchingPerformance.last.timeToFirstOutputMs)}</dd>
                  <dt>Генерация</dt>
                  <dd>{formatMilliseconds(matchingPerformance.last.generationDurationMs)}</dd>
                  <dt>Вся задача</dt>
                  <dd>{formatMilliseconds(matchingPerformance.last.totalDurationMs)}</dd>
                  <dt>Эффективная скорость</dt>
                  <dd>
                    {formatTokensPerSecond(matchingPerformance.last.effectiveTokensPerSecond)}
                  </dd>
                </dl>
              </>
            ) : performanceRefreshing ? (
              <p className="empty-hint compact" role="status">
                Обновляем замер завершённых задач…
              </p>
            ) : refreshError ? (
              <p className="empty-hint compact" role="alert">
                Не удалось обновить замер этого чата. Повторите попытку позже.
              </p>
            ) : (
              <p className="empty-hint compact">
                {thread?.status === 'active'
                  ? 'Текущая задача ещё выполняется. Замер появится после её успешного завершения.'
                  : 'Замеров успешных задач после обновления пока нет.'}
              </p>
            )}
            <h4>Недавние ответы чата</h4>
            {matchingPerformance && matchingPerformance.recent.sampleSize > 0 ? (
              <dl className="status-grid usage-grid">
                <dt>Медиана оценки потока</dt>
                <dd>
                  {formatTokensPerSecond(
                    matchingPerformance.recent.medianGenerationTokensPerSecond,
                  )}
                </dd>
                <dt>Медиана до первого фрагмента</dt>
                <dd>{formatMilliseconds(matchingPerformance.recent.medianTimeToFirstOutputMs)}</dd>
                <dt>Размер выборки</dt>
                <dd>{matchingPerformance.recent.sampleSize.toLocaleString('ru')}</dd>
              </dl>
            ) : performanceRefreshing ? (
              <p className="empty-hint compact">Обновляем выборку…</p>
            ) : refreshError ? (
              <p className="empty-hint compact">Выборка этого чата не загружена.</p>
            ) : (
              <p className="empty-hint compact">
                Для медианы нужны успешно завершённые задачи после обновления.
              </p>
            )}
          </section>
          {capability.warnings.length > 0 && (
            <section className="usage-scope" aria-labelledby="status-warnings-title">
              <h3 id="status-warnings-title">Предупреждения</h3>
              <ul className="warning-list">
                {capability.warnings.map((warning) => (
                  <li key={warning}>{warning}</li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}
    </aside>
  );
}

function AccountLoginDialog({
  login,
  busy,
  error,
  copyNotice,
  wasConnected,
  onCopy,
  onCancel,
  onClose,
}: {
  login: CodexAccountLogin | null;
  busy: boolean;
  error: string | null;
  copyNotice: string | null;
  wasConnected: boolean;
  onCopy: () => void;
  onCancel: () => void;
  onClose: () => void;
}) {
  const pending = login?.state === 'pending';
  const succeeded = login?.state === 'succeeded';
  const verificationHost = login?.verificationUrl ? new URL(login.verificationUrl).hostname : null;
  const dialogRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (busy) return;
    dialogRef.current
      ?.querySelector<HTMLElement>(
        'button:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])',
      )
      ?.focus();
  }, [busy, pending]);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) {
        event.preventDefault();
        if (pending) onCancel();
        else onClose();
        return;
      }
      if (event.key !== 'Tab') return;
      const controls = [
        ...(dialogRef.current?.querySelectorAll<HTMLElement>(
          'button:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])',
        ) ?? []),
      ].filter((element) => element.offsetParent !== null);
      const first = controls[0];
      const last = controls.at(-1);
      if (!first || !last) return;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [busy, onCancel, onClose, pending]);
  return createPortal(
    <div className="dialog-backdrop account-login-backdrop">
      <section
        ref={dialogRef}
        className="account-login-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="account-login-title"
      >
        <h2 id="account-login-title">
          {wasConnected ? 'Смена аккаунта Codex' : 'Подключение Codex'}
        </h2>
        {busy && !login ? <p role="status">Запрашиваем код входа…</p> : null}
        {pending ? (
          <>
            <p>Откройте страницу входа и введите одноразовый код.</p>
            <div className="account-login-code" aria-label="Одноразовый код">
              {login.userCode}
            </div>
            <div className="account-login-actions">
              <button
                className="secondary"
                type="button"
                onClick={onCopy}
                disabled={!login.userCode}
                autoFocus
              >
                Копировать код
              </button>
              {login.verificationUrl ? (
                <a
                  className="button-link primary"
                  href={login.verificationUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Открыть {verificationHost}
                </a>
              ) : null}
            </div>
            {verificationHost ? (
              <p className="account-login-site">
                Сайт входа: <strong>{verificationHost}</strong>
              </p>
            ) : null}
            <p className="notice warning">
              Никому не сообщайте этот код — он даёт доступ к вашему аккаунту.
            </p>
            <p className="account-login-progress" role="status">
              Ожидаем подтверждение входа…
            </p>
          </>
        ) : null}
        {succeeded ? (
          <div className="notice success" role="status">
            {wasConnected
              ? 'Аккаунт Codex успешно сменён. Новые задачи будут использовать его.'
              : 'Аккаунт Codex подключён. Новые задачи будут использовать его.'}
          </div>
        ) : null}
        {login?.state === 'failed' && !error ? (
          <div className="notice error" role="alert">
            {login.message ?? 'Не удалось завершить вход. Попробуйте ещё раз.'}
          </div>
        ) : null}
        {copyNotice ? (
          <p className="account-login-copy-note" role="status">
            {copyNotice}
          </p>
        ) : null}
        {error ? (
          <div className="notice error" role="alert">
            {error}
          </div>
        ) : null}
        <div className="button-row account-login-footer">
          {pending ? (
            <button className="danger" type="button" onClick={onCancel} disabled={busy}>
              {busy ? 'Отменяем…' : 'Отменить вход'}
            </button>
          ) : (
            <button className="secondary" type="button" onClick={onClose} disabled={busy} autoFocus>
              Закрыть
            </button>
          )}
        </div>
      </section>
    </div>,
    document.body,
  );
}

function Workspace({
  session,
  onSessionRefresh,
  onSignedOut,
}: {
  session: Session;
  onSessionRefresh: (session: Session) => void;
  onSignedOut: () => void;
}) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [archivedProjects, setArchivedProjects] = useState<Project[]>([]);
  const [archivedProjectsOpen, setArchivedProjectsOpen] = useState(false);
  const [archivedProjectsLoading, setArchivedProjectsLoading] = useState(false);
  const [archivedProjectsError, setArchivedProjectsError] = useState<string | null>(null);
  const [restoringProjectIds, setRestoringProjectIds] = useState<Set<string>>(() => new Set());
  const [threads, setThreads] = useState<Thread[]>([]);
  const [recentThreads, setRecentThreads] = useState<Thread[]>([]);
  const [models, setModels] = useState<ModelOption[]>([]);
  const [capability, setCapability] = useState<Capability | null>(null);
  const [codexUpdate, setCodexUpdate] = useState<CodexUpdateSnapshot | null>(null);
  const [codexUpdateBusy, setCodexUpdateBusy] = useState(false);
  const [codexUpdateError, setCodexUpdateError] = useState<string | null>(null);
  const [codexUpdateDiscovery, setCodexUpdateDiscovery] = useState<CodexVersionDiscovery | null>(
    null,
  );
  const [codexUpdateDiscoveryBusy, setCodexUpdateDiscoveryBusy] = useState(false);
  const [codexUpdateDiscoveryError, setCodexUpdateDiscoveryError] = useState<string | null>(null);
  const [resourceLimits, setResourceLimits] = useState<ResourceLimitSnapshot | null>(null);
  const [resourceBusy, setResourceBusy] = useState(false);
  const [resourceError, setResourceError] = useState<string | null>(null);
  const [autoRateLimitResetBusy, setAutoRateLimitResetBusy] = useState(false);
  const [autoRateLimitResetError, setAutoRateLimitResetError] = useState<string | null>(null);
  const [subagents, setSubagents] = useState<Subagent[]>([]);
  const [serverTurnNavigation, setServerTurnNavigation] = useState<TurnNavigationEntry[] | null>(
    null,
  );
  const [projectId, setProjectId] = useState<string | null>(null);
  const selectedProjectIdRef = useRef(projectId);
  selectedProjectIdRef.current = projectId;
  const [threadId, setThreadId] = useState<string | null>(null);
  const [archiveView, setArchiveView] = useState(false);
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('account');
  const [accountLoginOpen, setAccountLoginOpen] = useState(false);
  const [accountLogin, setAccountLogin] = useState<CodexAccountLogin | null>(null);
  const [accountLoginBusy, setAccountLoginBusy] = useState(false);
  const [accountLoginError, setAccountLoginError] = useState<string | null>(null);
  const [accountLoginCopyNotice, setAccountLoginCopyNotice] = useState<string | null>(null);
  const [continuationOpen, setContinuationOpen] = useState(false);
  const [continuationDraft, setContinuationDraft] = useState<ThreadContinuationDraft | null>(null);
  const [continuationLoading, setContinuationLoading] = useState(false);
  const [continuationCreating, setContinuationCreating] = useState(false);
  const [continuationError, setContinuationError] = useState<string | null>(null);
  const [mobileNavigationOpen, setMobileNavigationOpen] = useState(false);
  const [mobileRuntimeOpen, setMobileRuntimeOpen] = useState(false);
  const [statusRefreshing, setStatusRefreshing] = useState(false);
  const [statusRefreshError, setStatusRefreshError] = useState<string | null>(null);
  const [pushNotificationState, setPushNotificationState] =
    useState<PushNotificationState>('unavailable');
  const [pushNotificationBusy, setPushNotificationBusy] = useState(false);
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState('');
  const [permission, setPermission] = useState<PermissionPreset>('workspace-write');
  const [approvalPolicy, setApprovalPolicy] = useState<ApprovalPolicy>('on-request');
  const [composer, setComposer] = useState('');
  const [queuedTurns, setQueuedTurns] = useState<QueuedTurn[]>([]);
  const [cancellingQueuedTurnKeys, setCancellingQueuedTurnKeys] = useState<Set<string>>(
    () => new Set(),
  );
  const [reconcilingQueuedTurnKeys, setReconcilingQueuedTurnKeys] = useState<Set<string>>(
    () => new Set(),
  );
  const [cancellableAmbiguousTurnKeys, setCancellableAmbiguousTurnKeys] = useState<Set<string>>(
    () => new Set(),
  );
  const [queuedAttachments, setQueuedAttachments] = useState<QueuedAttachment[]>([]);
  const [previewImage, setPreviewImage] = useState<PreviewImage | null>(null);
  const [threadAttachmentBytes, setThreadAttachmentBytes] = useState(0);
  const [attachmentNotice, setAttachmentNotice] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [threadLoadState, setThreadLoadState] = useState<'idle' | 'loading' | 'ready' | 'error'>(
    'idle',
  );
  const [threadLoadError, setThreadLoadError] = useState<string | null>(null);
  const [verifiedThreadId, setVerifiedThreadId] = useState<string | null>(null);
  const verifiedThreadRef = useRef<Thread | null>(null);
  const [threadHistoryWarning, setThreadHistoryWarning] = useState<string | null>(null);
  const [threadHistoryWarningCode, setThreadHistoryWarningCode] = useState<string | null>(null);
  const [threadHistoryTruncated, setThreadHistoryTruncated] = useState(false);
  const [oldestEventId, setOldestEventId] = useState<number | null>(null);
  const [loadingOlderHistory, setLoadingOlderHistory] = useState(false);
  const [loadingTurnNavigationKey, setLoadingTurnNavigationKey] = useState<string | null>(null);
  const [olderHistoryError, setOlderHistoryError] = useState<string | null>(null);
  const [pendingInteractionsTruncated, setPendingInteractionsTruncated] = useState(false);
  const [threadReloadToken, setThreadReloadToken] = useState(0);
  const [busy, setBusy] = useState(false);
  const [interrupting, setInterrupting] = useState(false);
  const [interruptingSubagentIds, setInterruptingSubagentIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [showScrollToLatest, setShowScrollToLatest] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const composerInputRef = useRef<HTMLTextAreaElement>(null);
  const conversationScrollRef = useRef<HTMLDivElement>(null);
  const conversationContentRef = useRef<HTMLDivElement>(null);
  const followingLatestRef = useRef(true);
  const userScrollIntentRef = useRef(false);
  const lastEventIdRef = useRef<number | null>(null);
  const positionedThreadRef = useRef<string | null>(null);
  const mobileNavigationToggleRef = useRef<HTMLButtonElement>(null);
  const statusToggleRef = useRef<HTMLButtonElement>(null);
  const continuationButtonRef = useRef<HTMLButtonElement>(null);
  const continuationCreateInFlightRef = useRef(false);
  const settingsButtonRef = useRef<HTMLButtonElement>(null);
  const settingsReturnFocusRef = useRef<HTMLElement | null>(null);
  const accountSwitchButtonRef = useRef<HTMLButtonElement>(null);
  const refreshedCodexUpdateRef = useRef<string | null>(null);
  const capabilityRequestRef = useRef(0);
  const automaticThreadRetryRef = useRef<string | null>(null);
  const deferredHistoryRetryAttemptedRef = useRef<string | null>(null);
  const deferredHistoryRetryCompletedRef = useRef<string | null>(null);
  const deferredHistoryRetryTimerRef = useRef(0);
  const historyCacheWriteTimerRef = useRef(0);
  const historyCacheReadyThreadRef = useRef<string | null>(null);
  const loadingOlderHistoryRef = useRef(false);
  const pendingPrependScrollRef = useRef<{
    threadId: string;
    scrollHeight: number;
    scrollTop: number;
    anchorId: string | null;
    anchorOffset: number;
  } | null>(null);
  const pendingTurnNavigationRef = useRef<{
    threadId: string;
    anchorId: string;
  } | null>(null);
  const restoredTurnNavigationKeysRef = useRef(new Set<string>());
  const queuedAttachmentsRef = useRef<QueuedAttachment[]>([]);
  const attachmentThreadRef = useRef<string | null>(null);
  const csrfTokenRef = useRef(session.csrfToken);
  csrfTokenRef.current = session.csrfToken;
  const activeUploadsRef = useRef(new Map<string, { threadId: string; abort: () => void }>());
  const preferencesWriteRef = useRef<Promise<void>>(Promise.resolve());
  const sendInFlightRef = useRef(false);
  const queuedTurnCancellationsRef = useRef(new Set<string>());
  const queuedTurnReconciliationsRef = useRef(new Set<string>());
  const cancelledQueuedTurnKeysRef = useRef(new Set<string>());
  const nextThreadNoticeRef = useRef<string | null>(null);
  const navigationEpochRef = useRef(0);
  const subagentsRef = useRef<Subagent[]>(subagents);
  subagentsRef.current = subagents;
  const [locallyResolvedRequests, setLocallyResolvedRequests] = useState<Set<string>>(
    () => new Set(),
  );
  const [eventStreamStart, setEventStreamStart] = useState<{
    threadId: string;
    cursor: number;
  } | null>(null);
  const eventStreamCursor =
    eventStreamStart?.threadId === threadId ? eventStreamStart.cursor : null;
  const { events, streamState, mergeEvents, prependHistory, replaceSnapshot } = useThreadEvents(
    threadId,
    eventStreamCursor,
  );
  const latestEvent = events.at(-1) ?? null;
  const latestEventId = latestEvent?.id ?? null;
  const latestCompletedTurnEventId = [...events]
    .reverse()
    .find((event) => event.kind === 'turn' && event.phase === 'completed')?.id;
  const queueChangeEventId = [...events]
    .reverse()
    .find((event) => event.payload.queueChanged === true)?.id;
  const runtimeSnapshotCursorRef = useRef(0);

  const [sideParent, setSideParent] = useState<string | null>(null);
  const sideOpen = !!threadId && threadId === sideParent && !showDiagnostics && !archiveView;
  const showSide = () => {
    if (threadId && !archiveView) {
      setShowDiagnostics(false);
      setSideParent(threadId);
    }
  };
  const selectedThread = threads.find((item) => item.id === threadId) ?? null;
  const selectedThreadRef = useRef<Thread | null>(selectedThread);
  selectedThreadRef.current = selectedThread;
  const modelOption = models.find((item) => item.id === model) ?? null;
  const lastRuntimeEvent = [...events].reverse().find((event) => threadRuntimeFrom(event) !== null);
  const lastRuntimeEventRef = useRef<SafeEvent | undefined>(lastRuntimeEvent);
  lastRuntimeEventRef.current = lastRuntimeEvent;
  const active = selectedThread?.status === 'active';
  const statusUnverified = threadId !== null && verifiedThreadId !== threadId;
  const activeTurnId = active ? selectedThread.activeTurnId : null;
  const activeSubagentCount = subagents.filter(
    (subagent) => subagent.status === 'pendingInit' || subagent.status === 'running',
  ).length;
  const activeRootTurn = active && activeTurnId !== null;
  const subagentsOnlyActive = active && !activeTurnId && activeSubagentCount > 0;
  const activeTurnDuration = useActiveTurnDuration(events, activeTurnId, active);

  function preserveVerifiedStatus(items: Thread[]): Thread[] {
    const verified = verifiedThreadRef.current;
    if (!verified) return items;
    return items.map((item) =>
      item.id === verified.id
        ? { ...item, status: verified.status, activeTurnId: verified.activeTurnId }
        : item,
    );
  }

  function invalidateNavigationRequests(): number {
    navigationEpochRef.current += 1;
    return navigationEpochRef.current;
  }

  useEffect(() => {
    const activeIds = new Set(
      subagents
        .filter((subagent) => subagent.status === 'pendingInit' || subagent.status === 'running')
        .map((subagent) => subagent.id),
    );
    setInterruptingSubagentIds((current) => {
      const retained = new Set([...current].filter((id) => activeIds.has(id)));
      return retained.size === current.size ? current : retained;
    });
  }, [subagents]);

  useLayoutEffect(() => {
    if (composerInputRef.current) fitComposerInput(composerInputRef.current);
  }, [composer]);
  const approvals = useMemo(() => {
    const pending = new Map<string, PendingApproval>();
    for (const event of events) {
      if (event.kind !== 'approval') continue;
      const id = approvalEventId(event);
      if (!id) continue;
      if (event.phase === 'completed' || event.phase === 'failed') {
        pending.delete(id);
        continue;
      }
      const approval = pendingApprovalFrom(event);
      if (approval) pending.set(id, approval);
    }
    return [...pending.values()];
  }, [events]);
  const userInputRequests = useMemo(() => {
    const pending = new Map<string, UserInputRequest>();
    for (const event of events) {
      if (event.kind !== 'user-input') continue;
      const id = requestEventId(event);
      if (!id) continue;
      const request = userInputRequestFrom(event);
      if (request) pending.set(id, request);
      else pending.delete(id);
    }
    return [...pending.values()].filter((request) => !locallyResolvedRequests.has(request.id));
  }, [events, locallyResolvedRequests]);
  const permissionRequests = useMemo(() => {
    const pending = new Map<string, PermissionRequest>();
    for (const event of events) {
      if (event.kind !== 'permission-approval') continue;
      const id = requestEventId(event);
      if (!id) continue;
      const request = permissionRequestFrom(event);
      if (request) pending.set(id, request);
      else pending.delete(id);
    }
    return [...pending.values()].filter((request) => !locallyResolvedRequests.has(request.id));
  }, [events, locallyResolvedRequests]);

  useEffect(() => {
    setLocallyResolvedRequests(new Set());
    setActionNotice(nextThreadNoticeRef.current);
    nextThreadNoticeRef.current = null;
    setShowScrollToLatest(false);
    followingLatestRef.current = true;
    userScrollIntentRef.current = false;
    lastEventIdRef.current = null;
  }, [threadId]);

  useEffect(() => {
    let cancelled = false;
    const notificationCapability = capability?.notifications;

    if (!notificationCapability?.available || !notificationCapability.vapidPublicKey) {
      setPushNotificationState('unavailable');
      return;
    }
    const supportIssue = pushSupportIssue();
    if (supportIssue) {
      setPushNotificationState(supportIssue);
      return;
    }
    if (Notification.permission === 'denied') {
      setPushNotificationState('denied');
      return;
    }
    if (!threadId) {
      setPushNotificationState('unsubscribed');
      return;
    }

    setPushNotificationState('checking');
    void navigator.serviceWorker
      .getRegistration('/')
      .then((registration) => registration?.pushManager.getSubscription() ?? null)
      .then(async (subscription) => {
        if (cancelled) return;
        if (!subscription) {
          setPushNotificationState('unsubscribed');
          return;
        }
        const status = await api.pushSubscriptionStatus(
          session.csrfToken,
          threadId,
          subscription.endpoint,
        );
        if (!cancelled) {
          setPushNotificationState(status.subscribed ? 'subscribed' : 'unsubscribed');
        }
      })
      .catch(() => {
        if (!cancelled) setPushNotificationState('error');
      });
    return () => {
      cancelled = true;
    };
  }, [capability?.notifications, session.csrfToken, threadId]);

  useLayoutEffect(() => {
    if (
      threadId === null ||
      latestEvent === null ||
      latestEvent.threadId !== threadId ||
      latestEventId === lastEventIdRef.current
    )
      return;
    const previousEventId = lastEventIdRef.current;
    lastEventIdRef.current = latestEventId;
    const scroll = conversationScrollRef.current;
    if (!scroll) return;
    if (positionedThreadRef.current !== threadId || previousEventId === null) {
      positionedThreadRef.current = threadId;
      followingLatestRef.current = true;
      positionAtLatestImmediately(scroll);
      setShowScrollToLatest(false);
      return;
    }
    if (followingLatestRef.current) {
      positionAtLatestImmediately(scroll);
      setShowScrollToLatest(false);
      return;
    }
    setShowScrollToLatest(true);
  }, [latestEvent, latestEventId, threadId]);

  useLayoutEffect(() => {
    const scroll = conversationScrollRef.current;
    if (
      !scroll ||
      threadId === null ||
      positionedThreadRef.current !== threadId ||
      !followingLatestRef.current
    )
      return;
    positionAtLatestImmediately(scroll);
  }, [approvals, events, permissionRequests, queuedTurns, subagents, threadId, userInputRequests]);

  useLayoutEffect(() => {
    const pending = pendingPrependScrollRef.current;
    const scroll = conversationScrollRef.current;
    if (!pending || !scroll || pending.threadId !== threadId) return;
    pendingPrependScrollRef.current = null;
    if (pending.anchorId) {
      const anchor = document.getElementById(pending.anchorId);
      if (anchor && scroll.contains(anchor)) {
        const nextOffset = anchor.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
        scroll.scrollTop += nextOffset - pending.anchorOffset;
        return;
      }
    }
    scroll.scrollTop = pending.scrollTop + (scroll.scrollHeight - pending.scrollHeight);
  }, [events, threadId]);

  useEffect(() => {
    const scroll = conversationScrollRef.current;
    const content = conversationContentRef.current;
    if (!scroll || !content || typeof ResizeObserver === 'undefined') return;
    let frame = 0;
    const observer = new ResizeObserver(() => {
      if (!followingLatestRef.current) return;
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => {
        if (followingLatestRef.current) {
          positionAtLatestImmediately(scroll);
        }
      });
    });
    observer.observe(content);
    observer.observe(scroll);
    frame = window.requestAnimationFrame(() => {
      if (followingLatestRef.current) positionAtLatestImmediately(scroll);
    });
    return () => {
      observer.disconnect();
      window.cancelAnimationFrame(frame);
    };
  }, [threadId]);

  function trackConversationScroll(): void {
    const scroll = conversationScrollRef.current;
    if (!scroll) return;
    const nearLatest = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight <= 80;
    if (nearLatest) {
      const wasFollowingLatest = followingLatestRef.current;
      followingLatestRef.current = true;
      if (!wasFollowingLatest) userScrollIntentRef.current = false;
    } else if (userScrollIntentRef.current) {
      followingLatestRef.current = false;
    }
    setShowScrollToLatest(!followingLatestRef.current);
    if (
      scroll.scrollTop <= 160 &&
      userScrollIntentRef.current &&
      threadHistoryTruncated &&
      !loadingOlderHistoryRef.current
    ) {
      void loadOlderHistory();
    }
  }

  async function loadOlderHistory(): Promise<void> {
    if (!threadId || !oldestEventId || !threadHistoryTruncated || loadingOlderHistoryRef.current)
      return;
    const requestedThreadId = threadId;
    const requestedBefore = oldestEventId;
    const scroll = conversationScrollRef.current;
    loadingOlderHistoryRef.current = true;
    setLoadingOlderHistory(true);
    setOlderHistoryError(null);
    try {
      const page = await api.threadHistory(requestedThreadId, requestedBefore);
      if (attachmentThreadRef.current !== requestedThreadId) return;
      if (scroll) {
        const scrollRect = scroll.getBoundingClientRect();
        const visibleAnchor = [...scroll.querySelectorAll<HTMLElement>('[id^="turn-"]')].find(
          (candidate) => {
            const rect = candidate.getBoundingClientRect();
            return rect.height > 0 && rect.bottom > scrollRect.top;
          },
        );
        pendingPrependScrollRef.current = {
          threadId: requestedThreadId,
          scrollHeight: scroll.scrollHeight,
          scrollTop: scroll.scrollTop,
          anchorId: visibleAnchor?.id ?? null,
          anchorOffset: visibleAnchor
            ? visibleAnchor.getBoundingClientRect().top - scrollRect.top
            : 0,
        };
      }
      prependHistory(page.events, requestedThreadId);
      setOldestEventId(page.oldestEventId);
      setThreadHistoryTruncated(page.hasMore);
    } catch (cause) {
      if (attachmentThreadRef.current === requestedThreadId) {
        setOlderHistoryError(`Не удалось загрузить предыдущие сообщения. ${errorMessage(cause)}`);
      }
    } finally {
      loadingOlderHistoryRef.current = false;
      if (attachmentThreadRef.current === requestedThreadId) setLoadingOlderHistory(false);
    }
  }

  function markConversationScrollIntent(): void {
    userScrollIntentRef.current = true;
  }

  function markConversationKeyboardScrollIntent(event: ReactKeyboardEvent<HTMLDivElement>): void {
    if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) {
      markConversationScrollIntent();
    }
  }

  function scrollToLatest(): void {
    const scroll = conversationScrollRef.current;
    if (!scroll) return;
    followingLatestRef.current = true;
    userScrollIntentRef.current = false;
    setShowScrollToLatest(false);
    positionAtLatestImmediately(scroll);
  }

  function scrollToTurnAnchor(anchorId: string): boolean {
    const target = document.getElementById(anchorId);
    if (!target) return false;
    followingLatestRef.current = false;
    userScrollIntentRef.current = true;
    setShowScrollToLatest(true);
    target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    target.focus({ preventScroll: true });
    return true;
  }

  async function navigateToTurn(target: {
    key: string;
    anchorId: string;
    turnId: string | null;
    label: string;
    requiresHistoryRestore: boolean;
    serverBacked: boolean;
    navigationId: number | null;
  }): Promise<void> {
    const requiresServerReconciliation =
      target.serverBacked &&
      target.requiresHistoryRestore &&
      !restoredTurnNavigationKeysRef.current.has(target.key);
    scrollToTurnAnchor(target.anchorId);
    if (!requiresServerReconciliation) return;
    if (!threadId || !target.turnId || target.navigationId === null || loadingTurnNavigationKey)
      return;
    const requestedThreadId = threadId;
    setLoadingTurnNavigationKey(target.key);
    setOlderHistoryError(null);
    try {
      const history = await api.threadTurnHistory(
        requestedThreadId,
        target.turnId,
        target.navigationId,
      );
      if (attachmentThreadRef.current !== requestedThreadId) return;
      const anchoredPrompt = history.events.find(
        (event) => event.kind === 'user-message' && event.id === history.anchorEventId,
      );
      const matchingPrompt = history.events.find(
        (event) =>
          event.kind === 'user-message' &&
          event.turnId === target.turnId &&
          turnNavigationLabel(eventText(event)) === target.label,
      );
      const firstTurnEvent = history.events.find((event) => event.turnId === target.turnId);
      const anchorEvent = anchoredPrompt ?? matchingPrompt ?? firstTurnEvent;
      if (!anchorEvent) throw new Error('Сообщения этой задачи больше не сохранены на сервере.');
      const anchorId =
        anchorEvent.kind === 'user-message'
          ? `turn-message-${anchorEvent.id}`
          : `turn-retained-${anchorEvent.id}`;
      pendingTurnNavigationRef.current = { threadId: requestedThreadId, anchorId };
      restoredTurnNavigationKeysRef.current.add(target.key);
      prependHistory(history.events, requestedThreadId);
    } catch (cause) {
      if (attachmentThreadRef.current === requestedThreadId) {
        setOlderHistoryError(`Не удалось восстановить сообщения задачи. ${errorMessage(cause)}`);
      }
    } finally {
      if (attachmentThreadRef.current === requestedThreadId) setLoadingTurnNavigationKey(null);
    }
  }

  useLayoutEffect(() => {
    const pending = pendingTurnNavigationRef.current;
    if (!pending || pending.threadId !== threadId) return;
    if (scrollToTurnAnchor(pending.anchorId)) pendingTurnNavigationRef.current = null;
  }, [events, threadId]);

  useEffect(() => {
    const nameEvent = [...events]
      .reverse()
      .find((event) => event.kind === 'thread' && Object.hasOwn(event.payload, 'threadName'));
    if (!nameEvent) return;
    const nextName =
      typeof nameEvent.payload.threadName === 'string' ? nameEvent.payload.threadName : null;
    const update = (item: Thread) =>
      item.id === nameEvent.threadId &&
      Date.parse(nameEvent.createdAt) >= Date.parse(item.updatedAt)
        ? { ...item, name: nextName, updatedAt: nameEvent.createdAt }
        : item;
    setThreads((current) => current.map(update));
    setRecentThreads((current) => current.map(update));
  }, [events]);

  useEffect(() => {
    if (!lastRuntimeEvent) return;
    if (lastRuntimeEvent.id <= runtimeSnapshotCursorRef.current) return;
    const runtime = threadRuntimeFrom(lastRuntimeEvent);
    if (!runtime) return;
    if (verifiedThreadRef.current?.id === lastRuntimeEvent.threadId) {
      verifiedThreadRef.current = {
        ...verifiedThreadRef.current,
        status: runtime.status,
        activeTurnId: runtime.activeTurnId,
      };
    }
    const update = (item: Thread) =>
      item.id === lastRuntimeEvent.threadId
        ? {
            ...item,
            status: runtime.status,
            activeTurnId: runtime.activeTurnId,
            updatedAt: lastRuntimeEvent.createdAt,
          }
        : item;
    setThreads((current) => current.map(update));
    setRecentThreads((current) => current.map(update));
  }, [lastRuntimeEvent]);

  useEffect(() => {
    const updates = events.map(subagentFrom).filter((item): item is Subagent => item !== null);
    if (!updates.length) return;
    setSubagents((current) => mergeSubagents(current, updates));
  }, [events]);

  useEffect(() => {
    queuedAttachmentsRef.current = queuedAttachments;
  }, [queuedAttachments]);

  useEffect(
    () => () => {
      for (const item of queuedAttachmentsRef.current) {
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      }
      queuedAttachmentsRef.current = [];
    },
    [],
  );

  const openImagePreview = useCallback((image: PreviewImage) => setPreviewImage(image), []);
  const closeImagePreview = useCallback(() => setPreviewImage(null), []);

  useEffect(() => {
    if (!threadId || (queuedTurns.length === 0 && queueChangeEventId === undefined)) return;
    let disposed = false;
    let refreshing = false;
    const refreshQueuedTurns = async () => {
      if (disposed || refreshing) return;
      refreshing = true;
      try {
        const next = await api.queuedTurns(threadId);
        if (!disposed && attachmentThreadRef.current === threadId) {
          setQueuedTurns(
            next.filter(
              (queuedTurn) =>
                !cancelledQueuedTurnKeysRef.current.has(queuedTurnKey(threadId, queuedTurn.id)),
            ),
          );
        }
      } catch {
        // The retained queue projection is still visible while a refresh is temporarily unavailable.
      } finally {
        refreshing = false;
      }
    };
    void refreshQueuedTurns();
    if (queuedTurns.length === 0) return () => void (disposed = true);
    const timer = window.setInterval(() => void refreshQueuedTurns(), QUEUED_TURN_POLL_INTERVAL_MS);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [queueChangeEventId, queuedTurns.length, threadId]);

  useEffect(() => {
    if (!mobileNavigationOpen) return;
    const navigation = document.getElementById('workspace-navigation');
    if (!navigation) return;
    const focusableSelector =
      'button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';
    const focusable = () =>
      [...navigation.querySelectorAll<HTMLElement>(focusableSelector)].filter(
        (element) => element.offsetParent !== null,
      );
    navigation.querySelector<HTMLElement>('.mobile-nav-close')?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setMobileNavigationOpen(false);
        window.setTimeout(() => mobileNavigationToggleRef.current?.focus());
        return;
      }
      if (event.key !== 'Tab') return;
      const controls = focusable();
      if (!controls.length) return;
      const first = controls[0]!;
      const last = controls.at(-1);
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [mobileNavigationOpen]);

  function closeMobileNavigation() {
    setMobileNavigationOpen(false);
    window.setTimeout(() => mobileNavigationToggleRef.current?.focus());
  }

  useEffect(() => {
    if (!showDiagnostics || accountLoginOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setShowDiagnostics(false);
      window.setTimeout(() => statusToggleRef.current?.focus());
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [accountLoginOpen, showDiagnostics]);

  function closeDiagnostics() {
    setShowDiagnostics(false);
    window.setTimeout(() => statusToggleRef.current?.focus());
  }

  const closeSettings = useCallback(() => {
    setSettingsOpen(false);
    const returnFocus = settingsReturnFocusRef.current ?? settingsButtonRef.current;
    settingsReturnFocusRef.current = null;
    window.setTimeout(() => returnFocus?.focus());
  }, []);

  const refreshProfile = useCallback(
    () => refreshCapabilityForThread(selectedThreadRef.current?.id ?? null),
    [],
  );
  async function refreshCapabilityForThread(requestedThreadId: string | null): Promise<void> {
    const requestId = ++capabilityRequestRef.current;
    const next = await api.capabilities(requestedThreadId);
    if (
      requestId === capabilityRequestRef.current &&
      (selectedThreadRef.current?.id ?? null) === requestedThreadId
    ) {
      setCapability(next);
    }
  }

  useEffect(() => {
    if (!showDiagnostics) return;
    let disposed = false;
    setStatusRefreshing(true);
    setStatusRefreshError(null);
    void refreshCapabilityForThread(threadId)
      .catch((cause: unknown) => {
        if (!disposed) {
          const message = errorMessage(cause);
          setStatusRefreshError(message);
          setError(message);
        }
      })
      .finally(() => {
        if (!disposed) setStatusRefreshing(false);
      });
    return () => {
      disposed = true;
      capabilityRequestRef.current += 1;
      setStatusRefreshing(false);
    };
  }, [latestCompletedTurnEventId, showDiagnostics, threadId]);

  function closeAccountLoginDialog() {
    setAccountLoginOpen(false);
    setAccountLogin(null);
    setAccountLoginError(null);
    setAccountLoginCopyNotice(null);
    window.setTimeout(() => accountSwitchButtonRef.current?.focus());
  }

  async function refreshCapabilitiesAfterLogin() {
    try {
      await refreshCapabilityForThread(selectedThreadRef.current?.id ?? null);
    } catch (cause) {
      setAccountLoginError(
        `Вход завершён, но статус аккаунта не обновился: ${errorMessage(cause)}`,
      );
    }
  }

  async function startAccountLogin() {
    setAccountLoginOpen(true);
    setAccountLogin(null);
    setAccountLoginError(null);
    setAccountLoginCopyNotice(null);
    setAccountLoginBusy(true);
    try {
      const next = await api.startCodexAccountLogin(session.csrfToken);
      setAccountLogin(next);
      if (next.state === 'succeeded') await refreshCapabilitiesAfterLogin();
    } catch (cause) {
      if (
        cause instanceof ApiError &&
        cause.status === 409 &&
        cause.code === 'CODEX_ACCOUNT_LOGIN_PENDING'
      ) {
        try {
          setAccountLogin(await api.codexAccountLogin());
          setAccountLoginError(
            'Смена аккаунта уже запущена. Продолжаем ожидать подтверждение входа.',
          );
        } catch (statusCause) {
          setAccountLoginError(
            `Смена аккаунта уже запущена, но её статус недоступен: ${errorMessage(statusCause)}`,
          );
        }
      } else {
        const message =
          cause instanceof ApiError &&
          cause.status === 409 &&
          cause.code === 'CODEX_ACCOUNT_LOGIN_BUSY'
            ? 'Сейчас Codex занят задачей или субагентом. Дождитесь их завершения и повторите попытку.'
            : `Не удалось начать смену аккаунта: ${errorMessage(cause)}`;
        setAccountLoginError(message);
      }
    } finally {
      setAccountLoginBusy(false);
    }
  }

  async function cancelAccountLogin() {
    if (accountLoginBusy) return;
    setAccountLoginBusy(true);
    setAccountLoginError(null);
    try {
      const next = await api.cancelCodexAccountLogin(session.csrfToken);
      setAccountLogin(next);
      if (next.state === 'succeeded') {
        await refreshCapabilitiesAfterLogin();
      } else if (next.state === 'failed') {
        setAccountLoginError(next.message ?? 'Не удалось завершить вход. Попробуйте ещё раз.');
      } else if (next.state === 'idle') {
        setAccountLogin(null);
        setAccountLoginOpen(false);
        setActionNotice('Смена аккаунта отменена. Текущий аккаунт сохранён.');
        window.setTimeout(() => accountSwitchButtonRef.current?.focus());
      } else {
        setAccountLoginError('Отмена ещё выполняется. Ожидаем подтверждение сервера.');
      }
    } catch (cause) {
      setAccountLoginError(`Не удалось отменить вход: ${errorMessage(cause)}`);
    } finally {
      setAccountLoginBusy(false);
    }
  }

  async function copyAccountLoginCode() {
    if (!accountLogin?.userCode) return;
    try {
      await navigator.clipboard.writeText(accountLogin.userCode);
      setAccountLoginCopyNotice('Код скопирован.');
    } catch {
      setAccountLoginCopyNotice('Не удалось скопировать код. Выделите и скопируйте его вручную.');
    }
  }

  useEffect(() => {
    if (!accountLoginOpen || accountLogin?.state !== 'pending') return;
    let disposed = false;
    let checking = false;
    let attempts = 0;
    let timer = 0;
    const poll = async () => {
      if (disposed || checking) return;
      if (attempts >= ACCOUNT_LOGIN_MAX_POLLS) {
        setAccountLoginError('Время ожидания входа истекло. Отмените вход и попробуйте снова.');
        window.clearInterval(timer);
        return;
      }
      if (accountLogin.expiresAt && Date.parse(accountLogin.expiresAt) <= Date.now()) {
        setAccountLoginError('Одноразовый код истёк. Отмените вход и запросите новый код.');
        window.clearInterval(timer);
        return;
      }
      attempts += 1;
      checking = true;
      try {
        const next = await api.codexAccountLogin();
        if (disposed) return;
        setAccountLogin(next);
        if (next.state === 'succeeded') {
          window.clearInterval(timer);
          setAccountLoginError(null);
          try {
            await refreshCapabilityForThread(selectedThreadRef.current?.id ?? null);
          } catch (cause) {
            if (!disposed)
              setAccountLoginError(
                `Вход завершён, но статус аккаунта не обновился: ${errorMessage(cause)}`,
              );
          }
        } else if (next.state === 'failed') {
          window.clearInterval(timer);
          setAccountLoginError(next.message ?? 'Не удалось завершить вход. Попробуйте ещё раз.');
        } else {
          setAccountLoginError(null);
        }
      } catch (cause) {
        if (!disposed)
          setAccountLoginError(`Не удалось проверить состояние входа: ${errorMessage(cause)}`);
      } finally {
        checking = false;
      }
    };
    timer = window.setInterval(() => void poll(), ACCOUNT_LOGIN_POLL_INTERVAL_MS);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [accountLogin?.expiresAt, accountLogin?.state, accountLoginOpen]);

  useEffect(() => {
    if (codexUpdate?.state !== 'applying') return;
    let disposed = false;
    let checking = false;
    const poll = async () => {
      if (disposed || checking) return;
      checking = true;
      try {
        const next = await api.codexUpdate();
        if (!disposed) {
          setCodexUpdate(next);
          setCodexUpdateError(null);
        }
      } catch (cause) {
        if (!disposed)
          setCodexUpdateError(`Не удалось проверить обновление: ${errorMessage(cause)}`);
      } finally {
        checking = false;
      }
    };
    const timer = window.setInterval(() => void poll(), CODEX_UPDATE_POLL_INTERVAL_MS);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [codexUpdate?.state]);

  useEffect(() => {
    if (
      codexUpdate?.state !== 'current' ||
      codexUpdate.lastResult?.status !== 'succeeded' ||
      !codexUpdate.lastResult.completedAt ||
      refreshedCodexUpdateRef.current === codexUpdate.lastResult.completedAt
    )
      return;
    refreshedCodexUpdateRef.current = codexUpdate.lastResult.completedAt;
    void Promise.all([
      refreshCapabilityForThread(selectedThreadRef.current?.id ?? null),
      api.models(),
    ])
      .then(([, nextModels]) => {
        setModels(nextModels);
        setModel((currentModel) => {
          const selectedModel = nextModels.find((item) => item.id === currentModel);
          const nextModel =
            selectedModel ?? nextModels.find((item) => item.isDefault) ?? nextModels[0] ?? null;
          setEffort((currentEffort) =>
            nextModel?.supportedReasoningEfforts.some(
              (item) => item.reasoningEffort === currentEffort,
            )
              ? currentEffort
              : (nextModel?.defaultReasoningEffort ?? ''),
          );
          return nextModel?.id ?? '';
        });
        setActionNotice('Codex обновлён. Чаты и файлы сохранены.');
      })
      .catch((cause: unknown) => {
        setCodexUpdateError(
          `Codex обновлён, но его статус пока недоступен: ${errorMessage(cause)}`,
        );
      });
  }, [codexUpdate]);

  async function togglePushNotifications(): Promise<void> {
    if (!threadId || pushNotificationBusy) return;
    const notificationCapability = capability?.notifications;
    if (!notificationCapability?.available || !notificationCapability.vapidPublicKey) {
      setPushNotificationState('unavailable');
      return;
    }
    const supportIssue = pushSupportIssue();
    if (supportIssue) {
      setPushNotificationState(supportIssue);
      return;
    }

    setPushNotificationBusy(true);
    try {
      const registration = await navigator.serviceWorker.getRegistration('/');
      const currentSubscription = await registration?.pushManager.getSubscription();
      if (pushNotificationState === 'subscribed') {
        if (currentSubscription) {
          await api.deletePushSubscription(
            session.csrfToken,
            threadId,
            currentSubscription.endpoint,
          );
        }
        setPushNotificationState('unsubscribed');
        setActionNotice('Уведомления для этого чата отключены на этом устройстве.');
        return;
      }

      const permission =
        Notification.permission === 'default'
          ? await Notification.requestPermission()
          : Notification.permission;
      if (permission !== 'granted') {
        setPushNotificationState('denied');
        setActionNotice(null);
        return;
      }

      let activeRegistration = registration;
      if (!activeRegistration) {
        await navigator.serviceWorker.register('/push-service-worker.js', { scope: '/' });
        activeRegistration = await navigator.serviceWorker.ready;
      }
      const subscription =
        currentSubscription ??
        (await activeRegistration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: vapidKeyBuffer(notificationCapability.vapidPublicKey),
        }));
      await api.savePushSubscription(session.csrfToken, threadId, subscription.toJSON());
      setPushNotificationState('subscribed');
      setActionNotice('Уведомления для этого чата включены на этом устройстве.');
    } catch (cause) {
      setPushNotificationState('error');
      setActionNotice(null);
      setError(`Не удалось изменить уведомления: ${errorMessage(cause)}`);
    } finally {
      setPushNotificationBusy(false);
    }
  }

  function persistRuntimePreferences(input: Omit<RuntimePreferences, 'updatedAt'>) {
    preferencesWriteRef.current = preferencesWriteRef.current
      .catch(() => undefined)
      .then(async () => {
        await api.updateRuntimePreferences(session.csrfToken, input);
      })
      .catch((cause: unknown) =>
        setError(`Не удалось сохранить параметры: ${errorMessage(cause)}`),
      );
  }

  function rememberRuntimePreferences(patch: Partial<Omit<RuntimePreferences, 'updatedAt'>>): void {
    const next = {
      model: patch.model === undefined ? model || null : patch.model,
      reasoningEffort: patch.reasoningEffort === undefined ? effort || null : patch.reasoningEffort,
      permissionPreset: patch.permissionPreset ?? permission,
      approvalPolicy: patch.approvalPolicy ?? approvalPolicy,
    };
    setModel(next.model ?? '');
    setEffort(next.reasoningEffort ?? '');
    setPermission(next.permissionPreset);
    setApprovalPolicy(next.approvalPolicy);
    persistRuntimePreferences(next);
  }

  useEffect(() => {
    const navigationEpoch = navigationEpochRef.current;
    let cancelled = false;
    const preferencesRequest = api.runtimePreferences();
    const showNavigation = (navigation: { projects: Project[]; threads: Thread[] }) => {
      const activeThreads = navigation.threads.filter((item) => !item.archived);
      const linkedThreadId = new URLSearchParams(window.location.search).get('threadId');
      const linkedThread = activeThreads.find((item) => item.id === linkedThreadId);
      const preferredProjectId = selectedProjectIdRef.current;
      const nextProjectId =
        linkedThread && navigation.projects.some((item) => item.id === linkedThread.projectId)
          ? linkedThread.projectId
          : preferredProjectId && navigation.projects.some((item) => item.id === preferredProjectId)
            ? preferredProjectId
            : (navigation.projects[0]?.id ?? null);
      setProjects(navigation.projects);
      setProjectId(nextProjectId);
      if (!archiveView) {
        const selectedThreads = activeThreads.filter((item) => item.projectId === nextProjectId);
        setThreads(preserveVerifiedStatus(selectedThreads));
        setThreadId((current) =>
          linkedThread && selectedThreads.some((item) => item.id === linkedThread.id)
            ? linkedThread.id
            : selectedThreads.some((item) => item.id === current)
              ? current
              : (selectedThreads[0]?.id ?? null),
        );
      }
      setRecentThreads(
        [...activeThreads]
          .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))
          .slice(0, 20),
      );
    };
    const cachedNavigation = readNavigationCache(session.username);
    if (cachedNavigation) showNavigation(cachedNavigation);
    void api
      .navigation()
      .then((navigation) => {
        if (cancelled || navigationEpoch !== navigationEpochRef.current) return;
        showNavigation(navigation);
        writeNavigationCache(session.username, navigation);
      })
      .catch((cause: unknown) => {
        if (!cancelled && navigationEpoch === navigationEpochRef.current)
          setError(errorMessage(cause));
      });
    void preferencesRequest
      .then((preferences) => {
        if (cancelled || navigationEpoch !== navigationEpochRef.current) return;
        setModel(preferences.model ?? '');
        setEffort(preferences.reasoningEffort ?? '');
        setPermission(preferences.permissionPreset);
        setApprovalPolicy(preferences.approvalPolicy);
      })
      .catch((cause: unknown) => {
        if (!cancelled && navigationEpoch === navigationEpochRef.current)
          setError(errorMessage(cause));
      });
    void Promise.all([api.models(), preferencesRequest])
      .then(([modelList, preferences]) => {
        if (cancelled || navigationEpoch !== navigationEpochRef.current) return;
        setModels(modelList);
        const defaultModel = modelList.find((item) => item.isDefault) ?? modelList[0] ?? null;
        const preferredModel =
          modelList.find((item) => item.id === preferences.model) ?? defaultModel;
        const preferredEffort = preferredModel?.supportedReasoningEfforts.some(
          (item) => item.reasoningEffort === preferences.reasoningEffort,
        )
          ? (preferences.reasoningEffort ?? '')
          : (preferredModel?.defaultReasoningEffort ?? '');
        setModel(preferredModel?.id ?? '');
        setEffort(preferredEffort);
      })
      .catch((cause: unknown) => {
        if (!cancelled && navigationEpoch === navigationEpochRef.current)
          setError(
            `Каталог моделей временно недоступен. Сохранённый выбор будет использован без изменений. ${errorMessage(cause)}`,
          );
      });
    const initialRequest = capabilityRequestRef.current;
    void api
      .capabilities()
      .then((systemCapability) => {
        if (
          !cancelled &&
          initialRequest === capabilityRequestRef.current &&
          navigationEpoch === navigationEpochRef.current
        )
          setCapability(systemCapability);
      })
      .catch((cause: unknown) => {
        if (!cancelled && navigationEpoch === navigationEpochRef.current)
          setError(
            `Статус Codex временно недоступен, но сохранённые проекты и чаты доступны. ${errorMessage(cause)}`,
          );
      });
    void api
      .resourceLimits()
      .then(setResourceLimits)
      .catch((cause: unknown) => setResourceError(errorMessage(cause)));
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!projectId) {
      setThreads([]);
      setThreadId(null);
      return;
    }
    const navigationEpoch = navigationEpochRef.current;
    let cancelled = false;
    setError(null);
    void (
      archiveView
        ? api.threads(projectId, true)
        : api.navigation().then((navigation) => {
            writeNavigationCache(session.username, navigation);
            return navigation.threads.filter(
              (item) => item.projectId === projectId && !item.archived,
            );
          })
    )
      .then((items) => {
        if (cancelled || navigationEpoch !== navigationEpochRef.current) return;
        setThreads(preserveVerifiedStatus(items));
        setThreadId((current) =>
          items.some((item) => item.id === current) ? current : (items[0]?.id ?? null),
        );
      })
      .catch((cause: unknown) => {
        if (!cancelled && navigationEpoch === navigationEpochRef.current)
          setError(errorMessage(cause));
      });
    if (!archiveView) {
      void api
        .threads(projectId, false)
        .then((items) => {
          if (cancelled || navigationEpoch !== navigationEpochRef.current) return;
          setThreads(preserveVerifiedStatus(items));
          setThreadId((current) =>
            items.some((item) => item.id === current) ? current : (items[0]?.id ?? null),
          );
        })
        .catch(() => {
          // Saved navigation is still usable while native discovery is unavailable.
        });
    }
    return () => {
      cancelled = true;
    };
  }, [projectId, archiveView]);

  useEffect(() => {
    let cancelled = false;
    let refreshing = false;

    const refreshServerNavigation = async () => {
      if (refreshing || document.visibilityState === 'hidden') return;
      refreshing = true;
      const navigationEpoch = navigationEpochRef.current;
      try {
        const [projectList, resourceSnapshot, threadSubagents] = await Promise.all([
          api.projects(),
          api.resourceLimits().catch(() => null),
          threadId ? api.subagents(threadId).catch(() => null) : Promise.resolve([]),
        ]);
        const activeThreads = await Promise.all(
          projectList.map((project) => api.threads(project.id, false)),
        );
        const selectedIndex = projectList.findIndex((project) => project.id === projectId);
        const archivedThreads =
          selectedIndex >= 0 && archiveView && projectId
            ? await api.threads(projectId, true)
            : null;
        if (cancelled || navigationEpoch !== navigationEpochRef.current) return;
        setProjects(projectList);
        if (resourceSnapshot) setResourceLimits(resourceSnapshot);
        if (threadSubagents) setSubagents((current) => mergeSubagents(current, threadSubagents));
        if (selectedIndex < 0) {
          invalidateNavigationRequests();
          const nextThreads = activeThreads[0] ?? [];
          setProjectId(projectList[0]?.id ?? null);
          setArchiveView(false);
          setThreads(preserveVerifiedStatus(nextThreads));
          setThreadId(nextThreads[0]?.id ?? null);
          setComposer('');
        } else {
          const nextThreads = archiveView
            ? (archivedThreads ?? [])
            : (activeThreads[selectedIndex] ?? []);
          setThreads(preserveVerifiedStatus(nextThreads));
          setThreadId((current) =>
            nextThreads.some((item) => item.id === current)
              ? current
              : (nextThreads[0]?.id ?? null),
          );
        }
        setRecentThreads(
          activeThreads
            .flat()
            .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))
            .slice(0, 20),
        );
      } catch {
        // The selected-thread SSE remains authoritative while a background refresh is unavailable.
      } finally {
        refreshing = false;
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') void refreshServerNavigation();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    const timer = window.setInterval(() => void refreshServerNavigation(), 30_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [archiveView, projectId, threadId]);

  useEffect(() => {
    deferredHistoryRetryAttemptedRef.current = null;
    deferredHistoryRetryCompletedRef.current = null;
    window.clearTimeout(deferredHistoryRetryTimerRef.current);
    return () => window.clearTimeout(deferredHistoryRetryTimerRef.current);
  }, [threadId]);

  useEffect(() => {
    const previousThreadId = attachmentThreadRef.current;
    attachmentThreadRef.current = threadId;
    closeImagePreview();
    if (previousThreadId && previousThreadId !== threadId) {
      for (const upload of activeUploadsRef.current.values()) {
        if (upload.threadId === previousThreadId) upload.abort();
      }
      const previousQueue = queuedAttachmentsRef.current;
      for (const item of previousQueue) {
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
        if (item.uploaded)
          void api.deleteAttachment(csrfTokenRef.current, previousThreadId, item.uploaded.id);
      }
      queuedAttachmentsRef.current = [];
    }
    setQueuedAttachments((current) => {
      current.forEach((item) => {
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      });
      return [];
    });
    setAttachmentNotice(null);
    setThreadAttachmentBytes(0);
    setQueuedTurns([]);
    setCancellableAmbiguousTurnKeys(new Set());
    setSubagents([]);
    setServerTurnNavigation(null);
    runtimeSnapshotCursorRef.current = 0;
    setEventStreamStart(null);
    setThreadLoadError(null);
    setVerifiedThreadId(null);
    verifiedThreadRef.current = null;
    setThreadHistoryWarning(null);
    setThreadHistoryWarningCode(null);
    setThreadHistoryTruncated(false);
    setOldestEventId(null);
    setLoadingOlderHistory(false);
    setLoadingTurnNavigationKey(null);
    loadingOlderHistoryRef.current = false;
    setOlderHistoryError(null);
    setPendingInteractionsTruncated(false);
    historyCacheReadyThreadRef.current = null;
    pendingPrependScrollRef.current = null;
    pendingTurnNavigationRef.current = null;
    restoredTurnNavigationKeysRef.current.clear();
    if (!threadId) {
      setThreadLoadState('idle');
      return;
    }
    setThreadLoadState('loading');
    const requestedThreadId = threadId;
    let cancelled = false;
    void (async () => {
      const snapshotRequest = api.threadSnapshot(requestedThreadId).then(
        (value) => ({ value, error: null as unknown }),
        (cause: unknown) => ({ value: null, error: cause }),
      );
      const historyRequest = api.thread(requestedThreadId).then(
        (value) => ({ value, error: null as unknown }),
        (cause: unknown) => ({ value: null, error: cause }),
      );
      // The first usable source paints immediately. A late preview cannot replace verified history.
      const cacheRead = readThreadHistoryCache(session.username, requestedThreadId).catch(
        () => null,
      );
      const cached = await Promise.race([
        cacheRead,
        // Empty previews contain no messages to paint. Keep IndexedDB in the
        // race with the detail request, but never defer access errors.
        snapshotRequest.then(({ value }) =>
          value && !value.events.length && !value.conversationEvents?.length ? cacheRead : null,
        ),
        historyRequest.then(() => null),
      ]);
      let hasUsableSnapshot = Boolean(cached?.events.length);
      if (cancelled) return;
      historyCacheReadyThreadRef.current = requestedThreadId;
      if (cached?.events.length) {
        mergeEvents(cached.events, requestedThreadId, 'snapshot');
        setOldestEventId(cached.oldestEventId);
        setThreadHistoryTruncated(cached.hasMore);
        setThreadLoadState('ready');
      }
      const first = await Promise.race([
        snapshotRequest.then(() => 'preview'),
        historyRequest.then(() => 'detail'),
      ]);
      const ordered = first === 'detail' ? [historyRequest] : [snapshotRequest, historyRequest];
      for (const pendingRequest of ordered) {
        try {
          const result = await pendingRequest;
          if (result.error)
            throw result.error instanceof Error
              ? result.error
              : new Error(errorMessage(result.error));
          const history = result.value;
          if (!history) throw new Error('История чата недоступна');
          if (cancelled) return;
          const historyCursor = history.eventCursor ?? history.events.at(-1)?.id ?? 0;
          runtimeSnapshotCursorRef.current = historyCursor;
          setThreads((current) =>
            current.map((item) => (item.id === requestedThreadId ? history.data : item)),
          );
          setRecentThreads((current) =>
            current.map((item) => (item.id === requestedThreadId ? history.data : item)),
          );
          const firstPersistedEventId = history.events.find((event) => event.id > 0)?.id ?? null;
          const serverOldestEventId = history.oldestEventId ?? firstPersistedEventId;
          const cachedEarlierEvents =
            cached?.events.filter(
              (event) =>
                event.id > 0 && (serverOldestEventId === null || event.id < serverOldestEventId),
            ) ?? [];
          replaceSnapshot(
            [
              ...cachedEarlierEvents,
              ...history.events,
              ...(history.pendingInteractionEvents ?? []),
            ],
            requestedThreadId,
          );
          prependHistory(history.conversationEvents ?? [], requestedThreadId);
          const retainedOldestEventId =
            cached?.oldestEventId &&
            (!serverOldestEventId || cached.oldestEventId < serverOldestEventId)
              ? cached.oldestEventId
              : serverOldestEventId;
          setOldestEventId(retainedOldestEventId);
          setEventStreamStart({ threadId: requestedThreadId, cursor: historyCursor });
          setServerTurnNavigation(history.turnNavigation ?? null);
          setQueuedTurns(
            (history.queuedTurns ?? []).filter(
              (queuedTurn) =>
                !cancelledQueuedTurnKeysRef.current.has(
                  queuedTurnKey(requestedThreadId, queuedTurn.id),
                ),
            ),
          );
          const historySubagents = history.subagents;
          if (historySubagents)
            setSubagents((current) => mergeSubagents(current, historySubagents));
          const deferredHistory =
            history.historyState === 'degraded' &&
            history.historyWarning === 'HISTORY_LOADING_DEFERRED';
          setThreadHistoryWarning(
            history.historyState === 'degraded'
              ? deferredHistory
                ? 'Показаны последние сохранённые сообщения. Полная история загружается в фоне.'
                : history.historyWarning === 'REFRESH_PENDING'
                  ? 'Показаны сохранённые сообщения. Проверяем текущее состояние чата.'
                  : 'Показана сохранённая история. Свежая сверка с Codex временно недоступна.'
              : null,
          );
          setThreadHistoryWarningCode(
            history.historyState === 'degraded' ? (history.historyWarning ?? 'DEGRADED') : null,
          );
          setThreadHistoryTruncated(
            retainedOldestEventId === cached?.oldestEventId
              ? cached.hasMore
              : history.historyTruncated === true,
          );
          setPendingInteractionsTruncated(history.pendingInteractionsTruncated === true);
          if (deferredHistory && deferredHistoryRetryAttemptedRef.current !== requestedThreadId) {
            deferredHistoryRetryAttemptedRef.current = requestedThreadId;
            window.clearTimeout(deferredHistoryRetryTimerRef.current);
            deferredHistoryRetryTimerRef.current = window.setTimeout(() => {
              if (attachmentThreadRef.current === requestedThreadId) {
                deferredHistoryRetryCompletedRef.current = requestedThreadId;
                setThreadReloadToken((current) => current + 1);
              }
            }, 1_500);
          }
          automaticThreadRetryRef.current = null;
          setThreadLoadState('ready');
          setThreadLoadError(null);
          if (pendingRequest === historyRequest && history.historyState !== 'degraded') {
            verifiedThreadRef.current = history.data;
            setVerifiedThreadId(requestedThreadId);
          }
          hasUsableSnapshot ||= Boolean(
            history.events.length || history.conversationEvents?.length,
          );
        } catch (cause: unknown) {
          if (!cancelled) {
            const authoritativeCacheRejection =
              cause instanceof ApiError && [401, 403, 404].includes(cause.status);
            if (authoritativeCacheRejection) {
              replaceSnapshot([], requestedThreadId);
              setOldestEventId(null);
              setThreadHistoryTruncated(false);
              setEventStreamStart(null);
              if (cause.status === 401) {
                disableThreadHistoryCacheWrites();
                clearNavigationCache();
                onSignedOut();
                await clearThreadHistoryCache();
                return;
              }
              await clearThreadHistoryCache();
              if (cancelled || attachmentThreadRef.current !== requestedThreadId) return;
              setThreadLoadState('error');
              setThreadLoadError(errorMessage(cause));
            } else if (!hasUsableSnapshot) {
              setThreadLoadState('error');
              setThreadLoadError(errorMessage(cause));
            } else {
              setThreadHistoryWarning(
                'Показана сохранённая история. Свежая сверка с сервером временно недоступна.',
              );
              setThreadHistoryWarningCode('CACHE_REVALIDATION_FAILED');
            }
            if (!authoritativeCacheRejection)
              setEventStreamStart({ threadId: requestedThreadId, cursor: 0 });
          }
        }
      }
    })();
    void api
      .attachments(requestedThreadId)
      .then((attachments) => {
        if (cancelled) return;
        setThreadAttachmentBytes(
          attachments.reduce((total, attachment) => total + attachment.sizeBytes, 0),
        );
      })
      .catch((cause: unknown) => {
        if (!cancelled)
          setAttachmentNotice(
            `История чата загружена, но список вложений временно недоступен. ${errorMessage(cause)}`,
          );
      });
    void api
      .subagents(requestedThreadId)
      .then((threadSubagents) => {
        if (!cancelled) setSubagents((current) => mergeSubagents(current, threadSubagents));
      })
      .catch(() => {
        // Subagent observability is optional and must not hide the chat history.
      });
    return () => {
      cancelled = true;
    };
  }, [
    closeImagePreview,
    mergeEvents,
    replaceSnapshot,
    onSignedOut,
    session.username,
    threadId,
    threadReloadToken,
  ]);

  useEffect(() => {
    window.clearTimeout(historyCacheWriteTimerRef.current);
    if (!threadId || historyCacheReadyThreadRef.current !== threadId || events.length === 0) return;
    const cachedThreadId = threadId;
    historyCacheWriteTimerRef.current = window.setTimeout(() => {
      if (attachmentThreadRef.current !== cachedThreadId) return;
      void writeThreadHistoryCache({
        username: session.username,
        threadId: cachedThreadId,
        events,
        oldestEventId,
        hasMore: threadHistoryTruncated,
        savedAt: Date.now(),
      });
    }, 250);
    return () => window.clearTimeout(historyCacheWriteTimerRef.current);
  }, [events, oldestEventId, session.username, threadHistoryTruncated, threadId]);

  useEffect(() => {
    if (
      !threadId ||
      threadLoadState !== 'error' ||
      streamState !== 'open' ||
      automaticThreadRetryRef.current === threadId
    )
      return;
    automaticThreadRetryRef.current = threadId;
    setThreadReloadToken((current) => current + 1);
  }, [streamState, threadId, threadLoadState]);

  useEffect(() => {
    if (
      !threadId ||
      streamState !== 'open' ||
      threadHistoryWarningCode !== 'HISTORY_LOADING_DEFERRED' ||
      deferredHistoryRetryAttemptedRef.current !== threadId ||
      deferredHistoryRetryCompletedRef.current === threadId
    )
      return;
    window.clearTimeout(deferredHistoryRetryTimerRef.current);
    deferredHistoryRetryCompletedRef.current = threadId;
    setThreadReloadToken((current) => current + 1);
  }, [streamState, threadHistoryWarningCode, threadId]);

  async function refreshThreads(selectId?: string | null) {
    if (!projectId) return;
    const navigationEpoch = navigationEpochRef.current;
    const requestedProjectId = projectId;
    const requestedArchiveView = archiveView;
    const items = await api.threads(requestedProjectId, requestedArchiveView);
    if (navigationEpoch !== navigationEpochRef.current) return;
    setThreads(preserveVerifiedStatus(items));
    setThreadId((current) => {
      if (selectId === null) return null;
      const preferred = selectId ?? current;
      return items.some((item) => item.id === preferred) ? preferred : (items[0]?.id ?? null);
    });
  }

  async function refreshRecentThreads(
    sourceProjects = projects,
    navigationEpoch = navigationEpochRef.current,
  ) {
    const projectThreads = await Promise.all(
      sourceProjects.map((project) => api.threads(project.id, false)),
    );
    if (navigationEpoch !== navigationEpochRef.current) return;
    setRecentThreads(
      projectThreads
        .flat()
        .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))
        .slice(0, 20),
    );
  }

  async function createProject(name: string, path: string) {
    try {
      const project = await api.createProject(session.csrfToken, { name, path });
      invalidateNavigationRequests();
      setProjects((current) => [...current, project]);
      setProjectId(project.id);
      setArchiveView(false);
    } catch (cause) {
      setError(errorMessage(cause));
      throw cause;
    }
  }

  async function openArchivedProjects() {
    setArchivedProjectsOpen(true);
    setArchivedProjectsLoading(true);
    setArchivedProjectsError(null);
    try {
      setArchivedProjects(await api.projects(true));
    } catch (cause) {
      setArchivedProjectsError(`Не удалось загрузить архив проектов. ${errorMessage(cause)}`);
    } finally {
      setArchivedProjectsLoading(false);
    }
  }

  async function archiveProject(id: string) {
    try {
      await api.archiveProject(session.csrfToken, id);
    } catch (cause) {
      setError(projectArchiveErrorMessage(cause));
      return;
    }

    invalidateNavigationRequests();
    const remainingProjects = projects.filter((project) => project.id !== id);
    setProjects(remainingProjects);
    setRecentThreads((current) => current.filter((item) => item.projectId !== id));
    if (projectId === id) {
      setProjectId(remainingProjects[0]?.id ?? null);
      setThreadId(null);
      setThreads([]);
      setArchiveView(false);
    }
  }

  async function restoreProject(id: string) {
    setRestoringProjectIds((current) => new Set(current).add(id));
    setArchivedProjectsError(null);
    try {
      const restored = await api.unarchiveProject(session.csrfToken, id);
      const navigationEpoch = invalidateNavigationRequests();
      setArchivedProjects((current) => current.filter((project) => project.id !== id));
      const activeProjects = await api
        .projects(false)
        .catch(() => [...projects.filter((project) => project.id !== restored.id), restored]);
      setProjects(activeProjects);
      await refreshRecentThreads(activeProjects, navigationEpoch).catch((cause: unknown) => {
        setArchivedProjectsError(
          `Проект восстановлен, но список недавних чатов обновится позже. ${errorMessage(cause)}`,
        );
      });
    } catch (cause) {
      setArchivedProjectsError(
        cause instanceof ApiError && cause.code === 'PROJECT_ARCHIVED'
          ? 'Проект пока остаётся в архиве. Повторите восстановление.'
          : `Не удалось восстановить проект. ${errorMessage(cause)}`,
      );
    } finally {
      setRestoringProjectIds((current) => {
        const next = new Set(current);
        next.delete(id);
        return next;
      });
    }
  }

  async function newThread(targetProjectId = projectId, navigationNotice?: string) {
    if (!targetProjectId) return false;
    setBusy(true);
    try {
      const thread = await api.startThread(session.csrfToken, {
        projectId: targetProjectId,
        ...(model ? { model } : {}),
        ...(effort ? { reasoningEffort: effort } : {}),
        permissionPreset: permission,
        approvalPolicy,
      });
      invalidateNavigationRequests();
      setProjectId(targetProjectId);
      setArchiveView(false);
      setThreads((current) => (targetProjectId === projectId ? [thread, ...current] : [thread]));
      setRecentThreads((current) => [thread, ...current.filter((item) => item.id !== thread.id)]);
      nextThreadNoticeRef.current = navigationNotice ?? null;
      setThreadId(thread.id);
      return true;
    } catch (cause) {
      setError(errorMessage(cause));
      return false;
    } finally {
      setBusy(false);
    }
  }

  function closeContinuationDialog() {
    if (continuationCreating) return;
    setContinuationOpen(false);
    setContinuationDraft(null);
    setContinuationError(null);
    window.setTimeout(() => continuationButtonRef.current?.focus());
  }

  async function openContinuationDialog() {
    if (!threadId || continuationLoading || continuationCreating) return;
    setContinuationOpen(true);
    setContinuationDraft(null);
    setContinuationError(null);
    setContinuationLoading(true);
    try {
      setContinuationDraft(await api.continuationDraft(threadId));
    } catch (cause) {
      setContinuationError(`Не удалось подготовить перенос. ${errorMessage(cause)}`);
    } finally {
      setContinuationLoading(false);
    }
  }

  async function confirmContinuation() {
    const draft = continuationDraft;
    if (
      continuationCreateInFlightRef.current ||
      !draft ||
      draft.completeness === 'insufficient' ||
      !draft.text.trim()
    )
      return;
    continuationCreateInFlightRef.current = true;
    setContinuationCreating(true);
    setContinuationError(null);
    const created = await newThread(
      draft.projectId,
      'Открыт новый чат с кратким контекстом. Старый чат и его задачи не изменены.',
    );
    if (created) {
      setComposer(draft.text);
      setContinuationOpen(false);
      setContinuationDraft(null);
      window.setTimeout(() => composerInputRef.current?.focus());
    } else {
      setContinuationError('Не удалось создать новый чат. Исходный чат не изменён.');
    }
    continuationCreateInFlightRef.current = false;
    setContinuationCreating(false);
  }

  async function archiveThread(id: string) {
    try {
      await api.archiveThread(session.csrfToken, id);
    } catch (cause) {
      setError(archiveErrorMessage(cause, 'archive'));
      return;
    }
    invalidateNavigationRequests();
    setThreads((current) => current.filter((item) => item.id !== id));
    setRecentThreads((current) => current.filter((item) => item.id !== id));
    setError(null);
    const archivedSelection = threadId === id;
    if (archivedSelection) setThreadId(null);
    try {
      await Promise.all([
        refreshThreads(archivedSelection ? null : undefined),
        refreshRecentThreads(),
      ]);
    } catch (cause) {
      setError(`Чат архивирован, но список обновится позже. ${errorMessage(cause)}`);
    }
  }

  async function restoreThread(id: string) {
    try {
      await api.unarchiveThread(session.csrfToken, id);
    } catch (cause) {
      setError(archiveErrorMessage(cause, 'restore'));
      return;
    }
    invalidateNavigationRequests();
    setThreads((current) => current.filter((item) => item.id !== id));
    const restoredSelection = threadId === id;
    if (restoredSelection) setThreadId(null);
    try {
      await Promise.all([
        refreshThreads(restoredSelection ? null : undefined),
        refreshRecentThreads(),
      ]);
    } catch (cause) {
      setError(`Чат восстановлен, но список обновится позже. ${errorMessage(cause)}`);
    }
  }

  async function renameThread(id: string, name: string) {
    try {
      const updated = await api.renameThread(session.csrfToken, id, name);
      setThreads((current) => current.map((item) => (item.id === id ? updated : item)));
      setRecentThreads((current) => current.map((item) => (item.id === id ? updated : item)));
    } catch (cause) {
      setError(errorMessage(cause));
      throw cause;
    }
  }

  function queueFiles(files: File[]) {
    if (!threadId || archiveView) return;
    setAttachmentNotice(null);
    setQueuedAttachments((current) => {
      const next = [...current];
      let totalBytes =
        threadAttachmentBytes + current.reduce((total, item) => total + item.file.size, 0);
      for (const file of files) {
        if (next.length >= MAX_ATTACHMENTS_PER_TURN) {
          setAttachmentNotice(`Можно прикрепить не более ${MAX_ATTACHMENTS_PER_TURN} файлов.`);
          break;
        }
        if (file.size > MAX_ATTACHMENT_BYTES) {
          setAttachmentNotice(`Файл «${file.name}» больше 20 МБ.`);
          continue;
        }
        if (totalBytes + file.size > MAX_THREAD_ATTACHMENT_BYTES) {
          setAttachmentNotice('Для вложений этого чата превышен лимит 50 МБ.');
          continue;
        }
        const previewUrl =
          file.type.startsWith('image/') && typeof URL.createObjectURL === 'function'
            ? URL.createObjectURL(file)
            : null;
        next.push({
          localId: crypto.randomUUID(),
          file,
          previewUrl,
          progress: 0,
          status: 'queued',
          uploaded: null,
          error: null,
        });
        totalBytes += file.size;
      }
      return next;
    });
  }

  async function removeQueuedAttachment(localId: string) {
    const item = queuedAttachments.find((candidate) => candidate.localId === localId);
    if (!item || item.status === 'uploading') return;
    if (item.uploaded && threadId) {
      try {
        await api.deleteAttachment(session.csrfToken, threadId, item.uploaded.id);
      } catch (cause) {
        setError(errorMessage(cause));
        return;
      }
    }
    if (item.previewUrl) {
      setPreviewImage((current) => (current?.src === item.previewUrl ? null : current));
      URL.revokeObjectURL(item.previewUrl);
    }
    setQueuedAttachments((current) => current.filter((candidate) => candidate.localId !== localId));
  }

  async function uploadQueued(thread: string): Promise<Attachment[]> {
    const snapshot = queuedAttachments;
    return Promise.all(
      snapshot.map(async (item) => {
        if (item.uploaded) return item.uploaded;
        setQueuedAttachments((current) =>
          current.map((candidate) =>
            candidate.localId === item.localId
              ? { ...candidate, status: 'uploading', progress: 0, error: null }
              : candidate,
          ),
        );
        const upload = api.uploadAttachment(session.csrfToken, thread, item.file, (progress) =>
          setQueuedAttachments((current) =>
            current.map((candidate) =>
              candidate.localId === item.localId ? { ...candidate, progress } : candidate,
            ),
          ),
        );
        activeUploadsRef.current.set(item.localId, {
          threadId: thread,
          abort: upload.abort,
        });
        try {
          const attachment = await upload.promise;
          setQueuedAttachments((current) =>
            current.map((candidate) =>
              candidate.localId === item.localId
                ? { ...candidate, status: 'uploaded', progress: 100, uploaded: attachment }
                : candidate,
            ),
          );
          return attachment;
        } catch (cause) {
          setQueuedAttachments((current) =>
            current.map((candidate) =>
              candidate.localId === item.localId
                ? { ...candidate, status: 'error', error: errorMessage(cause) }
                : candidate,
            ),
          );
          throw cause;
        } finally {
          activeUploadsRef.current.delete(item.localId);
        }
      }),
    );
  }

  function finishQueuedAttachments(targetThreadId: string, attachments: readonly Attachment[]) {
    if (attachmentThreadRef.current !== targetThreadId) return;
    setThreadAttachmentBytes(
      (current) =>
        current + attachments.reduce((total, attachment) => total + attachment.sizeBytes, 0),
    );
    setPreviewImage((preview) =>
      preview && queuedAttachments.some((item) => item.previewUrl === preview.src) ? null : preview,
    );
    setQueuedAttachments((current) => {
      current.forEach((item) => {
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      });
      return [];
    });
    setAttachmentNotice(null);
  }

  async function send() {
    const text = composer.trim();
    if (text === '/side') {
      showSide();
      setComposer('');
      return;
    }
    if (text === '/status') {
      openStatus();
      setComposer('');
      return;
    }
    if (text === '/skills') {
      await openSettings('skills');
      setComposer('');
      return;
    }
    if (!threadId || archiveView || (!text && !queuedAttachments.length)) return;
    if (sendInFlightRef.current) return;
    sendInFlightRef.current = true;
    setBusy(true);
    setError(null);
    const releaseSend = () => {
      sendInFlightRef.current = false;
      setBusy(false);
    };
    let targetActiveTurnId = activeTurnId;
    let targetActiveRootTurn = activeRootTurn;
    if (active && !activeTurnId && !subagentsOnlyActive) {
      try {
        const refreshed = await api.thread(threadId);
        const refreshedEventCursor = refreshed.eventCursor ?? refreshed.events.at(-1)?.id ?? 0;
        const currentSnapshot = selectedThreadRef.current;
        const currentRuntimeEvent = lastRuntimeEventRef.current;
        const reconciledThread =
          currentSnapshot?.id === threadId &&
          currentRuntimeEvent !== undefined &&
          currentRuntimeEvent.id > refreshedEventCursor
            ? currentSnapshot
            : refreshed.data;
        runtimeSnapshotCursorRef.current = refreshedEventCursor;
        const refreshedSubagents = refreshed.subagents ?? [];
        const reconciledSubagents = mergeSubagents(
          attachmentThreadRef.current === threadId ? subagentsRef.current : [],
          refreshedSubagents,
        );
        const refreshedActiveSubagents = reconciledSubagents.filter(
          (subagent) => subagent.status === 'pendingInit' || subagent.status === 'running',
        ).length;
        setThreads((current) =>
          current.map((item) => (item.id === threadId ? reconciledThread : item)),
        );
        setRecentThreads((current) =>
          current.map((item) => (item.id === threadId ? reconciledThread : item)),
        );
        mergeEvents(
          [
            ...(refreshed.conversationEvents ?? []),
            ...refreshed.events,
            ...(refreshed.pendingInteractionEvents ?? []),
          ],
          threadId,
          'snapshot',
        );
        setPendingInteractionsTruncated(refreshed.pendingInteractionsTruncated === true);
        setServerTurnNavigation(refreshed.turnNavigation ?? null);
        setSubagents(reconciledSubagents);
        targetActiveTurnId = reconciledThread.activeTurnId;
        targetActiveRootTurn =
          reconciledThread.status === 'active' && reconciledThread.activeTurnId !== null;
        const refreshedSubagentsOnlyActive =
          reconciledThread.status === 'active' &&
          reconciledThread.activeTurnId === null &&
          refreshedActiveSubagents > 0;
        if (
          reconciledThread.status === 'active' &&
          !targetActiveTurnId &&
          !refreshedSubagentsOnlyActive
        ) {
          setError('Не удалось определить активную задачу после сверки с Codex. Повторите позже.');
          releaseSend();
          return;
        }
      } catch (cause) {
        setError(`Не удалось сверить состояние активной задачи: ${errorMessage(cause)}`);
        releaseSend();
        return;
      }
    }
    setActionNotice(
      targetActiveRootTurn ? 'Передаём уточнение активной задаче…' : 'Передаём задачу Codex…',
    );
    let attachments: Attachment[] = [];
    let steerAttempted = false;
    try {
      attachments = await uploadQueued(threadId);
      if (targetActiveRootTurn && targetActiveTurnId) {
        steerAttempted = true;
        await api.steer(session.csrfToken, threadId, {
          text,
          expectedTurnId: targetActiveTurnId,
          ...(attachments.length
            ? { attachmentIds: attachments.map((attachment) => attachment.id) }
            : {}),
        });
        setActionNotice(
          'Уточнение принято активной задачей. Выбранная модель применится к следующей новой задаче.',
        );
      } else {
        const result = await api.startTurn(session.csrfToken, threadId, {
          text,
          ...(model ? { model } : {}),
          ...(effort ? { reasoningEffort: effort } : {}),
          permissionPreset: permission,
          approvalPolicy,
          idempotencyKey: crypto.randomUUID(),
          attachmentIds: attachments.map((attachment) => attachment.id),
        });
        if (result.status === 'queued') {
          setQueuedTurns((current) => [
            ...current.filter((item) => item.id !== result.queuedTurn.id),
            result.queuedTurn,
          ]);
          setActionNotice('Задача принята и ожидает запуска.');
        } else {
          setActionNotice('Задача принята Codex.');
        }
      }
      finishQueuedAttachments(threadId, attachments);
      setComposer('');
    } catch (cause) {
      setActionNotice(null);
      if (
        active &&
        cause instanceof ApiError &&
        cause.status === 403 &&
        cause.code === 'CSRF_INVALID'
      ) {
        try {
          const refreshedSession = await api.session();
          onSessionRefresh(refreshedSession);
          if (attachmentThreadRef.current === threadId) {
            setError('Сессия обновлена. Текст сохранён — отправьте уточнение ещё раз.');
          }
        } catch {
          if (attachmentThreadRef.current === threadId) {
            setError('Сессия изменилась. Текст сохранён; обновите страницу и отправьте его снова.');
          }
        }
      } else if (
        targetActiveRootTurn &&
        steerAttempted &&
        attachments.length > 0 &&
        (!(cause instanceof ApiError) ||
          cause.code === 'TURN_COMMAND_OUTCOME_UNKNOWN' ||
          cause.code === 'ATTACHMENT_ALREADY_SENT')
      ) {
        finishQueuedAttachments(threadId, attachments);
        if (attachmentThreadRef.current === threadId) {
          setError(
            `${errorMessage(cause)} Вложения уже могли быть приняты и не будут отправлены повторно. Обновите чат перед следующим уточнением.`,
          );
        }
      } else if (attachmentThreadRef.current === threadId) {
        setError(errorMessage(cause));
      }
    } finally {
      releaseSend();
    }
  }

  async function interruptActiveTurn() {
    if (!threadId || !activeTurnId || interrupting) return;
    const interruptedThreadId = threadId;
    const interruptedTurnId = activeTurnId;
    setInterrupting(true);
    setError(null);
    setActionNotice('Отправляем запрос на остановку…');
    try {
      await api.interrupt(session.csrfToken, interruptedThreadId, interruptedTurnId);
      if (attachmentThreadRef.current === interruptedThreadId)
        setActionNotice('Запрос на остановку принят. Ждём завершения задачи.');
    } catch (cause) {
      if (attachmentThreadRef.current === interruptedThreadId) {
        setActionNotice(null);
        setError(errorMessage(cause));
      }
    } finally {
      setInterrupting(false);
    }
  }

  async function interruptSubagent(subagentId: string) {
    const targetThreadId = threadId;
    if (!targetThreadId || interruptingSubagentIds.has(subagentId)) return;
    setInterruptingSubagentIds((current) => new Set(current).add(subagentId));
    setError(null);
    setActionNotice('Отправляем запрос на остановку агента…');
    try {
      await api.interruptSubagent(session.csrfToken, targetThreadId, subagentId);
      if (attachmentThreadRef.current === targetThreadId)
        setActionNotice('Запрос на остановку агента принят.');
    } catch (cause) {
      setInterruptingSubagentIds((current) => {
        const next = new Set(current);
        next.delete(subagentId);
        return next;
      });
      if (attachmentThreadRef.current === targetThreadId) {
        setActionNotice(null);
        setError(errorMessage(cause));
      }
    }
  }

  async function cancelQueuedTurn(queuedTurn: QueuedTurn) {
    const targetThreadId = threadId;
    if (!targetThreadId || queuedTurn.status !== 'queued') return;
    const cancellationKey = queuedTurnKey(targetThreadId, queuedTurn.id);
    if (
      queuedTurnCancellationsRef.current.has(cancellationKey) ||
      cancelledQueuedTurnKeysRef.current.has(cancellationKey)
    )
      return;
    queuedTurnCancellationsRef.current.add(cancellationKey);
    setCancellingQueuedTurnKeys((current) => new Set(current).add(cancellationKey));
    setError(null);
    setActionNotice(null);
    try {
      await api.cancelQueuedTurn(session.csrfToken, targetThreadId, queuedTurn.id);
      cancelledQueuedTurnKeysRef.current.add(cancellationKey);
      if (attachmentThreadRef.current === targetThreadId) {
        setQueuedTurns((current) => current.filter((item) => item.id !== queuedTurn.id));
        setError(null);
        setActionNotice('Задача отменена и удалена из очереди.');
      }
    } catch (cause) {
      if (
        !cancelledQueuedTurnKeysRef.current.has(cancellationKey) &&
        attachmentThreadRef.current === targetThreadId
      ) {
        setActionNotice(null);
        setError(queuedTurnCancelErrorMessage(cause));
      }
    } finally {
      queuedTurnCancellationsRef.current.delete(cancellationKey);
      setCancellingQueuedTurnKeys((current) => {
        const next = new Set(current);
        next.delete(cancellationKey);
        return next;
      });
    }
  }

  async function reconcileQueuedTurn(queuedTurn: QueuedTurn) {
    const targetThreadId = threadId;
    if (!targetThreadId || queuedTurn.status !== 'needsReview') return;
    const reconciliationKey = queuedTurnKey(targetThreadId, queuedTurn.id);
    if (queuedTurnReconciliationsRef.current.has(reconciliationKey)) return;
    queuedTurnReconciliationsRef.current.add(reconciliationKey);
    setReconcilingQueuedTurnKeys((current) => new Set(current).add(reconciliationKey));
    setError(null);
    setActionNotice(null);
    try {
      const result = await api.reconcileQueuedTurn(
        session.csrfToken,
        targetThreadId,
        queuedTurn.id,
      );
      if (attachmentThreadRef.current !== targetThreadId) return;
      if (result.status === 'stillNeedsReview') {
        setCancellableAmbiguousTurnKeys((current) => {
          const next = new Set(current);
          if (result.canDismissLocal) next.add(reconciliationKey);
          else next.delete(reconciliationKey);
          return next;
        });
        setActionNotice(
          result.reason === 'readFailed'
            ? 'Не удалось получить актуальное состояние Codex. Задача не отправлена повторно и остаётся на проверке.'
            : result.canDismissLocal
              ? 'Codex не нашёл запуск задачи. Запись можно скрыть локально, но это не остановит возможную позднюю задачу Codex.'
              : 'Прежний runtime ещё может подтвердить запуск. Задача не отправлена повторно и пока не может быть отменена.',
        );
        return;
      }

      setQueuedTurns((current) => current.filter((item) => item.id !== queuedTurn.id));
      setCancellableAmbiguousTurnKeys((current) => {
        const next = new Set(current);
        next.delete(reconciliationKey);
        return next;
      });
      setActionNotice(
        result.status === 'dismissed'
          ? 'Запись скрыта локально. Чат можно архивировать, но возможная задача Codex не была остановлена.'
          : 'Запуск задачи найден в Codex. Чат обновлён; повторная отправка не выполнялась.',
      );
      if (result.status === 'dismissed') return;
      try {
        const [history, nextQueuedTurns] = await Promise.all([
          api.thread(targetThreadId),
          api.queuedTurns(targetThreadId),
        ]);
        if (attachmentThreadRef.current !== targetThreadId) return;
        setThreads((current) =>
          current.map((item) => (item.id === targetThreadId ? history.data : item)),
        );
        setRecentThreads((current) =>
          current.map((item) => (item.id === targetThreadId ? history.data : item)),
        );
        mergeEvents(
          [
            ...(history.conversationEvents ?? []),
            ...history.events,
            ...(history.pendingInteractionEvents ?? []),
          ],
          targetThreadId,
          'snapshot',
        );
        setPendingInteractionsTruncated(history.pendingInteractionsTruncated === true);
        setServerTurnNavigation(history.turnNavigation ?? null);
        setQueuedTurns(nextQueuedTurns);
      } catch {
        if (attachmentThreadRef.current === targetThreadId) {
          setActionNotice(
            'Запуск задачи найден в Codex. Повторной отправки не было; полная история обновится автоматически.',
          );
        }
      }
    } catch (cause) {
      if (attachmentThreadRef.current === targetThreadId) {
        setActionNotice(null);
        setError(queuedTurnReconcileErrorMessage(cause));
      }
    } finally {
      queuedTurnReconciliationsRef.current.delete(reconciliationKey);
      setReconcilingQueuedTurnKeys((current) => {
        const next = new Set(current);
        next.delete(reconciliationKey);
        return next;
      });
    }
  }

  async function dismissAmbiguousQueuedTurn(queuedTurn: QueuedTurn) {
    const targetThreadId = threadId;
    if (!targetThreadId || queuedTurn.status !== 'needsReview') return;
    const reconciliationKey = queuedTurnKey(targetThreadId, queuedTurn.id);
    if (
      !cancellableAmbiguousTurnKeys.has(reconciliationKey) ||
      queuedTurnReconciliationsRef.current.has(reconciliationKey)
    )
      return;
    queuedTurnReconciliationsRef.current.add(reconciliationKey);
    setReconcilingQueuedTurnKeys((current) => new Set(current).add(reconciliationKey));
    setError(null);
    setActionNotice(null);
    try {
      const result = await api.dismissAmbiguousQueuedTurn(
        session.csrfToken,
        targetThreadId,
        queuedTurn.id,
      );
      if (attachmentThreadRef.current !== targetThreadId) return;
      if (result.status === 'dismissed') {
        setQueuedTurns((current) => current.filter((item) => item.id !== queuedTurn.id));
        setCancellableAmbiguousTurnKeys((current) => {
          const next = new Set(current);
          next.delete(reconciliationKey);
          return next;
        });
        setActionNotice(
          'Запись скрыта локально. Чат можно архивировать, но возможная задача Codex не была остановлена.',
        );
        return;
      }
      if (result.status === 'resolved') {
        setQueuedTurns((current) => current.filter((item) => item.id !== queuedTurn.id));
        setActionNotice('Запуск задачи найден в Codex и сохранён в чате. Отмена не выполнялась.');
        return;
      }
      setCancellableAmbiguousTurnKeys((current) => {
        const next = new Set(current);
        if (result.canDismissLocal) next.add(reconciliationKey);
        else next.delete(reconciliationKey);
        return next;
      });
      setActionNotice(
        result.reason === 'readFailed'
          ? 'Не удалось повторно проверить Codex. Спорная задача сохранена.'
          : 'Отмена пока небезопасна: прежний runtime ещё может подтвердить запуск.',
      );
    } catch (cause) {
      if (attachmentThreadRef.current === targetThreadId) setError(errorMessage(cause));
    } finally {
      queuedTurnReconciliationsRef.current.delete(reconciliationKey);
      setReconcilingQueuedTurnKeys((current) => {
        const next = new Set(current);
        next.delete(reconciliationKey);
        return next;
      });
    }
  }

  function openFreshChatForAmbiguousTurn() {
    const targetProjectId = selectedThread?.projectId ?? projectId;
    if (!targetProjectId) return;
    void newThread(
      targetProjectId,
      'Открыт новый чат. Спорная задача осталась в предыдущем чате: она не отправлена повторно и не остановлена.',
    );
  }

  function openStatus() {
    setSettingsOpen(false);
    setShowDiagnostics(true);
    setError(null);
  }

  async function openSettings(tab: SettingsTab = 'account') {
    settingsReturnFocusRef.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : settingsButtonRef.current;
    setShowDiagnostics(false);
    setSettingsTab(tab);
    setSettingsOpen(true);
    setCodexUpdateDiscoveryBusy(true);
    setError(null);
    const settingsRequest = ++capabilityRequestRef.current;
    const [resourceResult, codexUpdateResult, discoveryResult, capabilityResult] =
      await Promise.allSettled([
        api.resourceLimits(),
        api.codexUpdate(),
        api.codexUpdateDiscovery(),
        api.capabilities(threadId),
      ]);
    if (resourceResult.status === 'fulfilled') {
      setResourceLimits(resourceResult.value);
      setResourceError(null);
    } else {
      setResourceError(errorMessage(resourceResult.reason));
    }
    if (codexUpdateResult.status === 'fulfilled') {
      setCodexUpdate(codexUpdateResult.value);
      setCodexUpdateError(null);
    } else {
      setCodexUpdateError(errorMessage(codexUpdateResult.reason));
    }
    if (discoveryResult.status === 'fulfilled') {
      setCodexUpdateDiscovery(discoveryResult.value);
      setCodexUpdateDiscoveryError(null);
    } else {
      setCodexUpdateDiscoveryError(errorMessage(discoveryResult.reason));
    }
    if (settingsRequest === capabilityRequestRef.current && capabilityResult.status === 'fulfilled')
      setCapability(capabilityResult.value);
    setCodexUpdateDiscoveryBusy(false);
  }

  async function applyCodexUpdate() {
    const canApply =
      codexUpdate?.state === 'ready' ||
      (codexUpdate?.state === 'unavailable' && codexUpdateDiscovery?.state === 'available');
    if (!canApply || codexUpdateBusy) return;
    setCodexUpdateBusy(true);
    setCodexUpdateError(null);
    try {
      const next = await api.applyCodexUpdate(session.csrfToken);
      setCodexUpdate(next);
      setActionNotice(
        next.state === 'applying'
          ? 'Обновление Codex началось. Оно завершится автоматически.'
          : 'Состояние обновления Codex изменилось.',
      );
    } catch (cause) {
      setCodexUpdateError(`Не удалось начать обновление: ${errorMessage(cause)}`);
    } finally {
      setCodexUpdateBusy(false);
    }
  }

  async function checkCodexUpdate() {
    if (codexUpdateDiscoveryBusy) return;
    setCodexUpdateDiscoveryBusy(true);
    setCodexUpdateDiscoveryError(null);
    try {
      setCodexUpdateDiscovery(await api.checkCodexUpdate(session.csrfToken));
    } catch (cause) {
      setCodexUpdateDiscoveryError(`Не удалось проверить обновления: ${errorMessage(cause)}`);
    } finally {
      setCodexUpdateDiscoveryBusy(false);
    }
  }

  async function refreshResourceLimits() {
    setResourceBusy(true);
    setResourceError(null);
    try {
      setResourceLimits(await api.resourceLimits());
    } catch (cause) {
      setResourceError(errorMessage(cause));
    } finally {
      setResourceBusy(false);
    }
  }

  async function saveResourceLimits(desired: ResourceLimitPolicy) {
    if (!resourceLimits) return;
    setResourceBusy(true);
    setResourceError(null);
    try {
      setResourceLimits(
        await api.updateResourceLimits(session.csrfToken, desired, resourceLimits.version),
      );
    } catch (cause) {
      setResourceError(`${errorMessage(cause)} Обновите данные и повторите попытку.`);
    } finally {
      setResourceBusy(false);
    }
  }

  async function applyResourceLimits() {
    if (!resourceLimits) return;
    setResourceBusy(true);
    setResourceError(null);
    try {
      setResourceLimits(
        await api.applyResourceLimits(
          session.csrfToken,
          resourceLimits.version,
          crypto.randomUUID(),
        ),
      );
    } catch (cause) {
      setResourceError(errorMessage(cause));
    } finally {
      setResourceBusy(false);
    }
  }

  async function saveAutoRateLimitReset(enabled: boolean) {
    const snapshot = capability?.rateLimitReset;
    if (!snapshot?.supported || !snapshot.accountBinding || autoRateLimitResetBusy) return;
    setAutoRateLimitResetBusy(true);
    setAutoRateLimitResetError(null);
    try {
      const next = await api.updateAutoRateLimitReset(session.csrfToken, {
        enabled,
        expectedVersion: snapshot.version,
        accountBinding: snapshot.accountBinding,
      });
      setCapability((current) => (current ? { ...current, rateLimitReset: next } : current));
    } catch (cause) {
      setAutoRateLimitResetError(
        `${errorMessage(cause)} Настройка не изменена — обновите статус и повторите попытку.`,
      );
    } finally {
      setAutoRateLimitResetBusy(false);
    }
  }

  async function resolveApproval(
    approvalId: string,
    decision: 'accept' | 'acceptForSession' | 'decline' | 'cancel',
  ) {
    try {
      await api.resolveApproval(session.csrfToken, approvalId, decision);
    } catch (cause) {
      setError(errorMessage(cause));
    }
  }

  async function resolveUserInput(requestId: string, answers: ResolveUserInputRequest['answers']) {
    try {
      await api.resolveUserInput(session.csrfToken, requestId, answers);
      setLocallyResolvedRequests((current) => new Set(current).add(requestId));
    } catch (cause) {
      setError(errorMessage(cause));
      throw cause;
    }
  }

  async function resolvePermission(requestId: string, decision: 'grant' | 'deny') {
    try {
      await api.resolvePermission(session.csrfToken, requestId, decision);
      setLocallyResolvedRequests((current) => new Set(current).add(requestId));
    } catch (cause) {
      setError(errorMessage(cause));
      throw cause;
    }
  }

  return (
    <main
      className={`workspace ${sideOpen ? 'with-side' : ''} ${showDiagnostics ? 'with-diagnostics' : ''}`}
    >
      <NavigationSidebar
        projects={projects}
        threads={threads}
        recentThreads={recentThreads}
        selectedProjectId={projectId}
        selectedThreadId={threadId}
        archived={archiveView}
        onSelectProject={(id) => {
          invalidateNavigationRequests();
          setProjectId(id);
          setArchiveView(false);
          setMobileNavigationOpen(false);
        }}
        onSelectThread={(nextProjectId, nextThreadId) => {
          invalidateNavigationRequests();
          setProjectId(nextProjectId);
          setArchiveView(false);
          setThreadId(nextThreadId);
          setMobileNavigationOpen(false);
        }}
        onNew={() => {
          setMobileNavigationOpen(false);
          void newThread(projectId ?? projects[0]?.id ?? null);
        }}
        onNewInProject={(id) => {
          setMobileNavigationOpen(false);
          void newThread(id);
        }}
        onShowArchived={(id) => {
          invalidateNavigationRequests();
          setProjectId(id);
          setArchiveView(true);
        }}
        onArchive={(id) => void archiveThread(id)}
        onRestore={(id) => void restoreThread(id)}
        onRename={renameThread}
        onBack={() => {
          invalidateNavigationRequests();
          setArchiveView(false);
        }}
        onCreate={createProject}
        archivedProjectsOpen={archivedProjectsOpen}
        archivedProjects={archivedProjects}
        archivedProjectsLoading={archivedProjectsLoading}
        archivedProjectsError={archivedProjectsError}
        restoringProjectIds={restoringProjectIds}
        onOpenArchivedProjects={() => void openArchivedProjects()}
        onCloseArchivedProjects={() => setArchivedProjectsOpen(false)}
        onArchiveProject={(id) => void archiveProject(id)}
        onRestoreProject={(id) => void restoreProject(id)}
        menu={{
          csrfToken: session.csrfToken,
          profileName: capability?.profileName,
          running: active || threads.some((t) => t.status === 'active'),
          refresh: refreshProfile,
          report: setError,
          onStatus: () => {
            setMobileNavigationOpen(false);
            openStatus();
          },
        }}
        username={session.username}
        disabled={busy}
        newChatDisabled={capability?.authenticated === false}
        mobileOpen={mobileNavigationOpen}
        onMobileClose={closeMobileNavigation}
        onLogout={() =>
          void api.logout(session.csrfToken).finally(() => {
            disableThreadHistoryCacheWrites();
            clearNavigationCache();
            onSignedOut();
            void clearThreadHistoryCache();
          })
        }
        settingsButtonRef={settingsButtonRef}
        onOpenSettings={() => void openSettings('account')}
      />
      {mobileNavigationOpen && (
        <button
          className="mobile-nav-backdrop"
          type="button"
          onClick={closeMobileNavigation}
          aria-label="Закрыть навигацию"
        />
      )}
      <section className="chat-panel">
        <header className="chat-toolbar">
          <button
            ref={mobileNavigationToggleRef}
            className="mobile-nav-toggle"
            type="button"
            onClick={() => setMobileNavigationOpen(true)}
            aria-controls="workspace-navigation"
            aria-expanded={mobileNavigationOpen}
            aria-label="Открыть навигацию"
          >
            ☰
          </button>
          <div className="chat-heading">
            <h1>{selectedThread?.name || selectedThread?.preview || 'Новый чат'}</h1>
            <span className={`live-status ${active && !statusUnverified ? 'running' : ''}`}>
              <i />
              {statusUnverified
                ? threadLoadState === 'error' ||
                  (threadHistoryWarningCode && threadHistoryWarningCode !== 'REFRESH_PENDING')
                  ? 'Состояние не подтверждено'
                  : 'Проверяем состояние…'
                : active
                  ? subagentsOnlyActive
                    ? `Основной ответ готов · продолжают работать субагенты: ${activeSubagentCount}`
                    : `Codex работает${activeTurnDuration ? ` уже ${activeTurnDuration}` : ''}`
                  : capability?.authenticated === false
                    ? 'Codex не подключён'
                    : streamState === 'offline'
                      ? 'Нет подключения'
                      : streamState === 'connecting'
                        ? 'Подключаемся…'
                        : 'Готов'}
            </span>
          </div>
          <div className="toolbar-actions">
            <button
              type="button"
              className="icon-button side-toggle"
              aria-label="Боковой чат"
              title="Боковой чат  /side"
              aria-expanded={sideOpen}
              disabled={!selectedThread || archiveView}
              onClick={() => (sideOpen ? setSideParent(null) : showSide())}
            >
              <svg
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.7"
              >
                <rect x="3" y="4" width="18" height="16" rx="3" />
                <path d="M14 4v16" />
              </svg>
            </button>
            <button
              ref={continuationButtonRef}
              className="ghost continue-thread-button"
              type="button"
              onClick={() => void openContinuationDialog()}
              disabled={!threadId || archiveView || continuationLoading || continuationCreating}
            >
              {continuationLoading ? 'Готовим перенос…' : 'Продолжить в новом чате'}
            </button>
            <SubagentMenu
              subagents={subagents}
              interruptingIds={interruptingSubagentIds}
              onInterrupt={(subagentId) => void interruptSubagent(subagentId)}
            />
            <button
              className={`icon-button push-notification-toggle ${pushNotificationState === 'subscribed' ? 'enabled' : ''}`}
              type="button"
              onClick={() => void togglePushNotifications()}
              disabled={
                !threadId ||
                pushNotificationBusy ||
                pushNotificationState === 'checking' ||
                pushNotificationState === 'unavailable' ||
                pushNotificationState === 'insecure' ||
                pushNotificationState === 'unsupported' ||
                pushNotificationState === 'denied'
              }
              aria-pressed={pushNotificationState === 'subscribed'}
              aria-label={pushNotificationLabel(pushNotificationState)}
              title={pushNotificationLabel(pushNotificationState)}
            >
              <span aria-hidden="true">
                {pushNotificationBusy || pushNotificationState === 'checking'
                  ? '…'
                  : pushNotificationState === 'subscribed'
                    ? '🔔'
                    : '🔕'}
              </span>
            </button>
            {activeRootTurn && threadId && (
              <button
                className="danger"
                disabled={interrupting || !activeTurnId}
                onClick={() => void interruptActiveTurn()}
              >
                {interrupting ? 'Останавливаем…' : 'Остановить'}
              </button>
            )}
            <button
              ref={statusToggleRef}
              className="ghost"
              onClick={() => (showDiagnostics ? closeDiagnostics() : void openStatus())}
              aria-expanded={showDiagnostics}
              title={capability?.profileName ? 'Статус · ' + capability.profileName : undefined}
              aria-controls="codex-diagnostics"
              disabled={statusRefreshing}
            >
              {statusRefreshing ? 'Обновление…' : 'Статус'}
            </button>
          </div>
        </header>
        <ChatSchedulePanel
          prepare={(value) =>
            setComposer((previous) => (previous ? previous + '\n\n' + value : value))
          }
          threadId={threadId}
          csrfToken={session.csrfToken}
          model={model}
          reasoningEffort={effort}
          permissionPreset={permission}
          approvalPolicy={approvalPolicy}
        />
        {error && (
          <div className="notice error global-error" role="alert">
            <span>{error}</span>
            <button onClick={() => setError(null)} aria-label="Закрыть ошибку">
              ×
            </button>
          </div>
        )}
        {!error && actionNotice && (
          <div className="notice success global-error" role="status">
            <span>{actionNotice}</span>
          </div>
        )}
        {!error && !actionNotice && capability?.authenticated === false && (
          <div className="notice warning global-error codex-connection-notice" role="status">
            <span>Codex не подключён. Войдите в аккаунт, чтобы запускать задачи.</span>
            <button
              type="button"
              className="secondary"
              onClick={() => void openSettings('account')}
            >
              Подключить Codex
            </button>
          </div>
        )}
        <div
          className="conversation-scroll"
          ref={conversationScrollRef}
          tabIndex={0}
          aria-label="История чата"
          onScroll={trackConversationScroll}
          onWheel={markConversationScrollIntent}
          onTouchMove={markConversationScrollIntent}
          onPointerDown={markConversationScrollIntent}
          onKeyDown={markConversationKeyboardScrollIntent}
        >
          <div className="conversation-content" ref={conversationContentRef}>
            {threadId && threadHistoryTruncated ? (
              <section className="thread-history-truncated notice info" role="status">
                <span>Показаны последние сообщения. Более ранняя история доступна по частям.</span>
                <button
                  type="button"
                  className="ghost"
                  onClick={() => void loadOlderHistory()}
                  disabled={loadingOlderHistory || !oldestEventId}
                >
                  {loadingOlderHistory ? 'Загружаем…' : 'Загрузить предыдущие сообщения'}
                </button>
              </section>
            ) : null}
            {threadId && olderHistoryError ? (
              <section className="thread-history-truncated notice warning" role="alert">
                <span>{olderHistoryError}</span>
                <button
                  type="button"
                  className="ghost"
                  onClick={() => void loadOlderHistory()}
                  disabled={loadingOlderHistory}
                >
                  Повторить
                </button>
              </section>
            ) : null}
            {threadId && pendingInteractionsTruncated ? (
              <section className="thread-history-truncated notice warning" role="status">
                Показана только часть ожидающих действий; список ограничен сервером
              </section>
            ) : null}
            {threadId && threadHistoryWarning ? (
              <section className="thread-history-warning notice warning" role="status">
                <span>{threadHistoryWarning}</span>
                <button
                  type="button"
                  className="ghost"
                  onClick={() => setThreadReloadToken((current) => current + 1)}
                >
                  Обновить
                </button>
              </section>
            ) : null}
            {threadId && threadLoadState === 'loading' && events.length === 0 ? (
              <section className="thread-load-state" aria-live="polite" aria-busy="true">
                <span className="spinner" aria-hidden="true" />
                <strong>Загружаем чат…</strong>
              </section>
            ) : null}
            {threadId && threadLoadState === 'error' ? (
              <section className="thread-load-state error" role="alert">
                <strong>Чат временно недоступен</strong>
                <p>{threadLoadError ?? 'Соединение с сервером прервано.'}</p>
                <button
                  type="button"
                  className="secondary"
                  onClick={() => setThreadReloadToken((current) => current + 1)}
                >
                  Повторить загрузку
                </button>
              </section>
            ) : null}
            {!threadId || threadLoadState === 'ready' || events.length > 0 ? (
              <Transcript
                events={events}
                serverTurnNavigation={serverTurnNavigation}
                onNavigateTurn={(target) => void navigateToTurn(target)}
                loadingTurnNavigationKey={loadingTurnNavigationKey}
                onPreviewImage={openImagePreview}
              />
            ) : null}
            {queuedTurns.length > 0 && (
              <section className="queued-turns" aria-label="Задачи в очереди" aria-live="polite">
                {queuedTurns.map((queuedTurn) => {
                  const cancelling =
                    threadId !== null &&
                    cancellingQueuedTurnKeys.has(queuedTurnKey(threadId, queuedTurn.id));
                  const reconciling =
                    threadId !== null &&
                    reconcilingQueuedTurnKeys.has(queuedTurnKey(threadId, queuedTurn.id));
                  const cancellableAmbiguous =
                    threadId !== null &&
                    cancellableAmbiguousTurnKeys.has(queuedTurnKey(threadId, queuedTurn.id));
                  return (
                    <article
                      className={`queued-turn-card ${queuedTurn.status === 'needsReview' ? 'needs-review' : ''}`}
                      key={queuedTurn.id}
                    >
                      <header>
                        <strong>
                          {queuedTurn.status === 'queued'
                            ? queuedTurns.length === 1
                              ? 'Ожидает завершения текущей работы'
                              : `В очереди · позиция ${queuedTurn.position}`
                            : 'Требует проверки'}
                        </strong>
                        <time dateTime={queuedTurn.createdAt}>
                          {EVENT_TIME_FORMATTER.format(new Date(queuedTurn.createdAt))}
                        </time>
                      </header>
                      {queuedTurn.textPreview && <p>{queuedTurn.textPreview}</p>}
                      {queuedTurn.attachmentCount > 0 && (
                        <small>
                          {queuedTurn.attachmentCount.toLocaleString('ru')}{' '}
                          {queuedTurn.attachmentCount === 1 ? 'вложение' : 'вложений'}
                        </small>
                      )}
                      {queuedTurn.status === 'needsReview' && (
                        <div className="queued-turn-review">
                          <small>
                            Сервер проверяет запуск в Codex и не отправит задачу повторно. Архив
                            сохранит запись. Если работа уже началась, она продолжится.
                          </small>
                          <div className="queued-turn-actions">
                            <button
                              type="button"
                              className="queued-turn-check"
                              disabled={reconciling || busy}
                              aria-busy={reconciling}
                              onClick={() => void reconcileQueuedTurn(queuedTurn)}
                            >
                              {reconciling ? 'Проверяем…' : 'Проверить сейчас'}
                            </button>
                            {threadId &&
                              !archiveView &&
                              queuedTurns.every(
                                (item) =>
                                  item.threadId === threadId && item.status === 'needsReview',
                              ) && (
                                <button
                                  type="button"
                                  className="queued-turn-new-chat"
                                  disabled={reconciling || busy || active}
                                  onClick={() => void archiveThread(threadId)}
                                >
                                  Архивировать чат
                                </button>
                              )}
                            {cancellableAmbiguous && (
                              <button
                                type="button"
                                className="queued-turn-cancel"
                                disabled={reconciling || busy}
                                onClick={() => void dismissAmbiguousQueuedTurn(queuedTurn)}
                              >
                                {reconciling ? 'Скрываем…' : 'Скрыть локальную запись'}
                              </button>
                            )}
                            <button
                              type="button"
                              className="queued-turn-new-chat"
                              disabled={reconciling || busy}
                              onClick={openFreshChatForAmbiguousTurn}
                            >
                              Новый чат
                            </button>
                          </div>
                        </div>
                      )}
                      {queuedTurn.status === 'queued' && (
                        <div className="queued-turn-actions">
                          <button
                            type="button"
                            className="queued-turn-cancel"
                            disabled={cancelling}
                            aria-busy={cancelling}
                            onClick={() => void cancelQueuedTurn(queuedTurn)}
                          >
                            {cancelling ? 'Отменяем…' : 'Отменить задачу'}
                          </button>
                        </div>
                      )}
                    </article>
                  );
                })}
              </section>
            )}
            {approvals.map((approval) => (
              <ApprovalCard
                key={approval.id}
                approval={approval}
                onResolve={(decision) => void resolveApproval(approval.id, decision)}
              />
            ))}
            {userInputRequests.map((request) => (
              <UserInputCard
                key={request.id}
                request={request}
                onResolve={(answers) => resolveUserInput(request.id, answers)}
              />
            ))}
            {permissionRequests.map((request) => (
              <PermissionCard
                key={request.id}
                request={request}
                onResolve={(decision) => resolvePermission(request.id, decision)}
              />
            ))}
          </div>
        </div>
        <div className="composer-wrap">
          {showScrollToLatest && (
            <button
              className="scroll-to-latest"
              type="button"
              onClick={scrollToLatest}
              aria-label="Перейти к новым сообщениям"
              title="Новые сообщения ниже"
            >
              ↓
            </button>
          )}
          {composer.startsWith('/') && !composer.includes(' ') && (
            <div className="slash-palette" role="listbox" aria-label="Команды Codex">
              {SLASH_COMMANDS.filter(({ command }) => command.startsWith(composer)).map(
                ({ command, label }) => (
                  <button
                    type="button"
                    role="option"
                    aria-selected={composer === command}
                    key={command}
                    onClick={() => {
                      if (command === '/side') {
                        showSide();
                        setComposer('');
                      } else setComposer(command);
                    }}
                  >
                    <strong>{command}</strong>
                    <span>{label}</span>
                  </button>
                ),
              )}
            </div>
          )}
          {/^[$][\w-]*$/.test(composer) && (
            <div className="slash-palette skill-palette" role="listbox" aria-label="Skills Codex">
              {(capability?.skills ?? [])
                .filter(
                  (skill) =>
                    skill.enabled &&
                    skill.name.toLowerCase().startsWith(composer.slice(1).toLowerCase()),
                )
                .map((skill) => (
                  <button
                    type="button"
                    role="option"
                    aria-selected={composer === `$${skill.name}`}
                    key={skill.name}
                    onClick={() => {
                      setComposer(`$${skill.name} `);
                      window.requestAnimationFrame(() => composerInputRef.current?.focus());
                    }}
                  >
                    <strong>${skill.name}</strong>
                    <span>Вставить skill в сообщение</span>
                  </button>
                ))}
            </div>
          )}
          {activeRootTurn && (
            <p className="runtime-application-note">
              Активная задача продолжает работать на модели, с которой была запущена. Выбор
              применится к следующей новой задаче и её новым субагентам по умолчанию.
            </p>
          )}
          <div
            className={`composer ${dragActive ? 'drag-active' : ''}`}
            onDragEnter={(event: DragEvent<HTMLDivElement>) => {
              if (!archiveView && threadId && event.dataTransfer.types.includes('Files')) {
                event.preventDefault();
                setDragActive(true);
              }
            }}
            onDragOver={(event: DragEvent<HTMLDivElement>) => {
              if (!archiveView && threadId && event.dataTransfer.types.includes('Files')) {
                event.preventDefault();
                event.dataTransfer.dropEffect = 'copy';
              }
            }}
            onDragLeave={(event: DragEvent<HTMLDivElement>) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null))
                setDragActive(false);
            }}
            onDrop={(event: DragEvent<HTMLDivElement>) => {
              event.preventDefault();
              setDragActive(false);
              queueFiles(Array.from(event.dataTransfer.files));
            }}
          >
            <input
              ref={fileInputRef}
              className="visually-hidden"
              type="file"
              multiple
              aria-label="Выбрать вложения"
              onChange={(event) => {
                queueFiles(Array.from(event.target.files ?? []));
                event.target.value = '';
              }}
              disabled={!threadId || archiveView || busy}
            />
            {queuedAttachments.length > 0 && (
              <ul className="attachment-queue" aria-label="Вложения к отправке">
                {queuedAttachments.map((item) => (
                  <li className={item.status === 'error' ? 'failed' : ''} key={item.localId}>
                    {item.previewUrl ? (
                      <button
                        type="button"
                        className="queued-image-preview"
                        aria-label={`Предпросмотреть ${item.file.name}`}
                        onClick={() =>
                          openImagePreview({ name: item.file.name, src: item.previewUrl! })
                        }
                      >
                        <img src={item.previewUrl} alt="" />
                      </button>
                    ) : (
                      <span className="attachment-file-icon" aria-hidden="true">
                        ＋
                      </span>
                    )}
                    <span className="queued-file-copy">
                      <strong>{item.file.name}</strong>
                      <small>
                        {item.status === 'uploading'
                          ? `Загрузка ${item.progress}%`
                          : item.status === 'error'
                            ? item.error
                            : `${formatBytes(item.file.size)}${item.status === 'uploaded' ? ' · загружено' : ''}`}
                      </small>
                      {item.status === 'uploading' && (
                        <progress
                          value={item.progress}
                          max="100"
                          aria-label={`Загрузка ${item.file.name}`}
                        />
                      )}
                    </span>
                    <button
                      type="button"
                      className="remove-attachment"
                      aria-label={`Удалить ${item.file.name}`}
                      disabled={item.status === 'uploading' || busy}
                      onClick={() => void removeQueuedAttachment(item.localId)}
                    >
                      ×
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <textarea
              ref={composerInputRef}
              aria-label={activeRootTurn ? 'Уточнение для активной задачи' : 'Сообщение Codex'}
              placeholder={
                threadId
                  ? archiveView
                    ? 'Восстановите чат, чтобы продолжить'
                    : activeRootTurn
                      ? 'Направить активную задачу…'
                      : subagentsOnlyActive
                        ? 'Поставить новую задачу, пока субагенты завершают работу…'
                        : 'Опишите задачу…'
                  : 'Создайте чат, чтобы начать'
              }
              value={composer}
              onChange={(event) => {
                setComposer(event.target.value);
                fitComposerInput(event.currentTarget);
              }}
              onPaste={(event: ClipboardEvent<HTMLTextAreaElement>) => {
                const files = Array.from(event.clipboardData.files);
                if (files.length) {
                  event.preventDefault();
                  queueFiles(files);
                }
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault();
                  void send();
                }
              }}
              disabled={!threadId || archiveView || capability?.authenticated === false}
              rows={1}
            />
            <div className="composer-controls">
              <button
                type="button"
                className="attach-button"
                onClick={() => fileInputRef.current?.click()}
                disabled={!threadId || archiveView || busy || capability?.authenticated === false}
                aria-label="Прикрепить файлы"
                title="Прикрепить файлы"
              >
                ＋
              </button>
              <button
                className="mobile-runtime-toggle"
                type="button"
                aria-expanded={mobileRuntimeOpen}
                aria-controls="runtime-selectors"
                onClick={() => setMobileRuntimeOpen((current) => !current)}
              >
                <span>Параметры</span>
                <small>
                  {modelOption?.displayName || model || 'Модель'} ·{' '}
                  {permission === 'full-access'
                    ? 'Полный доступ'
                    : permission === 'read-only'
                      ? 'Чтение'
                      : 'Рабочая папка'}
                </small>
                <i aria-hidden="true">{mobileRuntimeOpen ? '⌃' : '⌄'}</i>
              </button>
              <div
                id="runtime-selectors"
                className={`runtime-selectors ${mobileRuntimeOpen ? 'mobile-expanded' : ''}`}
              >
                <label title="Модель">
                  <span>Модель</span>
                  <select
                    aria-label="Модель"
                    value={model}
                    onChange={(event) => {
                      const next = models.find((item) => item.id === event.target.value);
                      rememberRuntimePreferences({
                        model: event.target.value,
                        reasoningEffort: next?.defaultReasoningEffort ?? null,
                      });
                    }}
                  >
                    {model && !models.some((item) => item.id === model) ? (
                      <option value={model}>{model}</option>
                    ) : null}
                    {models.map((item) => (
                      <option value={item.id} key={item.id}>
                        {item.displayName}
                      </option>
                    ))}
                  </select>
                </label>
                <label title="Глубина рассуждения">
                  <span>Рассуждение</span>
                  <select
                    aria-label="Уровень reasoning"
                    value={effort}
                    onChange={(event) =>
                      rememberRuntimePreferences({ reasoningEffort: event.target.value || null })
                    }
                  >
                    <option value="">По умолчанию</option>
                    {effort &&
                    !modelOption?.supportedReasoningEfforts.some(
                      (item) => item.reasoningEffort === effort,
                    ) ? (
                      <option value={effort}>{effort}</option>
                    ) : null}
                    {modelOption?.supportedReasoningEfforts.map((item) => (
                      <option value={item.reasoningEffort} key={item.reasoningEffort}>
                        {item.reasoningEffort}
                      </option>
                    ))}
                  </select>
                </label>
                <label title="Доступ">
                  <span>Доступ</span>
                  <select
                    aria-label="Уровень доступа"
                    value={permission}
                    onChange={(event) =>
                      rememberRuntimePreferences({
                        permissionPreset: event.target.value as PermissionPreset,
                      })
                    }
                  >
                    <option value="read-only">Только чтение</option>
                    <option value="workspace-write">Рабочая папка</option>
                    <option value="full-access">Полный доступ</option>
                  </select>
                </label>
                <label title="Подтверждения">
                  <span>Подтверждения</span>
                  <select
                    aria-label="Политика подтверждений"
                    value={approvalPolicy}
                    onChange={(event) =>
                      rememberRuntimePreferences({
                        approvalPolicy: event.target.value as ApprovalPolicy,
                      })
                    }
                  >
                    <option value="untrusted">Для недоверенных</option>
                    <option value="on-request">По запросу</option>
                    <option value="never">Никогда</option>
                  </select>
                </label>
              </div>
              <VoiceInputButton
                available={capability?.transcription?.available ?? false}
                csrfToken={session.csrfToken}
                disabled={!threadId || archiveView || busy || capability?.authenticated === false}
                maxBytes={capability?.transcription?.maxBytes ?? 10 * 1024 * 1024}
                maxDurationSeconds={capability?.transcription?.maxDurationSeconds ?? 120}
                onError={setError}
                onTranscript={(text) => {
                  setComposer((current) => `${current}${current.trim() ? '\n' : ''}${text}`);
                  window.requestAnimationFrame(() => composerInputRef.current?.focus());
                }}
              />
              <button
                className="send-button"
                onClick={() => void send()}
                disabled={
                  !threadId ||
                  archiveView ||
                  capability?.authenticated === false ||
                  (!composer.trim() && !queuedAttachments.length) ||
                  busy
                }
                aria-label={activeRootTurn ? 'Направить задачу' : 'Отправить сообщение'}
              >
                {activeRootTurn ? '↗' : '↑'}
              </button>
            </div>
          </div>
          {attachmentNotice && (
            <p className="attachment-notice" role="status">
              {attachmentNotice}
            </p>
          )}
          <p className="composer-hint">
            Enter — отправить · Shift+Enter — новая строка · / — команды
          </p>
        </div>
      </section>
      {sideOpen && selectedThread && (
        <SideChat
          key={selectedThread.id}
          parent={selectedThread}
          csrf={session.csrfToken}
          close={() => {
            setSideParent(null);
            document.querySelector<HTMLButtonElement>('.side-toggle')?.focus();
          }}
          created={(t) => {
            invalidateNavigationRequests();
            setThreads((old) => [t, ...old.filter((x) => x.id !== t.id)]);
            setRecentThreads((old) => [t, ...old.filter((x) => x.id !== t.id)]);
          }}
          open={(t) => {
            invalidateNavigationRequests();
            setSideParent(null);
            setThreads((old) => [t, ...old.filter((x) => x.id !== t.id)]);
            setThreadId(t.id);
          }}
        />
      )}
      {showDiagnostics && (
        <Diagnostics
          capability={capability}
          thread={selectedThread}
          refreshing={statusRefreshing}
          refreshError={statusRefreshError}
          onClose={closeDiagnostics}
        />
      )}
      {settingsOpen && !accountLoginOpen && (
        <SettingsDialog
          activeTab={settingsTab}
          csrfToken={session.csrfToken}
          capability={capability}
          codexUpdate={codexUpdate}
          codexUpdateBusy={codexUpdateBusy}
          codexUpdateError={codexUpdateError}
          codexUpdateDiscovery={codexUpdateDiscovery}
          codexUpdateDiscoveryBusy={codexUpdateDiscoveryBusy}
          codexUpdateDiscoveryError={codexUpdateDiscoveryError}
          resourceLimits={resourceLimits}
          resourceBusy={resourceBusy}
          resourceError={resourceError}
          autoRateLimitResetBusy={autoRateLimitResetBusy}
          autoRateLimitResetError={autoRateLimitResetError}
          thread={selectedThread}
          accountSwitchButtonRef={accountSwitchButtonRef}
          onTabChange={setSettingsTab}
          onClose={closeSettings}
          onStartAccountLogin={() => void startAccountLogin()}
          refreshProfiles={async () => {
            await refreshCapabilityForThread(threadId);
          }}
          onSaveApiKey={async (apiKey) => {
            await api.connectCodexApiKey(session.csrfToken, apiKey);
            await refreshCapabilityForThread(threadId);
          }}
          onApplyCodexUpdate={() => void applyCodexUpdate()}
          onCheckCodexUpdate={() => void checkCodexUpdate()}
          onRefreshResources={() => void refreshResourceLimits()}
          onSaveResources={saveResourceLimits}
          onApplyResources={applyResourceLimits}
          onSaveAutoRateLimitReset={saveAutoRateLimitReset}
          onUseSkill={(name) => {
            setComposer(`$${name} `);
            closeSettings();
            window.setTimeout(() => composerInputRef.current?.focus());
          }}
        />
      )}
      {accountLoginOpen && (
        <AccountLoginDialog
          login={accountLogin}
          busy={accountLoginBusy}
          error={accountLoginError}
          copyNotice={accountLoginCopyNotice}
          wasConnected={capability?.authenticated === true}
          onCopy={() => void copyAccountLoginCode()}
          onCancel={() => void cancelAccountLogin()}
          onClose={closeAccountLoginDialog}
        />
      )}
      {continuationOpen && (
        <ContinueThreadDialog
          draft={continuationDraft}
          loading={continuationLoading}
          creating={continuationCreating}
          error={continuationError}
          onConfirm={() => void confirmContinuation()}
          onClose={closeContinuationDialog}
        />
      )}
      {previewImage && (
        <ImagePreviewDialog
          name={previewImage.name}
          src={previewImage.src}
          {...(previewImage.originalUrl ? { originalUrl: previewImage.originalUrl } : {})}
          onClose={closeImagePreview}
        />
      )}
    </main>
  );
}

export function App() {
  const [state, setState] = useState<LoadState>('loading');
  const [session, setSession] = useState<Session | null>(null);
  const handleSignedOut = useCallback(() => {
    setSession(null);
    setState('signed-out');
  }, []);

  useEffect(() => {
    void api
      .session()
      .then((value) => {
        enableThreadHistoryCacheWrites();
        setSession(value);
        setState('ready');
      })
      .catch(() => {
        clearNavigationCache();
        void clearThreadHistoryCache().finally(() => setState('signed-out'));
      });
  }, []);

  if (state === 'loading')
    return (
      <main className="loading-screen">
        <div className="spinner" />
        <span>Подключаемся к серверу…</span>
      </main>
    );
  if (!session || state === 'signed-out')
    return (
      <Login
        onLogin={(value) => {
          enableThreadHistoryCacheWrites();
          setSession(value);
          setState('ready');
        }}
      />
    );
  if (new URLSearchParams(window.location.search).get('ui') === 'next')
    return (
      <Suspense fallback={<main className="loading-screen">Открываем новый интерфейс…</main>}>
        <NextWorkspace session={session} onSignedOut={handleSignedOut} />
      </Suspense>
    );
  return (
    <Workspace session={session} onSessionRefresh={setSession} onSignedOut={handleSignedOut} />
  );
}
