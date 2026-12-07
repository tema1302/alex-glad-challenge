// /operator — клиентский чат оператора расписания (план §6 I6, мастер §6.6).
// JSON v1 (не SSE): POST /api/operator {sessionId?, text|confirmToken|cancel};
// ответ {ok, sessionId, answer, actions[], pending?, state} — контракт §5.1.
// История/pending восстанавливаются GET /api/operator?sessionId= (id в localStorage).
// Текст сообщений рендерится ТОЛЬКО как текст (React escaping, без dangerouslySetInnerHTML).
// Импорты: типы lib/shared/operator (I5) + UI-компоненты; без core/server-only.
'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import type { OperatorResponse, OperatorSessionResponse } from '../../lib/shared/operator';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { Card } from '../components/ui/Card';
import { INPUT_CLASS } from '../components/ui/Field';

// Производные типы от замороженного ответа (§5.1) — локальных дублей DTO нет.
type OperatorState = OperatorResponse['state'];
type PendingAction = NonNullable<OperatorResponse['pending']>;
type TaskView = NonNullable<PendingAction['diff']['before']>;
type ActionView = OperatorResponse['actions'][number];
type ChatMessage = OperatorSessionResponse['messages'][number];

const SESSION_KEY = 'operator-session-id';

// Примеры запросов — дословно Приложение D мастер-плана.
const EXAMPLE_CHIPS: readonly string[] = [
  'Покажи регулярные задачи храма',
  'Добавь воскресную задачу на 10:00',
  'Измени инструкции субботней',
  'Выключи воскресную',
  'Удали субботнюю',
  'Запусти воскресную сейчас',
  'Покажи, какой промпт уйдёт завтра',
];

const DAY_NAMES: readonly string[] = [
  'воскресенье', 'понедельник', 'вторник', 'среда', 'четверг', 'пятница', 'суббота',
];

const ACTION_TONES: Record<ActionView['status'], 'ok' | 'err' | 'warn' | 'dim'> = {
  done: 'ok',
  error: 'err',
  pending: 'warn',
  cancelled: 'dim',
};

// pending.args — redacted-объект (§5.1); slug нужен для ссылки на расписание.
// Сужение через `in` без кастов: значение читается только после runtime-проверки.
function argString(args: PendingAction['args'], key: string): string | null {
  if (args === null || typeof args !== 'object' || !(key in args)) return null;
  const value = args[key];
  return typeof value === 'string' ? value : null;
}

interface DiffRow {
  readonly label: string;
  readonly before: string;
  readonly after: string;
  readonly changed: boolean;
}

// Diff «было → станет» по полям TaskDto (§3.3): instructions — только длина
// (полный текст не показываем, как и аудит §5.4). null-сторона = создание/удаление.
function diffRows(before: TaskView | null, after: TaskView | null): DiffRow[] {
  const fields: ReadonlyArray<{ label: string; get: (t: TaskView) => string }> = [
    { label: 'Название', get: (t) => t.title || '—' },
    { label: 'Инструкции', get: (t) => `${t.instructions.length} симв.` },
    { label: 'Модель', get: (t) => t.model ?? 'по умолчанию' },
    { label: 'День', get: (t) => DAY_NAMES[t.dayOfWeek] ?? `день ${t.dayOfWeek}` },
    { label: 'Время', get: (t) => t.timeLocal },
    { label: 'Включена', get: (t) => (t.enabled ? 'вкл' : 'выкл') },
    { label: 'Автопубликация', get: (t) => (t.autoPublish === null ? 'наследовать' : t.autoPublish ? 'да' : 'нет') },
  ];
  return fields.map(({ label, get }) => {
    const b = before ? get(before) : '—';
    const a = after ? get(after) : '—';
    return { label, before: b, after: a, changed: b !== a };
  });
}

function formatExpires(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
}

