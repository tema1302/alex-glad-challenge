// Memory-панель: 3 слоя (long-term / task / working) + memory on/off. web P2b.
// 'use client'; импортирует только usePanelView (без core/).
'use client';
import { useState } from 'react';
import { usePanelView } from './usePanelView';
import { Button } from '../../../components/ui/Button';
import { INPUT_CLASS } from '../../../components/ui/Field';

// Инпуты в одну строку с кнопкой — доступное имя через aria-label (S4):
// видимый label над inline-полем ломает компактный ряд; имена уникальны
// в пределах панели (getByLabelText в тестах кидает multiple).

interface LongTermEntry { key: string; value: string; updatedAt: string; }
interface MemoryView {
  memoryEnabled: boolean;
  task: string | null;
  working: Record<string, string>;
  longTerm: LongTermEntry[];
}

export function MemoryPanel({ sessionId }: { sessionId: string }) {
  const { view, error, busy, loading, post, refresh } = usePanelView<MemoryView>(`/api/chat/${sessionId}/memory`);
  const [ltKey, setLtKey] = useState('');
  const [ltVal, setLtVal] = useState('');
  const [taskDraft, setTaskDraft] = useState('');
  const [wfKey, setWfKey] = useState('');
  const [wfVal, setWfVal] = useState('');

  if (!view) {
    if (loading) return <p className="text-xs text-dim">memory: загрузка…</p>;
    return (
      <div className="space-y-2 text-xs">
        <p className="text-err">Не удалось загрузить память: {error ?? 'пустой ответ'}</p>
        <Button size="sm" variant="ghost" onClick={() => void refresh()}>Повторить</Button>
      </div>
    );
  }

  const workingEntries = Object.entries(view.working).sort(([a], [b]) => a.localeCompare(b));

  return (
    <div className="space-y-4">
      <label className="flex items-center gap-2 text-sm text-ink">
        <input
          type="checkbox"
          checked={view.memoryEnabled}
          onChange={(e) => void post({ action: e.target.checked ? 'on' : 'off' })}
          disabled={busy}
        />
        Память: 3 слоя контекста LLM
      </label>

      {/* Long-term */}
      <section>
        <h4 className="text-xs uppercase tracking-wide text-dim">Долговременная память (Long-term: профиль и знания)</h4>
        <ul className="mt-1 space-y-1">
          {view.longTerm.length === 0 && <li className="text-xs text-dim">пусто</li>}
          {view.longTerm.map((e) => (
            <li key={e.key} className="flex items-center justify-between gap-2 text-sm">
              <span className="truncate"><span className="font-mono text-dim">{e.key}</span>: {e.value}</span>
              <Button size="sm" variant="danger" disabled={busy} onClick={() => void post({ action: 'forget', key: e.key })}>
                forget
              </Button>
            </li>
          ))}
        </ul>
        <div className="mt-1 flex gap-1">
          <input className={`flex-1 ${INPUT_CLASS}`} aria-label="ключ (long-term)" placeholder="ключ" value={ltKey} onChange={(e) => setLtKey(e.target.value)} disabled={busy} />
          <input className={`flex-1 ${INPUT_CLASS}`} aria-label="значение (long-term)" placeholder="значение" value={ltVal} onChange={(e) => setLtVal(e.target.value)} disabled={busy} />
          <Button size="sm" disabled={busy || !ltKey.trim()} onClick={() => { void post({ action: 'remember', key: ltKey.trim(), value: ltVal }); setLtKey(''); setLtVal(''); }}>Запомнить</Button>
        </div>
      </section>

      {/* Task */}
      <section>
        <h4 className="text-xs uppercase tracking-wide text-dim">Текущая задача</h4>
        <p className="mt-1 text-sm">{view.task ?? <span className="text-dim">нет</span>}</p>
        <div className="mt-1 flex gap-1">
          <input className={`flex-1 ${INPUT_CLASS}`} aria-label="текущая задача" placeholder="описание задачи" value={taskDraft} onChange={(e) => setTaskDraft(e.target.value)} disabled={busy} />
          <Button size="sm" disabled={busy || !taskDraft.trim()} onClick={() => { void post({ action: 'task', description: taskDraft.trim() }); setTaskDraft(''); }}>Сохранить</Button>
        </div>
      </section>

      {/* Working facts */}
      <section>
        <div className="flex items-center justify-between">
          <h4 className="text-xs uppercase tracking-wide text-dim">Факты текущей задачи</h4>
          <Button size="sm" variant="danger" disabled={busy || workingEntries.length === 0} onClick={() => void post({ action: 'task-clear' })}>Очистить</Button>
        </div>
        <ul className="mt-1 space-y-1">
          {workingEntries.length === 0 && <li className="text-xs text-dim">пусто</li>}
          {workingEntries.map(([k, v]) => (
            <li key={k} className="flex items-center justify-between gap-2 text-sm">
              <span className="truncate"><span className="font-mono text-dim">{k}</span>: {v}</span>
              <Button size="sm" variant="danger" disabled={busy} onClick={() => void post({ action: 'fact-rm', key: k })}>Удалить</Button>
            </li>
          ))}
        </ul>
        <div className="mt-1 flex gap-1">
          <input className={`flex-1 ${INPUT_CLASS}`} aria-label="ключ (рабочий факт)" placeholder="ключ" value={wfKey} onChange={(e) => setWfKey(e.target.value)} disabled={busy} />
          <input className={`flex-1 ${INPUT_CLASS}`} aria-label="значение (рабочий факт)" placeholder="значение" value={wfVal} onChange={(e) => setWfVal(e.target.value)} disabled={busy} />
          <Button size="sm" disabled={busy || !wfKey.trim()} onClick={() => { void post({ action: 'task-add', key: wfKey.trim(), value: wfVal }); setWfKey(''); setWfVal(''); }}>Добавить</Button>
        </div>
      </section>

      {error && <p className="text-xs text-err">{error}</p>}
    </div>
  );
}
