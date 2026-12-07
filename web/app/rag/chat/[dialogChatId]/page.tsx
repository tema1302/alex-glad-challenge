// /rag/chat/[dialogChatId] — RAG-чат: стрим ответа + история + источники + task state.
// 'use client': load чата (GET) + SSE-стрим (POST) + PATCH (/task /task-clear rename).
// Сессия переживает reload: история и task_state в dialog.sqlite (server flush).
// Команды /task <desc> и /task-clear парсятся из ввода клиентом → PATCH (не через RAG-стрим).
'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useParams, usePathname } from 'next/navigation';
import type { SseEvent, SseSource, SseQuote, SseDebug, RagStageStep } from '../../../../lib/shared/sse';
import { intFieldError, NUMBER_FIELD_LIMITS } from '../../../../lib/shared/forms';
import { CANCEL_NOTICE, classifyChatFailure } from '../../../../lib/shared/chat-feedback';
import { useModelPrefDefault } from '../../../../lib/shared/use-model-pref';
import { useStreamBuffer } from '../../../../lib/shared/use-stream-buffer';
import { Button } from '../../../components/ui/Button';
import { Card } from '../../../components/ui/Card';
import { BackButton } from '../../../components/ui/BackButton';
import { useSpaHistory } from '../../../components/ui/useSpaHistory';
import { Dialog } from '../../../components/ui/Dialog';
import { Field, INPUT_CLASS } from '../../../components/ui/Field';
import { SectionHead } from '../../../components/ui/SectionHead';
import { clearListSnapshot } from '../../../../lib/shared/spaHistory';

type Strategy = 'fixed' | 'structure' | 'telegram' | 'notes';
type Llm = 'local' | 'cloud';

interface ChatMessage {
  id: number;
  role: 'user' | 'assistant';
  content: string;
  ts: string;
}

const STRATEGY_OPTIONS: Array<{ value: Strategy; label: string }> = [
  { value: 'fixed', label: 'fixed (документация)' },
  { value: 'structure', label: 'structure' },
  { value: 'telegram', label: 'telegram (по chat/topic)' },
  { value: 'notes', label: 'заметки (база знаний)' },
];

const STAGE_LABEL: Record<RagStageStep, string> = {
  rewrite: 'переформулировка',
  retrieve: 'поиск',
  filter: 'фильтр',
  rerank: 'реранк',
  guard: 'guard',
  llm: 'генерация',
};

