// Branching-панель: дерево веток + checkpoint + switch. web P2b.
// 'use client'; рендерится только для strategy=branching (условие — в page.tsx).
'use client';
import { useState } from 'react';
import { usePanelView } from './usePanelView';
import { Button } from '../../../components/ui/Button';
import { Field, INPUT_CLASS } from '../../../components/ui/Field';

interface BranchItem { id: number; label: string; parentId: number | null; active: boolean; messageCount: number; }
interface BranchView { branches: BranchItem[]; activeId: number; }

export function BranchesPanel({ sessionId }: { sessionId: string }) {
  const { view, error, busy, loading, post, refresh } = usePanelView<BranchView>(`/api/chat/${sessionId}/branch`);
  const [label, setLabel] = useState('');

  if (!view) {
    if (loading) return <p className="text-xs text-dim">branches: загрузка…</p>;
    return (
      <div className="space-y-2 text-xs">
        <p className="text-err">Не удалось загрузить ветки: {error ?? 'пустой ответ'}</p>
        <Button size="sm" variant="ghost" onClick={() => void refresh()}>Повторить</Button>
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <p className="text-xs text-dim">
        Активная ветка определяет, какая история подаётся в контекст LLM и куда пишутся новые реплики.
      </p>
      <ul className="space-y-1">
        {view.branches.map((b) => (
          <li
            key={b.id}
            className={
              'flex items-center justify-between gap-2 rounded border px-2 py-1 text-sm ' +
              (b.active
                ? 'border-accent bg-accent/10'
                : 'border-line hover:border-line-strong')
            }
            title={b.parentId === null ? 'корень' : `родитель: branch-${b.parentId}`}
          >
            <button
              type="button"
              aria-pressed={b.active}
              disabled={busy || b.active}
              onClick={() => { if (!b.active && !busy) void post({ action: 'switch', id: b.id }); }}
              className="flex-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-dim disabled:cursor-default"
            >
              <span className="font-mono text-dim">#{b.id}</span>{' '}
              {b.label}
              {b.active && <span className="ml-2 text-xs text-accent">● активна</span>}
            </button>
            <span className="text-xs text-dim tabular-nums">{b.messageCount} сообщ.</span>
          </li>
        ))}
      </ul>
      <div className="flex items-end gap-1">
        {/* Field «Метка» (S4): ширина через className Field — кнопка остаётся в ряду. */}
        <Field id="branch-label" label="Метка" className="flex-1 min-w-0">
          <input
            className={`w-full ${INPUT_CLASS}`}
            placeholder="метка (опц.)"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            disabled={busy}
          />
        </Field>
        <Button size="sm" disabled={busy} onClick={() => { void post({ action: 'checkpoint', label: label.trim() || undefined }); setLabel(''); }}>
          + checkpoint (ветка от активной)
        </Button>
      </div>
      {error && <p className="text-xs text-err">{error}</p>}
    </div>
  );
}
