// /mcp/todos — CRUD задач через TodoDb (день 28, web P1).
// 'use client': форма добавления + список с действиями ✓/✗/🗑. Перезагрузка списка после
// каждого действия. НИКАКИХ импортов core/ — тип TodoRow инлайн (сервер отдаёт тот же JSON).
// Редизайн C (день 30): Card-форма + data-list с StatusDot. Логика без изменений.
'use client';

import { useCallback, useEffect, useState } from 'react';
import { SectionLabel } from '../../components/ui/SectionLabel';
import { Card } from '../../components/ui/Card';
import { Button } from '../../components/ui/Button';
import { StatusDot } from '../../components/ui/StatusDot';
import { Skeleton } from '../../components/ui/Skeleton';
import { EmptyState } from '../../components/ui/EmptyState';
import { Field, INPUT_CLASS } from '../../components/ui/Field';
import { SectionHead } from '../../components/ui/SectionHead';
import { IconCheck, IconTrash, IconX } from '../../components/ui/icons';
import { formatDateTime } from '../../../lib/shared/format';

type Recurring = 'daily' | 'weekly' | 'hourly';
type FormRecurring = 'none' | Recurring;

interface TodoItem {
  id: number;
  text: string;
  scheduled_at: string | null;
  recurring: Recurring | null;
  day_of_week: number | null;
  interval_hours: number | null;
  status: string;
  created_at: string;
}