export function OperatorChat() {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [state, setState] = useState<OperatorState>('idle');
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [actions, setActions] = useState<ActionView[]>([]);
  const [taskSlug, setTaskSlug] = useState<string | null>(null);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryAfter, setRetryAfter] = useState<number | null>(null);

  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pendingRef = useRef<HTMLDivElement | null>(null);
  const focusComposerRef = useRef(false);

  // Восстановление сессии после reload: сохранённый sessionId → GET истории/pending.
  useEffect(() => {
    let saved: string | null = null;
    try {
      saved = window.localStorage.getItem(SESSION_KEY);
    } catch {
      // localStorage может быть недоступен (приватный режим) — начинаем новую сессию.
    }
    if (!saved) return;
    const id = saved;
    let cancelled = false;
    setRestoring(true);
    fetch(`/api/operator?sessionId=${encodeURIComponent(id)}`)
      .then(async (r) => {
        if (r.status === 404) {
          // Сессия не найдена — забываем id, следующее сообщение создаст новую.
          try { window.localStorage.removeItem(SESSION_KEY); } catch { /* приватный режим */ }
          return null;
        }
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return (await r.json()) as OperatorSessionResponse; // граница fetch
      })
      .then((data) => {
        if (cancelled || !data) return;
        setSessionId(id);
        setMessages(data.messages);
        setState(data.state);
        setPending(data.pending ?? null);
        const slug = data.pending ? argString(data.pending.args, 'slug') : null;
        if (slug) setTaskSlug(slug);
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(e instanceof Error ? e.message : 'не удалось восстановить сессию');
      })
      .finally(() => { if (!cancelled) setRestoring(false); });
    return () => { cancelled = true; };
  }, []);

  // Автоскролл истории к последней реплике (паттерн /chat/[sessionId]).
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, pending]);

  // Focus-management: появившаяся карточка подтверждения получает фокус,
  // чтобы клавиатурный пользователь сразу попал на «Подтвердить»/«Отмена».
  useEffect(() => {
    if (pending) pendingRef.current?.focus();
  }, [pending]);

  // Возврат фокуса в композер после ответа/ошибки — только когда sending уже
  // снят: во время отправки textarea disabled и focus() был бы no-op.
  useEffect(() => {
    if (!sending && focusComposerRef.current) {
      focusComposerRef.current = false;
      inputRef.current?.focus();
    }
  }, [sending]);

  const rememberSession = (id: string): void => {
    setSessionId(id);
    try {
      window.localStorage.setItem(SESSION_KEY, id);
    } catch {
      // Приватный режим: сессия не переживёт reload, но чат работает.
    }
  };

  const forgetSession = (): void => {
    setSessionId(null);
    setPending(null);
    setState('idle');
    try { window.localStorage.removeItem(SESSION_KEY); } catch { /* приватный режим */ }
  };

  // Общий разбор ответа POST: история, бейджи действий, pending, state, ссылка.
  const applyResponse = (data: OperatorResponse): void => {
    rememberSession(data.sessionId);
    setMessages((prev) => [...prev, { role: 'assistant', content: data.answer, ts: new Date().toISOString() }]);
    setActions(data.actions ?? []);
    setPending(data.pending ?? null);
    setState(data.state);
    const slug = data.pending ? argString(data.pending.args, 'slug') : null;
    if (slug) setTaskSlug(slug);
  };

  const request = async (body: { sessionId?: string; text?: string; confirmToken?: string; cancel?: boolean }): Promise<void> => {
    try {
      const resp = await fetch('/api/operator', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      // Граница fetch: успех — OperatorResponse, ошибка — {error, retryAfter?} (§5.1).
      const data = (await resp.json().catch(() => ({}))) as OperatorResponse & { error?: string; retryAfter?: number };
      if (!resp.ok) {
        if (resp.status === 404) forgetSession();
        if (resp.status === 429 && typeof data.retryAfter === 'number') setRetryAfter(data.retryAfter);
        setError(data.error ?? `HTTP ${resp.status}`);
        focusComposerRef.current = true;
        return;
      }
      applyResponse(data);
      if (!data.pending) focusComposerRef.current = true;
    } catch (e) {
      setError(e instanceof Error ? e.message : 'request failed');
      focusComposerRef.current = true;
    } finally {
      setSending(false);
    }
  };

  const sendText = async (raw: string): Promise<void> => {
    const text = raw.trim();
    if (!text || sending || restoring) return;
    setError(null);
    setRetryAfter(null);
    setSending(true);
    setInput('');
    setMessages((prev) => [...prev, { role: 'user', content: text, ts: new Date().toISOString() }]);
    await request({ ...(sessionId ? { sessionId } : {}), text });
  };

  const confirmPending = async (): Promise<void> => {
    if (!pending || !sessionId || sending) return;
    setError(null);
    setRetryAfter(null);
    setSending(true);
    await request({ sessionId, confirmToken: pending.token });
  };

  const cancelPending = async (): Promise<void> => {
    if (!pending || !sessionId || sending) return;
    setError(null);
    setRetryAfter(null);
    setSending(true);
    await request({ sessionId, cancel: true });
  };

  const busy = sending || restoring;

  return (
    <div className="space-y-4">
      {/* Примеры запросов (Приложение D): клик отправляет текст дословно. */}
      <section aria-label="Примеры запросов" className="flex flex-wrap gap-2">
        {EXAMPLE_CHIPS.map((chip) => (
          <Button key={chip} size="sm" variant="ghost" disabled={busy} onClick={() => void sendText(chip)}>
            {chip}
          </Button>
        ))}
      </section>

      <p className="font-mono text-xs text-dim">
        {sessionId ? `сессия ${sessionId}` : 'сессия будет создана при первом сообщении'}
      </p>
      {restoring && <p className="text-sm text-dim">Восстанавливаю сессию…</p>}

      {/* История: текст рендерится как текст (React escaping). */}
      <section
        ref={scrollRef}
        aria-label="История диалога"
        aria-live="polite"
        className="h-[40vh] space-y-3 overflow-y-auto rounded-md border border-line bg-bg p-4"
      >
        {messages.length === 0 && (
          <p className="text-sm text-dim">История пуста. Отправьте сообщение или выберите пример выше.</p>
        )}
        {messages.map((m, i) => (
          <div key={i} className={`rounded-md p-3 text-sm ${m.role === 'user' ? 'bg-surface-2' : 'bg-surface'}`}>
            <div className="mb-1 font-mono text-xs uppercase tracking-wider text-dim">{m.role}</div>
            <div className="whitespace-pre-wrap text-ink">{m.content}</div>
          </div>
        ))}
      </section>

      {/* Бейджи действий последнего ответа (§5.1 actions[]). */}
      {actions.length > 0 && (
        <section aria-label="Действия последнего ответа" className="flex flex-wrap items-center gap-2">
          {actions.map((a, i) => (
            <span key={`${a.tool}-${i}`} className="inline-flex items-center gap-1.5">
              <Badge tone={ACTION_TONES[a.status]}>{a.tool} · {a.status}</Badge>
              {a.result ? <span className="text-xs text-dim">{a.result}</span> : null}
            </span>
          ))}
        </section>
      )}

      {/* Ссылка на задачи блога (мастер §6.6: после действия — ?tab=schedule). */}
      {taskSlug && (
        <p className="text-sm">
          <Link
            href={`/blog/settings/${encodeURIComponent(taskSlug)}?tab=schedule`}
            className="text-accent hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent"
          >
            Расписание блога {taskSlug}
          </Link>
        </p>
      )}

      {/* awaiting_instructions: следующий текст пользователя = инструкции дословно. */}
      {state === 'awaiting_instructions' && (
        <Card tone="warn" label="нужны инструкции">
          <p className="text-sm text-ink">Пришлите текст инструкций одним сообщением</p>
        </Card>
      )}

      {/* Pending-карточка destructive-действия: diff «было → станет» + confirm/cancel. */}
      {pending && (
        <div ref={pendingRef} tabIndex={-1} role="region" aria-label="Подтверждение действия" className="focus:outline-none">
          <Card tone="warn" label="Подтверждение действия">
            <div className="mb-2 flex flex-wrap items-center gap-2">
              <Badge tone="accent">{pending.tool}</Badge>
              <span className="text-xs text-dim">токен действует до {formatExpires(pending.expiresAt)}</span>
            </div>
            {pending.diff.note ? <p className="mb-2 text-sm text-dim">{pending.diff.note}</p> : null}
            <div className="overflow-x-auto rounded-md border border-line">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-line text-left">
                    <th className="px-3 py-2 text-xs font-medium text-dim">Поле</th>
                    <th className="px-3 py-2 text-xs font-medium text-dim">Было</th>
                    <th className="px-3 py-2 text-xs font-medium text-dim">Станет</th>
                  </tr>
                </thead>
                <tbody>
                  {diffRows(pending.diff.before, pending.diff.after).map((row) => (
                    <tr key={row.label} className="border-b border-line last:border-b-0">
                      <td className="px-3 py-2 text-xs text-dim">{row.label}</td>
                      <td className={`px-3 py-2 ${row.changed ? 'text-ink' : 'text-dim'}`}>{row.before}</td>
                      <td className={`px-3 py-2 ${row.changed ? 'font-medium text-ink' : 'text-dim'}`}>{row.after}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="mt-3 flex flex-wrap gap-2">
              <Button variant="primary" onClick={() => void confirmPending()} disabled={sending}>
                Подтвердить
              </Button>
              <Button variant="danger" onClick={() => void cancelPending()} disabled={sending}>
                Отмена
              </Button>
            </div>
          </Card>
        </div>
      )}

      {error && (
        <Card tone="danger" label="ошибка">
          <p role="alert" className="text-sm text-err">{error}</p>
          {retryAfter !== null && (
            <p className="mt-1 text-xs text-dim">Повторите через {retryAfter} с.</p>
          )}
        </Card>
      )}

      {/* Композер: Enter — отправить, Shift+Enter — перенос (паттерн /chat). */}
      <section className="flex gap-2">
        <label htmlFor="operator-input" className="sr-only">Сообщение оператору</label>
        <textarea
          id="operator-input"
          ref={inputRef}
          className={`flex-1 resize-none ${INPUT_CLASS}`}
          rows={2}
          maxLength={8000}
          placeholder="Сообщение… (Enter — отправить, Shift+Enter — перенос)"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void sendText(input); }
          }}
          disabled={busy}
        />
        <Button variant="primary" onClick={() => void sendText(input)} disabled={busy || !input.trim()} loading={sending}>
          Отправить
        </Button>
      </section>
    </div>
  );
}
