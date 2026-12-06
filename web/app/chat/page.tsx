// /chat — выбор/создание chat-сессии. web P2.
// 'use client': список сессий (GET /api/chat) + форма создания (POST /api/chat → redirect).
// Редизайн C (день 30): Card-форма создания + data-list таблица сессий. Логика без изменений.
// Если сессий нет — предлагает создать первую. Без импортов core/.
'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import type { StrategyName } from '../../lib/shared/forms';
import { SectionLabel } from '../components/ui/SectionLabel';
import { Card } from '../components/ui/Card';
import { Button } from '../components/ui/Button';
import { EmptyState } from '../components/ui/EmptyState';
import { INPUT_CLASS } from '../components/ui/Field';
import { SectionHead } from '../components/ui/SectionHead';
import { useIsomorphicLayoutEffect, useSpaHistory } from '../components/ui/useSpaHistory';
import {
  clearListSnapshot,
  consumeReturnFlag,
  readListSnapshot,
  readScroll,
  saveListSnapshot,
} from '../../lib/shared/spaHistory';

interface SessionItem {
  id: string;
  strategy: StrategyName;
  system: string;
  memoryEnabled: boolean;
  messageCount: number;
  createdAt: string;
  updatedAt: string;
  title: string;
  preview: string;
}

/** Детерминированная метка времени (без локали — SSR и клиент совпадают). */
function formatStamp(iso: string): string {
  return iso.slice(0, 16).replace('T', ' ');
}

const STRATEGY_OPTIONS: StrategyName[] = ['full', 'sliding', 'sticky', 'branching'];
const STRATEGY_OPTIONS_LABEL: Record<StrategyName, string> = {
  full: 'вся история',
  sliding: 'последние сообщения',
  sticky: 'факты + последние',
  branching: 'ветки',
};

// Ключ снапшота/якоря этой страницы (S2 «Back&scroll»): карточка сессии
// инвалидирует именно его при будущих мутациях.
const LIST_PATH = '/chat';