export default function RagChatSessionPage() {
  const params = useParams<{ dialogChatId: string }>();
  const dialogChatId = params.dialogChatId;
  const pathname = usePathname();

  // S2 «Back&scroll»: отметка SPA-истории (детальная гасит флаг возврата).
  useSpaHistory(pathname);

  const [title, setTitle] = useState('');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [taskStateText, setTaskStateText] = useState('');
  const [input, setInput] = useState('');
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [strategy, setStrategy] = useState<Strategy>('fixed');
  const [llm, setLlm] = useState<Llm>('local');
  // follow-up P5: дефолт llm-селектора — из preference (cookie model_pref через /api/settings).
  useModelPrefDefault(setLlm);
  // number-draft (S4): строка до отправки — очистка не «отскакивает», ошибка
  // видна сразу; пустое поле не уходит в body (дефолт сервера).
  const [k, setK] = useState('4');
  const kError = intFieldError(k, { ...NUMBER_FIELD_LIMITS.k, label: 'Чанков (k)' });
  const [chatKey, setChatKey] = useState('');
  const [topicId, setTopicId] = useState('');
  // P3b: /norag — ответ без RAG (chatStream напрямую). Переключается командой /norag.
  const [noRag, setNoRag] = useState(false);

  // Источники/цитаты/debug ПОСЛЕДНЕГО хода (как /rag single-shot).
  const [sources, setSources] = useState<SseSource[]>([]);
  const [quotes, setQuotes] = useState<SseQuote[]>([]);
  const [debug, setDebug] = useState<SseDebug | null>(null);
  const [stages, setStages] = useState<Array<{ step: RagStageStep; detail?: unknown }>>([]);

  const abortRef = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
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

  // --- load on mount / id change ---
  useEffect(() => {
    let cancelled = false;
    setLoadError(null);
    setMessages([]);
    setTaskStateText('');
    fetch(`/api/rag/chat/${dialogChatId}`)
      .then(async (r) => {
        if (!r.ok) { setLoadError(`HTTP ${r.status}`); return null; }
        return r.json() as Promise<{
          chat: { title: string };
          messages: ChatMessage[];
          taskStateText: string;
        }>;
      })
      .then((data) => {
        if (cancelled || !data) return;
        setTitle(data.chat.title);
        setMessages(data.messages);
        setTaskStateText(data.taskStateText);
      })
      .catch(() => { if (!cancelled) setLoadError('network error'); });
    return () => { cancelled = true; };
  }, [dialogChatId]);

  // --- autoscroll (только если пользователь у нижней кромки) ---
  useEffect(() => {
    const el = scrollRef.current;
    if (el && stickRef.current) el.scrollTop = el.scrollHeight;
  }, [messages]);

  const patch = useCallback(async (body: { title?: string; task?: string; taskClear?: boolean }): Promise<{ taskStateText?: string } | null> => {
    const resp = await fetch(`/api/rag/chat/${dialogChatId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return (await resp.json()) as { taskStateText?: string };
  }, [dialogChatId]);

  const send = useCallback(async (): Promise<void> => {
    const raw = input.trim();
    if (!raw || running || kError) return;
    setError(null);

    // --- /-команды: /task <desc>, /task-clear → PATCH, минуя RAG-стрим ---
    if (raw === '/task-clear') {
      setInput('');
      try {
        const r = await patch({ taskClear: true });
        setTaskStateText(r?.taskStateText ?? '');
      } catch (e) {
        setError(e instanceof Error ? e.message : 'task-clear failed');
      }
      return;
    }
    if (raw.startsWith('/task ')) {
      const goal = raw.slice('/task '.length).trim();
      if (!goal) { setError('/task: укажите цель'); return; }
      setInput('');
      try {
        const r = await patch({ task: goal });
        setTaskStateText(r?.taskStateText ?? '');
      } catch (e) {
        setError(e instanceof Error ? e.message : 'task failed');
      }
      return;
    }
    // /norag — переключатель режима «без RAG» (chatStream напрямую, без поиска по базе).
    if (raw === '/norag') {
      setInput('');
      setNoRag((v) => !v);
      return;
    }

    setRunning(true);
    setInput('');
    setSources([]); setQuotes([]); setDebug(null); setStages([]);
    // Отправка — явное намерение следовать за ответом: взводим автоскролл.
    stickRef.current = true;

    const userMsg: ChatMessage = { id: -1, role: 'user', content: raw, ts: new Date().toISOString() };
    const assistantMsg: ChatMessage = { id: -2, role: 'assistant', content: '', ts: new Date().toISOString() };
    setMessages((p) => [...p, userMsg, assistantMsg]);

    const ac = new AbortController();
    abortRef.current = ac;

    try {
      const resp = await fetch(`/api/rag/chat/${dialogChatId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: raw, strategy, llm, ...(k !== '' ? { k: Number(k) } : {}), noRag,
          chatKey: strategy === 'telegram' ? chatKey || undefined : undefined,
          topicId: strategy === 'telegram' && topicId ? Number(topicId) : undefined,
        }),
        signal: ac.signal,
      });
      if (!resp.ok || !resp.body) {
        const txt = await resp.text().catch(() => '');
        setError(`HTTP ${resp.status}: ${txt.slice(0, 200)}`);
        setInput(raw); // ошибка не должна стирать вопрос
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
          const line = buf.slice(0, sep).trim();
          buf = buf.slice(sep + 2);
          if (!line.startsWith('data:')) continue;
          const dataLine = line.slice(5).trim();
          if (!dataLine) continue;
          let ev: SseEvent;
          try { ev = JSON.parse(dataLine) as SseEvent; } catch { continue; }
          if (ev.type === 'stage') {
            setStages((p) => [...p, { step: ev.step, detail: ev.detail }]);
          } else if (ev.type === 'token') {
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
            setSources(ev.sources ?? []);
            setQuotes(ev.quotes ?? []);
            setDebug(ev.debug ?? null);
          } else if (ev.type === 'error') {
            setError(ev.message);
            setInput(raw);
            resetStream();
            setMessages((p) => p.slice(0, -1));
          }
        }
      }
    } catch (e) {
      const failure = classifyChatFailure(e);
      flushStream(); // частичный текст остаётся
      setError(failure.message);
      if (!failure.cancelled) {
        setInput(raw); // вернуть вопрос в поле и дать «Повторить»
        setMessages((p) => p.slice(0, -1));
      }
    } finally {
      flushStream(); // остаток — до setRunning(false) и до reloadHistory
      setRunning(false);
      abortRef.current = null;
      // Перезабрать историю с серверными id/ts (flush дал настоящие id) — безопасно для персистента.
      void reloadHistory();
    }
  }, [input, running, dialogChatId, strategy, llm, k, kError, chatKey, topicId, noRag, flushStream, resetStream, pushStream]);

  const reloadHistory = useCallback(async (): Promise<void> => {
    try {
      const r = await fetch(`/api/rag/chat/${dialogChatId}`);
      if (!r.ok) return;
      const data = (await r.json()) as { messages: ChatMessage[]; taskStateText: string };
      setMessages(data.messages);
      setTaskStateText(data.taskStateText);
    } catch {
      // best-effort: серверный flush уже прошёл; локальное состояние корректно.
    }
  }, [dialogChatId]);

  const cancel = (): void => { abortRef.current?.abort(); };

  // S6: переименование — Dialog + Field (канон «Новый блог») вместо window.prompt:
  // пустой ввод блокируется, сбой виден в диалоге, мутация чистит снапшот списка.
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameDraft, setRenameDraft] = useState('');
  const [renameError, setRenameError] = useState<string | null>(null);
  const [renaming, setRenaming] = useState(false);

  const openRename = (): void => {
    setRenameDraft(title);
    setRenameError(null);
    setRenameOpen(true);
  };

  const doRename = async (): Promise<void> => {
    const next = renameDraft.trim();
    if (!next) return;
    setRenaming(true);
    setRenameError(null);
    try {
      await patch({ title: next });
      setTitle(next);
      clearListSnapshot('/rag/chat'); // «← назад» не покажет старое название
      setRenameOpen(false);
    } catch (e) {
      setRenameError(e instanceof Error ? e.message : 'Не удалось переименовать чат');
    } finally {
      setRenaming(false);
    }
  };

  if (loadError) {
    return (
      <div className="space-y-4">
        <p className="text-sm text-err">Чат не загружен: {loadError}</p>
        <BackButton fallbackHref="/rag/chat" />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <SectionHead
        code="rag · chat"
        title={title || 'RAG-чат'}
        description={<span className="font-mono text-xs">{dialogChatId}</span>}
        actions={<BackButton fallbackHref="/rag/chat" label="чаты" />}
      />

      {/* Панель управления */}
      <Card label="Параметры">
        <div className="flex flex-wrap items-end gap-4">
          <Field id="rag-chat-strategy" label="Стратегия">
            <select
              className={INPUT_CLASS}
              value={strategy}
              onChange={(e) => setStrategy(e.target.value as Strategy)}
              disabled={running}
            >
              {STRATEGY_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </Field>
          <Field id="rag-chat-llm" label="LLM">
            <select
              className={INPUT_CLASS}
              value={llm}
              onChange={(e) => setLlm(e.target.value as Llm)}
              disabled={running}
            >
              <option value="local">local (Ollama)</option>
              <option value="cloud">cloud</option>
            </select>
          </Field>
          <Field id="rag-chat-k" label="Чанков (k)" hint="1–20" error={kError ?? undefined}>
            <input
              className={`w-16 ${INPUT_CLASS}`}
              type="number" min={1} max={20}
              value={k}
              onChange={(e) => setK(e.target.value)}
              disabled={running}
            />
          </Field>
          <Button size="sm" className="ml-auto" onClick={openRename} disabled={running}>
            переименовать
          </Button>
        </div>
        <Dialog
          open={renameOpen}
          onClose={() => {
            if (!renaming) setRenameOpen(false);
          }}
          title="Переименовать чат"
          footer={
            <>
              <Button variant="ghost" onClick={() => setRenameOpen(false)} disabled={renaming}>
                Отмена
              </Button>
              <Button
                variant="primary"
                onClick={() => void doRename()}
                loading={renaming}
                disabled={!renameDraft.trim()}
              >
                Сохранить
              </Button>
            </>
          }
        >
          <Field id="rag-chat-title" label="Название">
            <input
              className={INPUT_CLASS}
              value={renameDraft}
              maxLength={120}
              onChange={(e) => setRenameDraft(e.target.value)}
              disabled={renaming}
            />
          </Field>
          {renameError ? (
            <p role="alert" className="mt-2 text-xs text-err">
              {renameError}
            </p>
          ) : null}
        </Dialog>
        <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
          <span
            className={
              'rounded-full border px-2 py-0.5 ' +
              (noRag
                ? 'border-warn/60 bg-warn/10 text-warn'
                : 'border-line text-dim')
            }
          >
            noRag: {noRag ? 'вкл (без поиска по базе)' : 'выкл'}
          </span>
          <span className="text-dim">переключить: <code className="font-mono">/norag</code></span>
        </div>
        {strategy === 'telegram' && (
          <div className="mt-3 flex flex-wrap items-end gap-4">
            <Field id="rag-chat-chatkey" label="chatKey (-100… / @username)" className="flex-1">
              <input
                className={`w-full font-mono text-xs ${INPUT_CLASS}`}
                value={chatKey}
                onChange={(e) => setChatKey(e.target.value)}
                disabled={running}
                placeholder="-1001234567890"
              />
            </Field>
            <Field id="rag-chat-topic" label="topicId (опц.)">
              <input
                className={`w-28 ${INPUT_CLASS}`}
                type="number"
                min={0}
                value={topicId}
                onChange={(e) => setTopicId(e.target.value)}
                disabled={running}
                placeholder="общий"
              />
            </Field>
          </div>
        )}
      </Card>

      {/* Task state */}
      <Card label="Память задачи">
        <div className="flex items-center justify-between">
          <span className="text-[10px] text-dim">/task &lt;цель&gt; · /task-clear</span>
        </div>
        <pre className="mt-1 whitespace-pre-wrap font-sans text-xs text-ink">
          {taskStateText || '(пусто — задайте цель: /task выбрать режим прогрева)'}
        </pre>
      </Card>

      {/* История — chat-bubbles (assistant bg-surface, user bg-surface-2, без side-tab) */}
      <section
        ref={scrollRef}
        role="log"
        aria-live="polite"
        aria-busy={running}
        aria-label="История чата"
        onScroll={(e) => {
          const el = e.currentTarget;
          stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
        }}
        className="h-[48vh] space-y-3 overflow-y-auto rounded-md border border-line bg-bg p-4"
      >
        {messages.length === 0 && <p className="text-sm text-dim">История пуста. Спросите что-нибудь по базе знаний.</p>}
        {messages.map((m, i) => (
          <div key={i} className={`rounded-md p-3 text-sm ${m.role === 'user' ? 'bg-surface-2' : 'bg-surface'}`}>
            <div className="mb-1 font-mono text-xs uppercase tracking-wider text-dim">{m.role}</div>
            <div className="whitespace-pre-wrap text-ink">
              {m.content || (m.role === 'assistant' && running ? '…' : '')}
            </div>
          </div>
        ))}
      </section>

      {/* Источники последнего хода */}
      {(stages.length > 0 || sources.length > 0 || quotes.length > 0 || debug) && (
        <section className="space-y-2">
          {stages.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {stages.map((s, i) => (
                <span key={`${s.step}-${i}`} className="rounded-full border border-line px-2 py-0.5 text-xs text-dim">
                  {STAGE_LABEL[s.step]}
                  {s.step === 'llm' && s.detail && typeof s.detail === 'object' && 'topK' in (s.detail as object)
                    ? ` · topK=${(s.detail as { topK: number }).topK}` : ''}
                </span>
              ))}
            </div>
          )}
          {sources.length > 0 && (
            <details className="rounded-md border border-line bg-surface p-3">
              <summary className="cursor-pointer text-xs font-medium text-dim">Источники ({sources.length})</summary>
              <ul className="mt-2 space-y-1 text-xs">
                {sources.map((s, i) => (
                  <li key={s.chunkId} className="truncate">
                    <span className="text-dim">[{i + 1}]</span>{' '}
                    <span className="font-mono text-ink">{s.source}</span>{' '}
                    <span className="text-dim">{s.section}</span>{' '}
                    <span className="text-accent">{s.score.toFixed(3)}</span>
                  </li>
                ))}
              </ul>
            </details>
          )}
          {quotes.length > 0 && (
            <details className="rounded-md border border-line bg-surface p-3">
              <summary className="cursor-pointer text-xs font-medium text-dim">Цитаты</summary>
              <ul className="mt-2 space-y-2 text-xs">
                {quotes.map((q, i) => (
                  <li key={`${q.chunkId}-${i}`}>
                    <div className="text-dim">{q.source} · {q.section}</div>
                    <div className="whitespace-pre-wrap text-ink">{q.snippet}</div>
                  </li>
                ))}
              </ul>
            </details>
          )}
          {debug && (
            <details className="rounded-md border border-line bg-surface p-3">
              <summary className="cursor-pointer text-xs font-medium text-dim">Отладка</summary>
              <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
                <dt className="text-dim">pool / filtered</dt><dd className="tabular-nums text-ink">{debug.poolSize} / {debug.filteredSize}</dd>
                <dt className="text-dim">threshold</dt><dd className="tabular-nums text-ink">{debug.threshold}</dd>
                <dt className="text-dim">topK</dt><dd className="tabular-nums text-ink">{debug.topK ?? '-'}</dd>
                <dt className="text-dim">guard</dt><dd className="text-ink">{debug.gaveUp ? 'сработал (не знаю)' : 'нет'}</dd>
              </dl>
            </details>
          )}
        </section>
      )}

      {error && (
        <Card tone={error === CANCEL_NOTICE ? 'default' : 'danger'}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className={`text-sm ${error === CANCEL_NOTICE ? 'text-dim' : 'text-err'}`}>{error}</p>
            {error !== CANCEL_NOTICE && input.trim() && !running && (
              <Button variant="ghost" onClick={() => void send()}>
                Повторить
              </Button>
            )}
          </div>
        </Card>
      )}

      {/* Ввод */}
      <section className="sticky bottom-0 z-10 -mx-2 flex flex-col gap-2 rounded-md bg-bg/95 p-2 backdrop-blur sm:flex-row">
        <textarea
          className={`w-full flex-1 resize-none ${INPUT_CLASS}`}
          rows={2}
          placeholder="Вопрос по базе… (/task, /task-clear — память задачи; /norag — без RAG; Enter — отправить)"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void send(); } }}
          disabled={running}
        />
        <div className="flex flex-row gap-1 sm:flex-col">
          <Button variant="primary" onClick={() => void send()} disabled={running || !input.trim() || kError !== null} className="flex-1 sm:flex-none">
            {running ? '…' : 'Спросить'}
          </Button>
          <Button variant="ghost" onClick={cancel} disabled={!running} className="flex-1 sm:flex-none">
            Отмена
          </Button>
        </div>
      </section>
    </div>
  );
}
