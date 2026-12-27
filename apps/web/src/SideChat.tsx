import { useEffect, useRef, useState } from 'react';
import type { Thread } from '@codex-web/contracts';
import { api } from './api.js';
import { useThreadEvents } from './useThreadEvents.js';

export function SideChat({
  parent,
  csrf,
  close,
  open,
  created,
}: {
  parent: Thread;
  csrf: string;
  close: () => void;
  open: (t: Thread) => void;
  created: (t: Thread) => void;
}) {
  const [sides, setSides] = useState<Thread[]>([]);
  const [selected, select] = useState<Thread | null>(null);
  const [pending, setPending] = useState(true);
  const [error, fail] = useState('');
  const [draft, setDraft] = useState('');
  const [cursor, setCursor] = useState<number | null>(null);
  const [waiting, wait] = useState(false);
  const feed = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const sending = useRef(false);
  const id = selected?.id ?? null;
  const { events, mergeEvents, streamState } = useThreadEvents(id, cursor);
  const last = events.at(-1);
  const lastTurn = [...events].reverse().find((e) => e.threadId === id && e.kind === 'turn');
  const key = useRef('');
  const retry = useRef<{ text: string; key: string; id: string } | null>(null);
  useEffect(() => {
    let live = true;
    void api
      .sides(parent.id)
      .then((list) => {
        if (live) {
          setSides(list);
          select(list[0] ?? null);
        }
      })
      .catch(() => {
        if (live) fail('Не удалось получить список обсуждений.');
      })
      .finally(() => {
        if (live) setPending(false);
      });
    return () => {
      live = false;
    };
  }, [parent.id]);
  useEffect(() => {
    if (!id) return;
    let live = true;
    void api
      .thread(id)
      .then((h) => {
        if (!live) return;
        mergeEvents(
          [...(h.conversationEvents ?? []), ...h.events, ...(h.pendingInteractionEvents ?? [])],
          id,
          'snapshot',
        );
        setCursor(h.eventCursor ?? 0);
        if (!sending.current) wait(h.data.status === 'active' || !!h.queuedTurns?.length);
      })
      .catch(() => {
        if (live) fail('Не удалось загрузить обсуждение. Откройте его отдельно.');
      });
    return () => {
      live = false;
    };
  }, [id, mergeEvents]);
  useEffect(() => {
    if (lastTurn && ['completed', 'failed'].includes(lastTurn.phase)) {
      wait(false);
      fail((old) => (old.startsWith('В очереди') ? '' : old));
    }
  }, [lastTurn]);
  useEffect(() => {
    if (feed.current) feed.current.scrollTop = feed.current.scrollHeight;
  }, [last]);
  useEffect(() => {
    if (!pending) input.current?.focus();
  }, [pending]);
  const send = async () => {
    const text = draft.trim();
    if (!text || sending.current || pending) return;
    sending.current = true;
    setPending(true);
    fail('');
    try {
      let child = selected;
      if (!child) {
        key.current ||= crypto.randomUUID();
        child = await api.side(csrf, parent.id, key.current);
        select(child);
        setSides((old) => [child!, ...old]);
        created(child);
        key.current = '';
      }
      if (!retry.current || retry.current.text !== text || retry.current.id !== child.id)
        retry.current = { id: child.id, text, key: crypto.randomUUID() };
      const receipt = await api.startTurn(csrf, child.id, {
        text,
        permissionPreset: 'read-only',
        approvalPolicy: 'on-request',
        idempotencyKey: retry.current.key,
        attachmentIds: [],
      });
      retry.current = null;
      setDraft('');
      wait(true);
      if (receipt.status === 'queued') fail('В очереди · позиция ' + receipt.queuedTurn.position);
    } catch {
      fail('Отправку не удалось подтвердить. Сверьте историю перед повтором.');
    } finally {
      sending.current = false;
      setPending(false);
    }
  };
  const messages = events.filter(
    (e) =>
      e.threadId === id &&
      ['user-message', 'agent-message'].includes(e.kind) &&
      e.phase === 'completed' &&
      typeof e.payload.text === 'string',
  );
  return (
    <aside
      className="side-discussion"
      aria-label="Боковой чат"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          close();
        }
      }}
    >
      <header>
        <strong>Боковой чат</strong>
        {selected && (
          <button
            className="ghost"
            type="button"
            onClick={() => open(selected)}
            aria-label="Открыть обсуждение отдельно"
            title="Открыть отдельно"
          >
            ↗
          </button>
        )}
        <button className="ghost" type="button" aria-label="Закрыть боковой чат" onClick={close}>
          ×
        </button>
      </header>
      <div className="side-origin">Из чата «{parent.name || parent.preview || 'Новый чат'}»</div>
      {sides.length > 0 && (
        <select
          aria-label="Боковые обсуждения"
          disabled={pending || !!draft.trim()}
          value={id ?? ''}
          onChange={(e) => {
            select(sides.find((t) => t.id === e.target.value) ?? null);
            setCursor(null);
            wait(false);
            fail('');
          }}
        >
          <option value="">＋ Новое обсуждение</option>
          {sides.map((t, i) => (
            <option key={t.id} value={t.id}>
              {sides.length - i}. {t.name || t.preview || 'Обсуждение'}
            </option>
          ))}
        </select>
      )}
      <div className="side-feed" ref={feed} role="log">
        {!messages.length && !pending && !selected && (
          <div className="side-empty">
            <strong>Уточнить деталь</strong>
            <p>
              Контекст основного чата сохранится на момент первого вопроса. Ответы останутся здесь.
            </p>
          </div>
        )}
        {messages.map((e) => (
          <p className={e.kind} key={e.id}>
            {String(e.payload.text)}
          </p>
        ))}
        {waiting && <small>Ожидаем ответ…</small>}
        {error && <p role="status">{error}</p>}
        {id && streamState === 'offline' && <p>Нет связи. Проверяем подключение…</p>}
        {selected && events.some((e) => e.kind.includes('approval') && e.phase !== 'completed') && (
          <button onClick={() => open(selected)}>Проверить запросы</button>
        )}
      </div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <textarea
          ref={input}
          aria-label="Вопрос в боковом чате"
          placeholder="Спросить по контексту…"
          rows={3}
          disabled={pending}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            }
          }}
        />
        <div>
          <small>Только чтение</small>
          <button
            className="send-button"
            disabled={!draft.trim() || pending}
            aria-label="Отправить в боковой чат"
          >
            ↑
          </button>
        </div>
      </form>
    </aside>
  );
}
