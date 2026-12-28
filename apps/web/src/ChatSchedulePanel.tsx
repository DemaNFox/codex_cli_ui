import { TaskDialog } from './TaskDialog.js';
import { useEffect, useState } from 'react';
import { TaskPanel } from './TaskPanel.js';
import { api, type ChatScheduleSnapshot } from './api.js';
import type { ApprovalPolicy, PermissionPreset } from '@codex-web/contracts';

function time(value: string | null): string {
  return value ? new Date(value).toLocaleString('ru-RU') : '—';
}

export function ChatSchedulePanel(props: {
  prepare: (text: string) => void;
  threadId: string | null;
  csrfToken: string;
  model: string;
  reasoningEffort: string;
  permissionPreset: PermissionPreset;
  approvalPolicy: ApprovalPolicy;
}) {
  const [open, setOpen] = useState(false);
  const [snapshot, setSnapshot] = useState<ChatScheduleSnapshot | null>(null);
  const [instruction, setInstruction] = useState('');
  const [minutes, setMinutes] = useState(5);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadedScheduleId, setLoadedScheduleId] = useState<string | null>(null);

  useEffect(() => {
    setSnapshot(null);
    setLoadedScheduleId(null);
    setOpen(false);
    setError(null);
    if (!props.threadId) return;
    let cancelled = false;
    const refresh = async () => {
      try {
        const next = await api.chatSchedule(props.threadId!);
        if (!cancelled) setSnapshot(next);
      } catch (reason) {
        if (!cancelled)
          setError(reason instanceof Error ? reason.message : 'Не удалось загрузить расписание');
      }
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 5_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [props.threadId]);

  useEffect(() => {
    const schedule = snapshot?.schedule;
    if (!schedule || loadedScheduleId === schedule.id) return;
    setInstruction(schedule.instruction);
    setMinutes(schedule.intervalSeconds / 60);
    setLoadedScheduleId(schedule.id);
  }, [snapshot, loadedScheduleId]);

  const save = async () => {
    if (!props.threadId || !instruction.trim()) return;
    setBusy(true);
    setError(null);
    try {
      if (snapshot?.schedule && snapshot.schedule.state !== 'stopped') {
        await api.updateChatSchedule(props.csrfToken, props.threadId, {
          instruction: instruction.trim(),
          intervalSeconds: Math.round(minutes * 60),
        });
      } else {
        await api.createChatSchedule(props.csrfToken, props.threadId, {
          instruction: instruction.trim(),
          intervalSeconds: Math.round(minutes * 60),
          ...(props.model ? { model: props.model } : {}),
          ...(props.reasoningEffort ? { reasoningEffort: props.reasoningEffort } : {}),
          permissionPreset: props.permissionPreset,
          approvalPolicy: props.approvalPolicy,
        });
      }
      setSnapshot(await api.chatSchedule(props.threadId));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Не удалось сохранить расписание');
    } finally {
      setBusy(false);
    }
  };

  const act = async (action: 'pause' | 'resume' | 'stop') => {
    if (!props.threadId) return;
    setBusy(true);
    setError(null);
    try {
      await api.updateChatSchedule(props.csrfToken, props.threadId, { action });
      setSnapshot(await api.chatSchedule(props.threadId));
      if (action === 'stop') {
        setLoadedScheduleId(null);
        setInstruction('');
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Не удалось изменить расписание');
    } finally {
      setBusy(false);
    }
  };

  if (!props.threadId) return null;
  const schedule = snapshot?.schedule;
  return (
    <section className="chat-schedule" aria-label="Периодическая задача">
      <TaskPanel
        key={props.threadId}
        id={props.threadId}
        csrf={props.csrfToken}
        prepare={props.prepare}
      />
      <button
        type="button"
        className="ghost"
        onClick={() => setOpen(!open)}
        aria-haspopup="dialog"
        aria-expanded={open}
      >
        <svg
          aria-hidden="true"
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
        >
          <circle cx="12" cy="12" r="9" />
          <path d="M12 6v6l4 2" />
        </svg>
        {schedule
          ? `Проверка каждые ${schedule.intervalSeconds / 60} мин · ${schedule.state === 'active' ? 'активна' : schedule.state === 'paused' ? 'пауза' : 'остановлена'}`
          : 'Периодическая задача'}
      </button>
      {schedule && !open && (
        <small>
          Последняя: {time(schedule.lastRunAt)} · Следующая: {time(schedule.nextRunAt)} ·{' '}
          {schedule.lastResult ?? 'Ещё не запускалась'}
        </small>
      )}
      {open && (
        <TaskDialog title="Периодическая задача" close={() => setOpen(false)}>
          <label>
            Инструкция для каждого нового хода
            <textarea
              value={instruction}
              onChange={(event) => setInstruction(event.target.value)}
              maxLength={20_000}
              rows={3}
              placeholder="Что проверять при каждом запуске"
            />
          </label>
          <label>
            Интервал, минут
            <input
              type="number"
              min={1}
              max={1440}
              value={minutes}
              onChange={(event) => setMinutes(Number(event.target.value))}
            />
          </label>
          <div className="chat-schedule-actions">
            <button
              type="button"
              disabled={busy || !instruction.trim() || minutes < 1 || minutes > 1440}
              onClick={() => void save()}
            >
              {schedule && schedule.state !== 'stopped' ? 'Сохранить' : 'Создать расписание'}
            </button>
            {schedule?.state === 'active' && (
              <button
                type="button"
                className="secondary"
                disabled={busy}
                onClick={() => void act('pause')}
              >
                Приостановить
              </button>
            )}
            {schedule?.state === 'paused' && (
              <button
                type="button"
                className="secondary"
                disabled={busy}
                onClick={() => void act('resume')}
              >
                Возобновить
              </button>
            )}
            {schedule && schedule.state !== 'stopped' && (
              <button
                type="button"
                className="danger"
                disabled={busy}
                onClick={() => void act('stop')}
              >
                Остановить расписание
              </button>
            )}
          </div>
          {schedule && (
            <p>
              Последняя проверка: {time(schedule.lastRunAt)} · Следующая: {time(schedule.nextRunAt)}{' '}
              · Результат: {schedule.lastResult ?? 'Пока нет'}
            </p>
          )}
          {!snapshot?.runtimeAvailable && (
            <p role="status">
              Codex не подключён. Расписание сохранено; запуск возобновится после подключения.
            </p>
          )}
          {snapshot?.runtimeError && <p role="alert">{snapshot.runtimeError}</p>}
          {snapshot?.runs?.length ? (
            <details>
              <summary>История запусков ({snapshot.runs.length})</summary>
              <ol>
                {snapshot.runs.map((run) => (
                  <li key={run.id}>
                    {time(run.dueAt)} · {run.state} · {run.result ?? 'В работе'}
                  </li>
                ))}
              </ol>
            </details>
          ) : null}
          {error && (
            <p className="chat-schedule-error" role="alert">
              {error}
            </p>
          )}
        </TaskDialog>
      )}
    </section>
  );
}
