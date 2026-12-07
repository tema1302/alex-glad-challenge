// /joker — «Кино-Шутник»: multi-turn чат с локальной LLM (Ollama qwen3.5). Slug joke-chat.
// 'use client': load single joker-сессии (GET) + SSE-стрим реплики (POST) + reset (PATCH).
// Шаблон: клон чат-паттернов chat/[sessionId]/page.tsx (textarea+Enter-to-send, SSE-ридер,
// autoscroll, AbortController). Без импортов core/ — только lib/shared/* + components/ui/*.
'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { SseEvent, SseUsage } from '../../lib/shared/sse';
import { CANCEL_NOTICE, classifyChatFailure } from '../../lib/shared/chat-feedback';
import { useStreamBuffer } from '../../lib/shared/use-stream-buffer';
import { Button } from '../components/ui/Button';
import { Card } from '../components/ui/Card';
import { INPUT_CLASS } from '../components/ui/Field';
import { SectionHead } from '../components/ui/SectionHead';
import { StatusDot } from '../components/ui/StatusDot';
import { FactLoader } from '../components/FactLoader';

type Role = 'user' | 'assistant' | 'system';

interface SessionMessage {
  role: Role;
  content: string;
  ts: string;
}

const TEMP_MIN = 0.3;
const TEMP_MAX = 1.2;
const TEMP_STEP = 0.05;
const TEMP_DEFAULT = 0.9;

// Должно совпадать с серверным TIMEOUT_MS (app/api/joke/session/route.ts). Только для
// текста хинта при timeout-abort.
const JOKER_TIMEOUT_SEC = 300;

type JokerErrorHint =
  | { kind: 'cancelled' }
  | { kind: 'timeout' }
  | { kind: 'refused' }
  | { kind: 'other' };

// Дискриминация по тексту ошибки для точного хинта (4 ветки). Не плодим абстракции:
// подстрока message. user-cancel = 'Отменено' (клиентский catch); серверный AbortError =
// '...aborted'; connection-refused = 'fetch failed'/'Failed to fetch'/'ECONNREFUSED'/'network error'.
function classifyJokerError(msg: string): JokerErrorHint {
  if (msg === 'Отменено') return { kind: 'cancelled' };
  const lower = msg.toLowerCase();
  if (lower.includes('aborted')) return { kind: 'timeout' };
  if (
    lower.includes('fetch failed') ||
    lower.includes('failed to fetch') ||
    lower.includes('econnrefused') ||
    lower.includes('network error')
  ) {
    return { kind: 'refused' };
  }
  return { kind: 'other' };
}

// «Умный контекст»: первая строка assistant-реплики «🎬 Фильм (год) — сцена» (обязана промптом)
// → badge font-mono text-dim; остаток — тело шутки. Пока первая строка стримится (без \n),
// badge не показываем. Если модель не выдала 🎬 — весь текст телом (graceful). React text-render,
// БЕЗ dangerouslySetInnerHTML.
function parseBadge(content: string, streaming: boolean): { badge: string | null; body: string } {
  if (!content.startsWith('🎬')) return { badge: null, body: content };
  const nl = content.indexOf('\n');
  if (nl < 0) {
    // Первая строка ещё не закрыта переносом.
    if (streaming) return { badge: null, body: '' };
    return { badge: null, body: content };
  }
  return { badge: content.slice(0, nl).trim(), body: content.slice(nl + 1) };
}

