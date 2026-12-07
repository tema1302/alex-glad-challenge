// /chat/[sessionId] — chat-агент: стрим ответа, панель управления (strategy/system/memory/usage/reset).
// 'use client': load сессии (GET) + SSE-стрим (POST) + PATCH настроек. Без импортов core/.
// Сессия переживает reload: история и настройки в web-sessions.sqlite (server flush после реплики).
'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useParams, usePathname } from 'next/navigation';
import type { SseEvent, SseUsage } from '../../../lib/shared/sse';
import type { StrategyName } from '../../../lib/shared/forms';
import { CANCEL_NOTICE, classifyChatFailure } from '../../../lib/shared/chat-feedback';
import { useModelPrefDefault } from '../../../lib/shared/use-model-pref';
import { useStreamBuffer } from '../../../lib/shared/use-stream-buffer';
import { MemoryPanel } from './panels/MemoryPanel';
import { BranchesPanel } from './panels/BranchesPanel';
import { ProfilePanel } from './panels/ProfilePanel';
import { ConstraintsPanel } from './panels/ConstraintsPanel';
import { BackButton } from '../../components/ui/BackButton';
import { useSpaHistory } from '../../components/ui/useSpaHistory';
import { Button } from '../../components/ui/Button';
import { Card } from '../../components/ui/Card';
import { Tabs } from '../../components/ui/Tabs';
import { ConfirmDialog } from '../../components/ui/ConfirmDialog';
import { INPUT_CLASS } from '../../components/ui/Field';
import { SectionHead } from '../../components/ui/SectionHead';
import { FactLoader } from '../../components/FactLoader';

type PanelTab = 'memory' | 'branches' | 'profile' | 'constraints';

type Role = 'user' | 'assistant' | 'system';

interface SessionMessage {
  role: Role;
  content: string;
  ts: string;
}

interface SessionConfig {
  id: string;
  strategy: StrategyName;
  system: string;
  memoryEnabled: boolean;
  windowSize: number;
}

const STRATEGY_OPTIONS: Array<{ value: StrategyName; label: string }> = [
  { value: 'full', label: 'full (вся история)' },
  { value: 'sliding', label: 'sliding (окно)' },
  { value: 'sticky', label: 'sticky (факты + окно)' },
  { value: 'branching', label: 'branching (ветки)' },
];

