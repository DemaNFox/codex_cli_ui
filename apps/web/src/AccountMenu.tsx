import { useEffect, useState, useRef, type RefObject } from 'react';
import type { ProfileSnapshot } from '@codex-web/contracts';
import { api, ApiError } from './api.js';

export interface MenuProps {
  csrfToken: string;
  profileName?: string | null | undefined;
  running: boolean;
  refresh: () => Promise<void>;
  report: (message: string) => void;
  onStatus: () => void;
}

export function AccountMenu({
  username,
  trigger,
  onSettings,
  onLogout,
  csrfToken,
  profileName,
  running,
  refresh,
  report,
  onStatus,
}: MenuProps & {
  username: string;
  trigger: RefObject<HTMLButtonElement | null>;
  onSettings: () => void;
  onLogout: () => void;
}) {
  const lastId = useRef<string | null>(null);
  const row = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [snapshot, setSnapshot] = useState<ProfileSnapshot>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const active = snapshot?.profiles.find((p) => p.id === snapshot.active);
  const label = (open && snapshot ? active?.name : profileName) || username;
  function close() {
    setOpen(false);
    trigger.current?.focus();
  }
  useEffect(() => {
    if (!open) return;
    const dismiss = (e: Event) => {
      if (e.target instanceof Node && !row.current?.contains(e.target)) setOpen(false);
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('focusin', dismiss);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('focusin', dismiss);
    };
  }, [open]);

  useEffect(() => {
    if (busy || (!open && !profileName)) return;
    let live = true;
    const load = async () => {
      try {
        const data = await api.profiles();
        if (!live || !data) return;
        setSnapshot(data);
        const next = data.profiles.find((p) => p.id === data.active);
        if (
          data.supported &&
          (next?.name !== (profileName ?? undefined) ||
            (lastId.current && lastId.current !== data.active))
        ) {
          void refresh().catch(() => undefined);
        }
        lastId.current = data.active;
      } catch {
        if (live && open) {
          setSnapshot(undefined);
          setError('Не удалось загрузить профили. Откройте меню ещё раз.');
        }
      }
    };
    if (open || running) void load();
    const check = () => {
      if (!document.hidden) void load();
    };
    const timer = setInterval(check, open || running ? 15000 : 60000);
    window.addEventListener('focus', check);
    return () => {
      live = false;
      clearInterval(timer);
      window.removeEventListener('focus', check);
    };
  }, [open, busy, profileName, running, refresh]);

  async function select(target: string) {
    if (!active || busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await api.updateProfiles(csrfToken, {
        action: 'select',
        source: active.id,
        target,
      });
      setSnapshot(result);
      lastId.current = result.active;
      await refresh();
      if (result.active !== target) {
        const reason = result.status || 'Выбранный профиль недоступен. Проверьте активный аккаунт.';
        setError(reason);
        report(reason);
        return;
      }
      if (row.current?.contains(document.activeElement) || document.activeElement === document.body)
        close();
      else setOpen(false);
    } catch (e) {
      const message =
        e instanceof ApiError && e.code === 'PROFILE_BUSY'
          ? 'Дождитесь завершения параллельных задач или ответьте на запрос подтверждения.'
          : e instanceof Error
            ? e.message
            : 'Не удалось переключить профиль.';
      setError(message);
      report(message);
      await refresh().catch(() => undefined);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      ref={row}
      className="account-row"
      onKeyDown={(e) => {
        if (open && e.key === 'Escape') {
          e.stopPropagation();
          e.preventDefault();
          close();
        }
      }}
    >
      <button
        ref={trigger}
        className="profile-button"
        type="button"
        onClick={() => {
          if (!open && !busy) {
            setSnapshot(undefined);
            setError('');
          }
          setOpen(!open);
        }}
        aria-expanded={open}
        aria-controls={open ? 'profile-choices' : undefined}
        aria-label={'Меню профиля ' + label}
      >
        <span className="avatar" aria-hidden="true">
          {label.slice(0, 1).toUpperCase()}
        </span>
        <span>{busy ? 'Переключаем…' : label}</span>
      </button>
      {open && (
        <section className="account-popover" id="profile-choices" aria-label="Меню аккаунта">
          <small>Профили ChatGPT</small>
          {!snapshot && !error && <p>Загрузка профилей…</p>}
          {snapshot?.supported && (
            <>
              <div className="account-choices">
                {snapshot.profiles.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    aria-pressed={p.id === active?.id}
                    disabled={busy || !active || p.id === active.id}
                    onClick={() => void select(p.id)}
                  >
                    <span>{p.name}</span>
                    {p.id === active?.id && (
                      <small>
                        ✓ Активен
                        {snapshot.remaining != null ? ' · ' + snapshot.remaining + '%' : ''}
                      </small>
                    )}
                  </button>
                ))}
              </div>
              {!active && <p>Сохраните текущий профиль в настройках аккаунта.</p>}
              {running && active && snapshot.profiles.length > 1 && (
                <p>Смена профиля остановит текущий шаг и продолжит задачу в том же чате.</p>
              )}
            </>
          )}
          {snapshot && !snapshot.supported && <p>Переключение профилей недоступно.</p>}
          {busy && <p role="status">Проверяем профиль…</p>}
          {error && <p role="alert">{error}</p>}
          <hr />
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              close();
              onStatus();
            }}
          >
            Статус и лимиты
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              close();
              onSettings();
            }}
          >
            Настройки
          </button>
          <hr />
          <button type="button" disabled={busy} onClick={onLogout}>
            Выйти
          </button>
        </section>
      )}
    </div>
  );
}