const DAYS = ['Вс', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'];

const STATUS_LABEL: Record<string, string> = {
  pending: 'ожидает',
  done: 'выполнено',
  dismissed: 'снято',
};

function todoStatusLabel(status: string): string {
  return STATUS_LABEL[status] ?? status;
}

function recurringBadge(t: TodoItem): string | null {
  if (t.recurring === 'daily') return 'ежедневно';
  if (t.recurring === 'weekly') return `каждый ${DAYS[t.day_of_week ?? 0]}`;
  if (t.recurring === 'hourly') return t.interval_hours ? `каждые ${t.interval_hours}ч` : 'ежечасно';
  if (t.scheduled_at) return `на ${formatDateTime(t.scheduled_at)}`;
  return null;
}

export default function TodosPage() {
  const [text, setText] = useState('');
  const [recurring, setRecurring] = useState<FormRecurring>('none');
  const [intervalHours, setIntervalHours] = useState(1);
  const [todos, setTodos] = useState<TodoItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const resp = await fetch('/api/todos', { method: 'GET' });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = (await resp.json()) as { todos: TodoItem[] };
      setTodos(data.todos ?? []);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'load failed');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const add = useCallback(async () => {
    if (!text.trim() || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const body: Record<string, unknown> = { text: text.trim() };
      if (recurring !== 'none') {
        body.recurring = recurring;
        if (recurring === 'hourly') body.intervalHours = intervalHours;
      }
      const resp = await fetch('/api/todos', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!resp.ok) {
        const j = (await resp.json().catch(() => ({}))) as { error?: string };
        throw new Error(j.error ?? `HTTP ${resp.status}`);
      }
      setText('');
      setRecurring('none');
      setIntervalHours(1);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'add failed');
    } finally {
      setSubmitting(false);
    }
  }, [text, recurring, intervalHours, submitting, load]);

  const act = useCallback(
    async (id: number, action: 'complete' | 'dismiss' | 'delete'): Promise<void> => {
      setError(null);
      try {
        const resp = await fetch(`/api/todos/${id}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action }),
        });
        if (!resp.ok) {
          const j = (await resp.json().catch(() => ({}))) as { error?: string };
          throw new Error(j.error ?? `HTTP ${resp.status}`);
        }
        await load();
      } catch (e) {
        setError(e instanceof Error ? e.message : 'action failed');
      }
    },
    [load],
  );

  return (
    <div className="space-y-8">
      <SectionHead
        code="mcp · todos"
        title="Задачи"
        description="Повторяющиеся напоминания и разовые задачи."
      />

      <Card label="new task">
        <Field id="todo-text" label="Текст задачи">
          <input
            className={`w-full ${INPUT_CLASS}`}
            type="text"
            placeholder="Текст задачи…"
            value={text}
            onChange={(e) => setText(e.target.value)}
            disabled={submitting}
          />
        </Field>

        <div className="mt-3 flex flex-wrap items-end gap-4">
          <fieldset className="text-sm">
            <span className="block text-xs font-medium text-dim">Повтор</span>
            <div className="mt-1 flex gap-3">
              {(['none', 'daily', 'weekly', 'hourly'] as FormRecurring[]).map((r) => (
                <label key={r} className="flex items-center gap-1 text-dim">
                  <input
                    type="radio"
                    name="recurring"
                    checked={recurring === r}
                    onChange={() => setRecurring(r)}
                    disabled={submitting}
                    className="accent-accent"
                  />
                  {r === 'none' ? 'разово' : r === 'daily' ? 'день' : r === 'weekly' ? 'неделя' : 'час'}
                </label>
              ))}
            </div>
          </fieldset>

          {recurring === 'hourly' && (
            <label className="text-sm">
              <span className="block text-xs font-medium text-dim">каждые N ч</span>
              <input
                className={`mt-1 w-16 ${INPUT_CLASS}`}
                type="number"
                min={1}
                max={168}
                value={intervalHours}
                onChange={(e) => setIntervalHours(Number(e.target.value) || 1)}
                disabled={submitting}
              />
            </label>
          )}

          <Button
            variant="primary"
            className="ml-auto"
            onClick={add}
            disabled={submitting || !text.trim()}
          >
            Добавить
          </Button>
        </div>
      </Card>

      {error && (
        <Card tone="danger">
          <p className="text-sm text-err">{error}</p>
        </Card>
      )}

      <section>
        <div className="mb-3 flex items-center justify-between">
          <SectionLabel>{`задачи · ${todos.length}`}</SectionLabel>
          <Button variant="ghost" onClick={load} disabled={loading}>
            {loading ? 'загрузка…' : 'обновить'}
          </Button>
        </div>

        {loading ? (
          <div className="space-y-2">
            <Skeleton variant="line" />
            <Skeleton variant="line" />
          </div>
        ) : todos.length === 0 ? (
          <EmptyState title="Нет задач." hint="Добавьте первую выше." />
        ) : (
          <ul className="space-y-2">
            {todos.map((t) => {
              const badge = recurringBadge(t);
              const dim = t.status !== 'pending';
              const status = t.status === 'done' ? 'ok' : t.status === 'dismissed' ? 'off' : 'warn';
              return (
                <li
                  key={t.id}
                  className="flex items-start gap-3 rounded-md border border-line bg-surface p-3 text-sm"
                >
                  <StatusDot status={status} label={todoStatusLabel(t.status)} />
                  <div className="min-w-0 flex-1">
                    <div className={`break-words ${dim ? 'text-dim line-through' : 'text-ink'}`}>{t.text}</div>
                    {badge && <div className="mt-0.5 font-mono text-xs text-dim">{badge}</div>}
                  </div>
                  <div className="flex shrink-0 gap-1">
                    <Button size="sm" square variant="ghost" title="Выполнить" aria-label={`Выполнить: ${t.text}`} onClick={() => void act(t.id, 'complete')}>
                      <IconCheck />
                    </Button>
                    <Button size="sm" square variant="ghost" title="Отменить" aria-label={`Отменить: ${t.text}`} onClick={() => void act(t.id, 'dismiss')}>
                      <IconX />
                    </Button>
                    <Button size="sm" square variant="danger" title="Удалить" aria-label={`Удалить: ${t.text}`} onClick={() => void act(t.id, 'delete')}>
                      <IconTrash />
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