export default function ChatSessionPage() {
  const params = useParams<{ sessionId: string }>();
  const sessionId = params.sessionId;
  const pathname = usePathname();

  // S2 «Back&scroll»: отметка SPA-истории (детальная гасит флаг возврата).
  useSpaHistory(pathname);

  const [config, setConfig] = useState<SessionConfig | null>(null);
  const [messages, setMessages] = useState<SessionMessage[]>([]);
  const [usage, setUsage] = useState<SseUsage | null>(null);
  const [input, setInput] = useState('');
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Текст упавшей отправки: возвращается в поле и доступен кнопкой «Повторить».
  const [failedText, setFailedText] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Редактируемый system (локальный draft; сохраняется в сессию по кнопке).
  const [systemDraft, setSystemDraft] = useState('');
  const [savingSystem, setSavingSystem] = useState(false);
  const [llm, setLlm] = useState<'local' | 'cloud'>('local');
  // follow-up P5: дефолт llm-селектора — из preference (cookie model_pref через /api/settings).
  useModelPrefDefault(setLlm);
  const [panel, setPanel] = useState<PanelTab | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  // Автоскролл только пока пользователь у конца истории (не мешаем читать выше).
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

  // --- load session on mount / sessionId change ---
  useEffect(() => {
    let cancelled = false;
    setLoadError(null);
    setConfig(null);
    setMessages([]);
    setUsage(null);
    fetch(`/api/chat/${sessionId}`)
      .then(async (r) => {
        if (!r.ok) {
          setLoadError(`HTTP ${r.status}`);
          return null;
        }
        return r.json() as Promise<{ session: { id: string; strategy: StrategyName; system: string; memoryEnabled: boolean; windowSize: number; messages: SessionMessage[]; usage: SseUsage } }>;
      })
      .then((data) => {
        if (cancelled || !data) return;
        const s = data.session;
        setConfig({ id: s.id, strategy: s.strategy, system: s.system, memoryEnabled: s.memoryEnabled, windowSize: s.windowSize });
        setSystemDraft(s.system);
        setMessages(s.messages.filter((m) => m.role !== 'system'));
        setUsage(s.usage);
      })
      .catch(() => { if (!cancelled) setLoadError('network error'); });
    return () => { cancelled = true; };
  }, [sessionId]);

  // --- autoscroll (только если пользователь у нижней кромки) ---
  useEffect(() => {
    const el = scrollRef.current;
    if (el && stickRef.current) el.scrollTop = el.scrollHeight;
  }, [messages]);

  const patchConfig = useCallback(async (patch: Partial<SessionConfig>): Promise<void> => {
    const resp = await fetch(`/api/chat/${sessionId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = (await resp.json()) as { session: { strategy: StrategyName; system: string; memoryEnabled: boolean; windowSize: number } };
    setConfig((prev) => prev ? { ...prev, strategy: data.session.strategy, system: data.session.system, memoryEnabled: data.session.memoryEnabled, windowSize: data.session.windowSize } : prev);
    setSystemDraft(data.session.system);
  }, [sessionId]);

  const send = useCallback(async (override?: string): Promise<void> => {
    const text = (override ?? input).trim();
    if (!text || running) return;
    setError(null);
    setFailedText(null);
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
      const resp = await fetch(`/api/chat/${sessionId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, llm }),
        signal: ac.signal,
      });
      if (!resp.ok || !resp.body) {
        const txt = await resp.text().catch(() => '');
        setError(`HTTP ${resp.status}: ${txt.slice(0, 200)}`);
        setInput(text); // не терять набранное: ошибка не должна стирать вопрос
        setFailedText(text);
        resetStream(); // кадр не должен дописать текст в предыдущий баббл
        setMessages((p) => p.slice(0, -1)); // откатить пустую assistant-реплику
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
          try {
            ev = JSON.parse(dataLine) as SseEvent;
          } catch {
            continue;
          }
          if (ev.type === 'token') {
            pushStream(ev.delta);
          } else if (ev.type === 'done') {
            if (typeof ev.answer === 'string') {
              // Авторитетный финал: выбрасываем недофлашенный хвост, чтобы не задублировать.
              resetStream();
              setMessages((p) => {
                const next = p.slice();
                next[next.length - 1] = { ...next[next.length - 1], content: ev.answer as string };
                return next;
              });
            } else {
              flushStream(); // весь текст пришёл токенами
            }
            if (ev.usage) setUsage(ev.usage);
          } else if (ev.type === 'error') {
            setError(ev.message);
            setInput(text);
            setFailedText(text);
            resetStream();
            setMessages((p) => p.slice(0, -1));
          }
        }
      }
    } catch (e) {
      const failure = classifyChatFailure(e);
      flushStream(); // сохранить уже полученный частичный текст
      setError(failure.message);
      if (failure.cancelled) {
        // Отмена — нормальное действие пользователя, не сбой: текст уже отправлен.
        setFailedText(null);
      } else {
        setInput(text);
        setFailedText(text);
        setMessages((p) => p.slice(0, -1));
      }
    } finally {
      flushStream(); // стрим кончился без done — показать остаток до setRunning(false)
      setRunning(false);
      abortRef.current = null;
    }
  }, [input, running, sessionId, llm, flushStream, resetStream, pushStream]);

  const cancel = (): void => { abortRef.current?.abort(); };
  const [resetOpen, setResetOpen] = useState(false);

  const onReset = async (): Promise<void> => {
    if (running) return;
    try {
      const resp = await fetch(`/api/chat/${sessionId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reset: true }),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      setMessages([]);
      setUsage({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'reset failed');
    }
  };

  if (loadError) {
    return (
      <div className="space-y-4">
        <p className="text-sm text-err">Сессия не загружена: {loadError}</p>
        <BackButton fallbackHref="/chat" />
      </div>
    );
  }

  if (!config) {
    return <p className="text-sm text-dim">Загрузка сессии…</p>;
  }

  return (
    <div className="space-y-4">
      <SectionHead
        code="chat · session"
        title="Chat-агент"
        description={<span className="font-mono text-xs">{config.id}</span>}
        actions={<BackButton fallbackHref="/chat" label="сессии" />}
      />

      {/* Панель управления: свёрнута, чтобы диалог был первым на экране. */}
      <Card label="Параметры">
        <details>
          <summary className="cursor-pointer text-sm font-medium text-dim">
            Настройки сессии: стратегия, LLM, память, system-промпт
          </summary>
          <div className="mt-3">
        <div className="flex flex-wrap items-end gap-4">
          <label className="text-sm">
            <span className="block text-xs font-medium text-dim">Стратегия</span>
            <select
              className={`mt-1 ${INPUT_CLASS}`}
              value={config.strategy}
              onChange={(e) => patchConfig({ strategy: e.target.value as StrategyName }).catch((e) => setError(e instanceof Error ? e.message : 'fail'))}
              disabled={running}
            >
              {STRATEGY_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </label>

          <label className="text-sm">
            <span className="block text-xs font-medium text-dim">LLM</span>
            <select
              className={`mt-1 ${INPUT_CLASS}`}
              value={llm}
              onChange={(e) => setLlm(e.target.value as 'local' | 'cloud')}
              disabled={running}
            >
              <option value="local">local (Ollama)</option>
              <option value="cloud">cloud</option>
            </select>
          </label>

          <label className="flex items-center gap-2 text-sm text-ink">
            <input
              type="checkbox"
              checked={config.memoryEnabled}
              onChange={(e) => patchConfig({ memoryEnabled: e.target.checked }).catch((err) => setError(err instanceof Error ? err.message : 'fail'))}
              disabled={running}
            />
            memory mode (3 слоя)
          </label>

          <div className="ml-auto flex items-center gap-3">
            {usage && (
              <span className="font-mono text-xs text-dim tabular-nums">
                Σ {usage.total_tokens} (↑{usage.prompt_tokens}/↓{usage.completion_tokens})
              </span>
            )}
            <Button variant="ghost" onClick={() => setResetOpen(true)} disabled={running}>
              reset
            </Button>
          </div>
        </div>

        <label className="mt-3 block text-sm">
          <span className="block text-xs font-medium text-dim">System-промпт</span>
          <textarea
            className={`mt-1 w-full resize-y ${INPUT_CLASS}`}
            rows={2}
            value={systemDraft}
            onChange={(e) => setSystemDraft(e.target.value)}
            disabled={running}
          />
        </label>
        <div className="mt-1 flex justify-end">
          <Button
            variant="ghost"
            onClick={() => {
              setSavingSystem(true);
              patchConfig({ system: systemDraft })
                .then(() => setSavingSystem(false))
                .catch((e) => { setError(e instanceof Error ? e.message : 'fail'); setSavingSystem(false); });
            }}
            disabled={running || savingSystem || systemDraft === config.system}
          >
            {savingSystem ? 'сохраняю…' : 'сохранить system'}
          </Button>
        </div>
          </div>
        </details>
      </Card>

      {/* Панели P2b: memory / branches / profile / constraints. Опциональные, не блокируют чат. */}
      <section className="rounded-md border border-line bg-surface">
        <div className="border-b border-line p-2">
          <Tabs
            label="Панели агента"
            tabs={(config.strategy === 'branching'
              ? (['memory', 'profile', 'constraints', 'branches'] as PanelTab[])
              : (['memory', 'profile', 'constraints'] as PanelTab[])
            ).map((t) => ({ id: t, label: t }))}
            active={panel ?? ''}
            onChange={(id) => setPanel((p) => (p === id ? null : (id as PanelTab)))}
          />
        </div>
        {panel === 'memory' && <div className="p-3"><MemoryPanel sessionId={sessionId} /></div>}
        {panel === 'branches' && config.strategy === 'branching' && <div className="p-3"><BranchesPanel sessionId={sessionId} /></div>}
        {panel === 'profile' && <div className="p-3"><ProfilePanel sessionId={sessionId} /></div>}
        {panel === 'constraints' && <div className="p-3"><ConstraintsPanel sessionId={sessionId} /></div>}
      </section>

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
        className="h-[52vh] space-y-3 overflow-y-auto rounded-md border border-line bg-bg p-4"
      >
        {messages.length === 0 && (
          <p className="text-sm text-dim">История пуста. Отправьте сообщение ниже.</p>
        )}
        {messages.map((m, i) => (
          <div key={i} className={`rounded-md p-3 text-sm ${m.role === 'user' ? 'bg-surface-2' : 'bg-surface'}`}>
            <div className="mb-1 font-mono text-xs uppercase tracking-wider text-dim">{m.role}</div>
            <div className="whitespace-pre-wrap text-ink">
              {m.content || (m.role === 'assistant' && running ? <FactLoader /> : '')}
            </div>
          </div>
        ))}
      </section>

      {error && (
        <Card tone={error === CANCEL_NOTICE ? 'default' : 'danger'}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className={`text-sm ${error === CANCEL_NOTICE ? 'text-dim' : 'text-err'}`}>{error}</p>
            {failedText && !running && (
              <Button variant="ghost" onClick={() => void send(failedText)}>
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
          placeholder="Сообщение… (Enter — отправить, Shift+Enter — перенос)"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void send(); }
          }}
          disabled={running}
        />
        <div className="flex flex-row gap-1 sm:flex-col">
          <Button variant="primary" onClick={() => void send()} disabled={running || !input.trim()} className="flex-1 sm:flex-none">
            {running ? '…' : 'Отправить'}
          </Button>
          <Button variant="ghost" onClick={cancel} disabled={!running} className="flex-1 sm:flex-none">
            Отмена
          </Button>
        </div>
      </section>
      <ConfirmDialog
        open={resetOpen}
        onClose={() => setResetOpen(false)}
        onConfirm={onReset}
        title="Сбросить сессию?"
        confirmLabel="Сбросить"
        body={<p>История и usage этой сессии будут очищены. System-промпт и long-term память сохранятся.</p>}
      />
    </div>
  );
}
