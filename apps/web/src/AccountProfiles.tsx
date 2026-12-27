import { useState, useEffect } from 'react';
import type { ProfileCommand, ProfileSnapshot } from '@codex-web/contracts';
import { api } from './api.js';

export function AccountProfiles({
  csrfToken,
  refresh,
}: {
  csrfToken: string;
  refresh: () => Promise<void>;
}) {
  const [snapshot, setSnapshot] = useState<ProfileSnapshot>();
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [threshold, setThreshold] = useState('10');
  const [enabled, setEnabled] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    void api
      .profiles()
      .then((s) => {
        if (live && s && !s.supported) setSnapshot(s);
        if (live && s?.supported) {
          setSnapshot(s);
          setEnabled(s.enabled);
          setThreshold(String(s.threshold));
        }
      })
      .catch(() => {
        if (live) setError('Не удалось загрузить профили.');
      });
    return () => {
      live = false;
    };
  }, []);
  useEffect(() => {
    if (!snapshot?.supported || busy) return;
    let live = true;
    const timer = setInterval(() => {
      void api
        .profiles()
        .then((next) => {
          if (!live) return;
          setSnapshot(next);
          if (next.active !== snapshot.active) void refresh().catch(() => undefined);
        })
        .catch(() => undefined);
    }, 15000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [busy, snapshot?.supported, snapshot?.active, refresh]);
  const submit = async (command: ProfileCommand) => {
    setBusy(true);
    setError('');
    try {
      const next = await api.updateProfiles(csrfToken, command);
      setSnapshot(next);
      setName('');
      if (command.action === 'select' || command.action === 'save') await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Не удалось применить изменения.');
      await api
        .profiles()
        .then(setSnapshot)
        .catch(() => undefined);
    } finally {
      setBusy(false);
    }
  };
  if (!snapshot?.supported)
    return error ? (
      <p role="alert">{error}</p>
    ) : (
      <p>{snapshot ? 'Переключение профилей недоступно на этом сервере.' : 'Загрузка профилей…'}</p>
    );
  const source = snapshot.active;
  const saved = snapshot.profiles.some((p) => p.id === source);
  return (
    <fieldset className="profile-panel" disabled={busy}>
      <legend>Профили ChatGPT</legend>
      <p>
        Все сохранённые профили получат доступ к общим чатам и памяти проектов. Добавляйте только
        свои аккаунты.
      </p>
      <p>
        {saved
          ? 'Для добавления профиля нажмите «Сменить аккаунт» и сохраните новый вход.'
          : 'Чтобы вернуться к текущему аккаунту, сохраните его перед сменой. Вход по подписке сам по себе не сохраняет предыдущий профиль.'}
      </p>
      {snapshot.profiles.map((p) => (
        <div className="profile-row" key={p.id}>
          <strong>{p.name}</strong>
          {source === p.id ? (
            <span>
              Активен {snapshot.remaining !== null ? '· осталось ' + snapshot.remaining + '%' : ''}
            </span>
          ) : (
            source && (
              <>
                <button
                  type="button"
                  className="secondary"
                  disabled={!saved}
                  onClick={() => void submit({ action: 'select', source, target: p.id })}
                >
                  Выбрать {p.name}
                </button>
                <button
                  className="secondary"
                  type="button"
                  aria-label={'Удалить ' + p.name}
                  onClick={() => {
                    if (window.confirm('Удалить сохранённый профиль «' + p.name + '»?'))
                      void submit({ action: 'remove', source, target: p.id });
                  }}
                >
                  Удалить
                </button>
              </>
            )
          )}
        </div>
      ))}
      {source ? (
        <form
          className="profile-row"
          onSubmit={(e) => {
            e.preventDefault();
            void submit({ action: 'save', source, name: name.trim() });
          }}
        >
          <input
            maxLength={48}
            placeholder="Название профиля"
            aria-label="Название профиля"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <button type="submit" className="secondary" disabled={!name.trim()}>
            {saved ? 'Обновить профиль' : 'Сохранить профиль'}
          </button>
        </form>
      ) : (
        <p>Подключите подписку ChatGPT для сохранения профиля.</p>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit({ action: 'configure', enabled, threshold: Number(threshold) });
        }}
      >
        <label>
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />{' '}
          Автопереключение профилей
        </label>
        <p>
          При достижении порога по любому из двух лимитов Web UI остановит текущий шаг и продолжит
          задачу в том же чате. При нескольких задачах или запросе подтверждения переключение
          откладывается. API-ключи исключены.
        </p>
        <div className="profile-row">
          <label>
            Остаток лимита, %{' '}
            <input
              type="number"
              min="1"
              max="99"
              step="1"
              required
              value={threshold}
              onChange={(e) => setThreshold(e.target.value)}
            />
          </label>
          <button type="submit" className="secondary">
            Сохранить настройки профилей
          </button>
        </div>
      </form>
      <p role="status">{busy ? 'Проверяем профиль…' : snapshot.status}</p>
      {error && <p role="alert">{error}</p>}
    </fieldset>
  );
}