export default function ChatPickerPage() {
  const router = useRouter();
  const pathname = usePathname();
  const [sessions, setSessions] = useState<SessionItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [strategy, setStrategy] = useState<StrategyName>('full');
  const [system, setSystem] = useState('');
  const [memoryEnabled, setMemoryEnabled] = useState(false);
  const [creating, setCreating] = useState(false);

  // S2 «Back&scroll»: отметка SPA-истории + throttled scroll-якорь (список).
  useSpaHistory(pathname, { list: true });

  // Возврат через popstate: высота после коммита данных; ref переживает
  // StrictMode double-mount.
  const pendingScrollRef = useRef<number | null>(null);
  // Снапшот применён на mount → mount-fetch пропускаем; create чистит снапшот
  // перед redirect — возврат «← назад» рефетчит и видит новую сессию.
  const fromSnapshotRef = useRef(false);

  const load = useCallback(async (): Promise<void> => {
    setError(null);
    try {
      const r = await fetch('/api/chat');
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const data = (await r.json()) as { sessions: SessionItem[] };
      setSessions(data.sessions);
      // Снапшот для мгновенного возврата «← назад» из сессии (TTL 60 с).
      saveListSnapshot(LIST_PATH, data.sessions);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'load failed');
    }
  }, []);

  // Mount (до paint): свежий снапшот → мгновенный рендер без fetch.
  useIsomorphicLayoutEffect(() => {
    const snap = readListSnapshot<SessionItem[]>(LIST_PATH);
    const savedY = consumeReturnFlag() ? readScroll(LIST_PATH) : null;
    if (savedY !== null) pendingScrollRef.current = savedY;
    if (snap && Array.isArray(snap)) {
      setSessions(snap);
      fromSnapshotRef.current = true;
    }
  }, []);

  useEffect(() => {
    if (fromSnapshotRef.current) return;
    void load();
  }, [load]);

  // Возврат: высота восстановлена после коммита данных (снапшот или fetch).
  useEffect(() => {
    const y = pendingScrollRef.current;
    if (y === null || sessions === null || sessions.length === 0) return;
    pendingScrollRef.current = null;
    window.scrollTo(0, y);
  }, [sessions]);

  const create = async (): Promise<void> => {
    setCreating(true);
    setError(null);
    try {
      const r = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ strategy, system: system || undefined, memoryEnabled }),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const data = (await r.json()) as { id: string };
      // Снапшот списка устарел (сессия создана, но в нём её нет) — возврат
      // «← назад» должен рефетчить, а не показать список без новой сессии.
      clearListSnapshot(LIST_PATH);
      router.push(`/chat/${data.id}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'create failed');
      setCreating(false);
    }
  };

  return (
    <div className="space-y-8">
      <SectionHead
        code="chat · agent"
        title="Chat-агент"
        description="Диалог с LLM: стратегии контекста, system-промпт, memory-режим."
      />

      {/* Создание: один клик по умолчанию, параметры — по требованию. */}
      <Card label="new chat">
        <div className="flex flex-wrap items-center gap-3">
          <Button variant="primary" onClick={() => void create()} disabled={creating}>
            {creating ? 'создаю…' : 'Новый чат'}
          </Button>
          <span className="text-xs text-dim">обычная история диалога, без дополнительных настроек</span>
        </div>
        <details className="mt-3">
          <summary className="cursor-pointer text-xs font-medium text-dim">Настроить заранее</summary>
          <div className="mt-3 flex flex-wrap items-end gap-4">
            <label className="text-sm">
              <span className="block text-xs font-medium text-dim">Стратегия контекста</span>
              <select
                className={`${INPUT_CLASS} mt-1`}
                value={strategy}
                onChange={(e) => setStrategy(e.target.value as StrategyName)}
                disabled={creating}
              >
                {STRATEGY_OPTIONS.map((s) => <option key={s} value={s}>{STRATEGY_OPTIONS_LABEL[s]}</option>)}
              </select>
            </label>
            <label className="flex items-center gap-2 text-sm text-ink">
              <input type="checkbox" checked={memoryEnabled} onChange={(e) => setMemoryEnabled(e.target.checked)} disabled={creating} />
              долговременная память
            </label>
            <Button className="ml-auto" onClick={() => void create()} disabled={creating}>
              Создать с параметрами
            </Button>
          </div>
          <label className="mt-3 block text-sm">
            <span className="block text-xs font-medium text-dim">System-промпт (опц.)</span>
            <textarea
              className={`${INPUT_CLASS} mt-1 w-full resize-y p-2`}
              rows={2}
              placeholder="Например: Ты — ревьюер кода."
              value={system}
              onChange={(e) => setSystem(e.target.value)}
              disabled={creating}
            />
          </label>
        </details>
      </Card>

      {error && (
        <Card tone="danger">
          <p className="text-sm text-err">{error}</p>
        </Card>
      )}

      {/* Список */}
      <section>
        <SectionLabel>{sessions ? `сессии · ${sessions.length}` : 'сессии'}</SectionLabel>
        {sessions === null ? (
          <p className="text-sm text-dim">Загрузка…</p>
        ) : sessions.length === 0 ? (
          <EmptyState title="Нет сессий." hint="Создайте первую выше." />
        ) : (
          <ul className="grid gap-2 sm:grid-cols-2">
            {sessions.map((s) => (
              <li key={s.id}>
                <Link
                  href={`/chat/${s.id}`}
                  className="group block rounded-lg border border-line bg-surface p-3 transition-colors duration-150 hover:border-accent-dim hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-dim"
                >
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="truncate text-sm font-medium text-ink">
                      {s.title.trim() || 'Новая сессия'}
                    </span>
                    <span className="shrink-0 font-mono text-[11px] text-dim">{formatStamp(s.updatedAt)}</span>
                  </div>
                  <p className="mt-1 line-clamp-2 text-xs text-dim">
                    {s.preview.trim() || 'Сообщений пока нет'}
                  </p>
                  <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-dim">
                    <span className="rounded border border-line px-1.5 py-0.5">{STRATEGY_OPTIONS_LABEL[s.strategy]}</span>
                    {s.memoryEnabled && <span className="rounded bg-warn/15 px-1.5 py-0.5 text-warn">память</span>}
                    <span>{s.messageCount} сообщ.</span>
                  </div>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