export default function JokerPage() {
  const [messages, setMessages] = useState<SessionMessage[]>([]);
  const [usage, setUsage] = useState<SseUsage | null>(null);
  const [input, setInput] = useState('');
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [temperature, setTemperature] = useState(TEMP_DEFAULT);

  const abortRef = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  // Автоскролл только пока пользователь у конца истории.
  const stickRef = useRef(true);

  // Дельты SSE копятся в буфере и применяются одним setMessages на кадр.
  const appendStream = useCallback((chunk: string): void => {
    setMessages((p) => {
      if (p.length === 0) return p;
      const next = p.slice();
      const last = next[next.length - 1];
      next[next.length - 1] = { ...last, content: last.content + chunk };
      return next;
    });
  }, []);
  const { push: pushStream, flush: flushStream, reset: resetStream } = useStreamBuffer(appendStream);

  // --- load single joker-session on mount ---
  useEffect(() => {
    let cancelled = false;
    setLoadError(null);
    fetch('/api/joke/session')
      .then(async (r) => {
        if (!r.ok) { setLoadError(`HTTP ${r.status}`); return null; }
        return r.json() as Promise<{ session: { messages: SessionMessage[]; usage: SseUsage } }>;
      })
      .then((data) => {
        if (cancelled || !data) return;
        setMessages(data.session.messages.filter((m) => m.role !== 'system'));
        setUsage(data.session.usage);
      })
      .catch(() => { if (!cancelled) setLoadError('network error'); });
    return () => { cancelled = true; };
  }, []);

  // --- autoscroll (только если пользователь у нижней кромки) ---
  useEffect(() => {
    const el = scrollRef.current;
    if (el && stickRef.current) el.scrollTop = el.scrollHeight;
  }, [messages]);

  // --- фокус в инпут на mount; оборвать стрим при размонтировании ---
  useEffect(() => { inputRef.current?.focus(); }, []);
  useEffect(() => () => abortRef.current?.abort(), []);

  const send = useCallback(async (): Promise<void> => {
    const text = input.trim();
    if (!text || running) return;
    setError(null);
    setRunning(true);
    setInput('');
    // Отправка — явное намерение следовать за ответом: взводим автоскролл.
    stickRef.current = true;

    const userMsg: SessionMessage = { role: 'user', content: text, ts: new Date().toISOString() };
    const assistantMsg: SessionMessage = { role: 'assistant', content: '', ts: new Date().toISOString() };
    setMessages((p) => [...p, userMsg, assistantMsg]);

    const ac = new AbortController();
    abortRef.current = ac;

    try {
      const resp = await fetch('/api/joke/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, temperature }),
        signal: ac.signal,
      });
      if (!resp.ok || !resp.body) {
        const txt = await resp.text().catch(() => '');
        let msg = `HTTP ${resp.status}`;
        try { const j = JSON.parse(txt) as { error?: string }; if (j.error) msg = j.error; }
        catch { if (txt) msg = txt.slice(0, 200); }
        setError(msg);
        setInput(text); // ошибка не должна стирать реплику
        resetStream(); // кадр не должен дописать текст в предыдущий баббл
        setMessages((p) => p.slice(0, -1));
        return;
      }
      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let sep: number;
        while ((sep = buf.indexOf('\n\n')) >= 0) {
          const raw = buf.slice(0, sep).trim();
          buf = buf.slice(sep + 2);
          if (!raw.startsWith('data:')) continue;
          const dataLine = raw.slice(5).trim();
          if (!dataLine) continue;
          let ev: SseEvent;
          try { ev = JSON.parse(dataLine) as SseEvent; }
          catch { continue; }
          if (ev.type === 'token') {
            pushStream(ev.delta);
          } else if (ev.type === 'done') {
            if (typeof ev.answer === 'string') {
              // Авторитетный финал: выбрасываем недофлашенный хвост.
              resetStream();
              setMessages((p) => {
                const next = p.slice();
                next[next.length - 1] = { ...next[next.length - 1], content: ev.answer as string };
                return next;
              });
            } else {
              flushStream();
            }
            if (ev.usage) setUsage(ev.usage);
          } else if (ev.type === 'error') {
            setError(ev.message);
            setInput(text);
            resetStream();
            setMessages((p) => p.slice(0, -1));
          }
        }
      }
    } catch (e) {
      const failure = classifyChatFailure(e);
      // Частичная реплика при отмене остаётся (как в /chat).
      flushStream();
      setError(failure.message);
      if (!failure.cancelled) {
        setInput(text);
        setMessages((p) => p.slice(0, -1));
      }
    } finally {
      flushStream(); // остаток стрима — до setRunning(false)
      setRunning(false);
      abortRef.current = null;
    }
  }, [input, running, temperature, flushStream, resetStream, pushStream]);

  const cancel = (): void => { abortRef.current?.abort(); };

  const onReset = async (): Promise<void> => {
    if (running) return;
    try {
      const resp = await fetch('/api/joke/session', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reset: true }),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      setMessages([]);
      setUsage({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'reset failed');
    }
  };

  if (loadError) {
    return (
      <div className="mx-auto max-w-2xl space-y-4">
        <p className="text-sm text-err">Сессия не загружена: {loadError}</p>
      </div>
    );
  }

  const errorHint = error ? classifyJokerError(error) : null;

  return (
    <div className="mx-auto max-w-2xl space-y-4">
      {/* Хедер */}
      <SectionHead
        code="chat · joker"
        title="Кино-Шутник"
        description="Локальная LLM обыгрывает культовые сцены кино."
        actions={<StatusDot status="ok" label="local · qwen3.5" />}
      />

      {/* Параметры (свёрнуты): слайдер температуры */}
      <details className="rounded-md border border-line bg-surface">
        <summary className="cursor-pointer select-none px-3 py-2 text-xs font-medium text-dim hover:text-ink">
          параметры
        </summary>
        <div className="border-t border-line px-3 py-3">
          <div className="flex items-baseline justify-between">
            <span className="text-xs font-medium text-dim">Температура</span>
            <span className="font-mono text-xs text-ink tabular-nums">{temperature.toFixed(2)}</span>
          </div>
          <input
            type="range"
            min={TEMP_MIN}
            max={TEMP_MAX}
            step={TEMP_STEP}
            value={temperature}
            onChange={(e) => setTemperature(Number(e.target.value))}
            disabled={running}
            className="mt-2 w-full accent-accent"
            aria-label="Температура генерации"
          />
          <div className="mt-0.5 flex justify-between font-mono text-[10px] text-dim">
            <span>стабильно</span>
            <span>разнузданно</span>
          </div>
        </div>
      </details>

      {/* Тулбар: usage + очистить */}
      <div className="flex items-center justify-end gap-3">
        {usage && (
          <span className="font-mono text-xs text-dim tabular-nums">
            Σ {usage.total_tokens} (↑{usage.prompt_tokens}/↓{usage.completion_tokens})
          </span>
        )}
        <Button variant="ghost" onClick={() => void onReset()} disabled={running}>
          Очистить
        </Button>
      </div>

      {/* История */}
      <section
        ref={scrollRef}
        role="log"
        aria-live="polite"
        aria-atomic="false"
        aria-busy={running}
        onScroll={(e) => {
          const el = e.currentTarget;
          stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
        }}
        className="h-[55vh] space-y-3 overflow-y-auto rounded-md border border-line bg-bg p-4"
      >
        {messages.length === 0 && (
          <p className="text-sm text-dim">
            Я — Кино-Шутник. Напиши реплику — обыграю её культовой киносценой.
          </p>
        )}
        {messages.map((m, i) => {
          const isLast = i === messages.length - 1;
          const streaming = isLast && running && m.role === 'assistant';
          const { badge, body } = parseBadge(m.content, streaming);
          return (
            <div key={i} className={`rounded-md p-3 text-sm ${m.role === 'user' ? 'bg-surface-2' : 'bg-surface'}`}>
              <div className="mb-1 font-mono text-xs uppercase tracking-wider text-dim">
                {m.role === 'user' ? 'ВЫ' : 'CINE-PUN'}
              </div>
              {badge && <div className="mb-1 font-mono text-xs text-dim">{badge}</div>}
              {streaming && m.content === '' ? (
                <FactLoader />
              ) : (
                <div className="whitespace-pre-wrap break-words text-ink">
                  {body}
                  {streaming && <span className="text-accent animate-pulse" aria-hidden="true">▍</span>}
                </div>
              )}
            </div>
          );
        })}
      </section>

      {error && (
        <Card tone={error === CANCEL_NOTICE ? 'default' : 'danger'}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className={`text-sm ${error === CANCEL_NOTICE ? 'text-dim' : 'text-err'}`}>
              {error}
              {errorHint?.kind === 'refused' && (
                <span className="mt-1 block text-dim">
                  Ollama не отвечает? Запустите <code className="font-mono text-err">ollama serve</code> на 127.0.0.1:11434 и повторите.
                </span>
              )}
              {errorHint?.kind === 'timeout' && (
                <span className="mt-1 block text-dim">
                  Превысили время ожидания ({JOKER_TIMEOUT_SEC}с). Ollama долго отвечает — попробуйте ещё раз.
                </span>
              )}
            </p>
            {error !== CANCEL_NOTICE && input.trim() && !running && (
              <Button variant="ghost" type="button" onClick={() => void send()}>
                Повторить
              </Button>
            )}
          </div>
        </Card>
      )}

      {/* Ввод */}
      <form
        className="sticky bottom-0 z-10 -mx-2 flex flex-col gap-2 rounded-md bg-bg/95 p-2 backdrop-blur sm:flex-row"
        onSubmit={(e) => { e.preventDefault(); void send(); }}
      >
        <textarea
          ref={inputRef}
          className={`w-full resize-none sm:flex-1 ${INPUT_CLASS}`}
          rows={2}
          placeholder="Сообщение… (Enter — отправить, Shift+Enter — перенос)"
          aria-label="Сообщение кино-шутнику"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void send(); }
          }}
          disabled={running}
        />
        <div className="flex flex-row gap-1 sm:flex-col">
          <Button variant="primary" type="submit" disabled={running || !input.trim()} className="flex-1 sm:flex-none">
            {running ? '…' : 'Отправить'}
          </Button>
          <Button variant="ghost" type="button" onClick={cancel} disabled={!running} className="flex-1 sm:flex-none">
            Стоп
          </Button>
        </div>
      </form>
    </div>
  );
}
