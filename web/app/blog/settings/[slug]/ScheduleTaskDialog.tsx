// Модалка «Изменить задачу по расписанию» (мастер-план §6.7): title (50),
// instructions (8000), model select из /api/models (null = «По умолчанию»),
// еженедельные день/время + collapsible «Дополнительно» (timezone, variants,
// enabled, autoPublish). Сохранение: POST create / PATCH по id (не PUT).
// presetKey read-only (server-managed) — не редактируется и не отправляется;
// у храмового пресета variants зафиксирован 1 (verbatim, ротация углов не
// применяется — R13). Угол подачи в v2-модалке отложен (issue), не редактируется.
// Ошибки — inline в модалке (400/404/409/503 из {error}), не toast-only.
'use client';

import { useEffect, useState } from 'react';

import { Badge } from '../../../components/ui/Badge';
import { Button } from '../../../components/ui/Button';
import { Dialog } from '../../../components/ui/Dialog';
import { Field, INPUT_CLASS } from '../../../components/ui/Field';
import { Textarea } from '../../../components/ui/Textarea';

// TaskDto GET /api/blogs/[slug]/schedule (план-01 §3.3; route-типы не экспортируются).
export interface ScheduleTask {
  id: number;
  title: string;
  instructions: string;
  model: string | null;
  presetKey: 'temple-saturday' | 'temple-sunday' | null;
  dayOfWeek: number; // 0=Sunday .. 6=Saturday
  timeLocal: string; // HH:MM
  timezone: string; // IANA
  topic: string; // legacy-поле, в модалке не редактируется
  variants: number; // 1..3
  enabled: boolean;
  autoPublish: boolean | null; // null = наследовать правило блога
  createdAt: string;
  updatedAt: string;
}

const TITLE_MAX = 50;
const INSTRUCTIONS_MAX = 8000;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

// Порядок как в legacy-редакторе BlogDetail (Пн..Вс); значения 0=Вс..6=Сб.
const DAY_OPTIONS = [
  { value: 1, label: 'Понедельник' },
  { value: 2, label: 'Вторник' },
  { value: 3, label: 'Среда' },
  { value: 4, label: 'Четверг' },
  { value: 5, label: 'Пятница' },
  { value: 6, label: 'Суббота' },
  { value: 0, label: 'Воскресенье' },
];

function errorOf(json: unknown, fallback: string): string {
  if (json && typeof json === 'object' && 'error' in json && typeof json.error === 'string') {
    return json.error;
  }
  return fallback;
}

export function ScheduleTaskDialog({
  open,
  task,
  slug,
  onClose,
  onSaved,
}: {
  open: boolean;
  /** null → создание (POST), задача → редактирование (PATCH по id). */
  task: ScheduleTask | null;
  slug: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [title, setTitle] = useState('');
  const [instructions, setInstructions] = useState('');
  const [model, setModel] = useState(''); // '' = null («По умолчанию»)
  const [dayOfWeek, setDayOfWeek] = useState(6);
  const [timeLocal, setTimeLocal] = useState('10:00');
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [timezone, setTimezone] = useState('Europe/Moscow');
  const [variants, setVariants] = useState(1);
  const [enabled, setEnabled] = useState(true);
  const [autoPublish, setAutoPublish] = useState(''); // '' = null, '0' = false, '1' = true
  const [models, setModels] = useState<string[]>([]);
  const [defaultLabel, setDefaultLabel] = useState<string | null>(null);
  const [modelsError, setModelsError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Инициализация полей при каждом открытии + allowlist моделей (только имена).
  useEffect(() => {
    if (!open) return;
    setTitle(task?.title ?? '');
    setInstructions(task?.instructions ?? '');
    setModel(task?.model ?? '');
    setDayOfWeek(task?.dayOfWeek ?? 6);
    setTimeLocal(task?.timeLocal ?? '10:00');
    setTimezone(task?.timezone ?? 'Europe/Moscow');
    // R13: preset — verbatim-режим, вариантов всегда 1; сервер (seed) держит то же.
    setVariants(task?.presetKey ? 1 : task?.variants ?? 1);
    setEnabled(task?.enabled ?? true);
    setAutoPublish(task ? (task.autoPublish === null ? '' : task.autoPublish ? '1' : '0') : '');
    setAdvancedOpen(false);
    setError(null);
    setModelsError(null);
    let cancelled = false;
    void (async () => {
      const resp = await fetch('/api/models', { cache: 'no-store' }).catch(() => null);
      if (cancelled) return;
      if (!resp || !resp.ok) {
        setModelsError('Не удалось загрузить список моделей — доступен только дефолт.');
        return;
      }
      const data = (await resp.json().catch(() => ({}))) as {
        models?: string[];
        defaultLabel?: string | null;
      };
      if (cancelled) return;
      setModels(Array.isArray(data.models) ? data.models : []);
      setDefaultLabel(typeof data.defaultLabel === 'string' ? data.defaultLabel : null);
    })();
    return () => {
      cancelled = true;
    };
  }, [open, task]);

  const requestClose = (): void => {
    if (!saving) onClose();
  };

  const submit = async (): Promise<void> => {
    if (saving) return;
    const cleanTitle = title.trim();
    if (!cleanTitle) {
      setError('Название обязательно');
      return;
    }
    if (cleanTitle.length > TITLE_MAX) {
      setError(`Название: до ${TITLE_MAX} символов`);
      return;
    }
    if (instructions.length > INSTRUCTIONS_MAX) {
      setError(`Инструкции: до ${INSTRUCTIONS_MAX} символов`);
      return;
    }
    if (!TIME_RE.test(timeLocal)) {
      setError('Время: строго HH:MM');
      return;
    }
    const cleanTimezone = timezone.trim();
    if (!cleanTimezone) {
      setError('Таймзона: IANA-имя, например Europe/Moscow');
      return;
    }

    // presetKey/topic/id не отправляются: presetKey — server-managed, topic —
    // legacy-поле (PATCH absent → без изменений). У пресета variants фиксирован 1.
    const body = {
      title: cleanTitle,
      instructions,
      dayOfWeek,
      timeLocal,
      timezone: cleanTimezone,
      model: model === '' ? null : model,
      variants: isPreset ? 1 : variants,
      enabled,
      autoPublish: autoPublish === '' ? null : autoPublish === '1',
    };
    setSaving(true);
    setError(null);
    try {
      const url = task
        ? `/api/blogs/${encodeURIComponent(slug)}/schedule/${task.id}`
        : `/api/blogs/${encodeURIComponent(slug)}/schedule`;
      const resp = await fetch(url, {
        method: task ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = (await resp.json().catch(() => ({}))) as { error?: string };
      if (!resp.ok) {
        // 400/404/409/503 — человекочитаемое {error} сервера inline в модалке.
        setError(resp.status === 404 ? 'Задача не найдена — обновите страницу' : errorOf(data, `HTTP ${resp.status}`));
        return;
      }
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Не удалось сохранить задачу');
    } finally {
      setSaving(false);
    }
  };

  const isPreset = task?.presetKey != null;
  const defaultOptionLabel = defaultLabel ? `По умолчанию (${defaultLabel})` : 'По умолчанию';
  // Текущая модель задачи могла выпасть из allowlist — показываем её, чтобы
  // select не сбрасывал значение молча (сервер всё равно проверит membership).
  const modelOptions = task?.model && !models.includes(task.model) ? [task.model, ...models] : models;

  return (
    <Dialog
      open={open}
      onClose={requestClose}
      title={task ? 'Изменить задачу по расписанию' : 'Новая задача по расписанию'}
      footer={
        <>
          <Button variant="ghost" onClick={requestClose} disabled={saving}>
            Отмена
          </Button>
          <Button variant="primary" onClick={() => void submit()} loading={saving} disabled={saving}>
            Готово
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        {isPreset ? (
          <div className="space-y-1">
            <Badge tone="accent">храмовый пресет</Badge>
            <p className="text-xs leading-relaxed text-dim">
              Инструкции выполняются дословно (verbatim), без шапки канала и угла подачи;
              вариантов всегда 1 — пресет задан сервером.
            </p>
          </div>
        ) : null}
        <div>
          <Field id="schedule-task-title" label="Название задачи">
            <input
              className={`${INPUT_CLASS} w-full`}
              value={title}
              maxLength={TITLE_MAX}
              onChange={(e) => setTitle(e.target.value)}
              disabled={saving}
            />
          </Field>
          <div className={`mt-1 text-right font-mono text-[11px] tabular-nums ${title.length > TITLE_MAX ? 'text-err' : 'text-dim'}`}>
            {title.length} / {TITLE_MAX}
          </div>
        </div>
        <Field
          id="schedule-task-instructions"
          label="Инструкции"
          hint="Выполняются дословно при генерации поста. Пусто — без дополнительных инструкций."
        >
          <Textarea value={instructions} onValueChange={setInstructions} max={INSTRUCTIONS_MAX} rows={10} disabled={saving} />
        </Field>
        <Field id="schedule-task-model" label="Модель" hint={modelsError ?? undefined}>
          <select className={`${INPUT_CLASS} w-full`} value={model} onChange={(e) => setModel(e.target.value)} disabled={saving}>
            <option value="">{defaultOptionLabel}</option>
            {modelOptions.map((m) => (
              <option key={m} value={m}>
                {m}
                {!models.includes(m) ? ' — нет в allowlist' : ''}
              </option>
            ))}
          </select>
        </Field>
        <div className="space-y-1.5">
          <span className="block font-sans text-xs font-medium text-dim">Условие запуска</span>
          <div className="flex flex-wrap items-end gap-3">
            <Badge tone="dim">Еженедельно</Badge>
            <Field id="schedule-task-day" label="День недели">
              <select className={INPUT_CLASS} value={dayOfWeek} onChange={(e) => setDayOfWeek(Number(e.target.value))} disabled={saving}>
                {DAY_OPTIONS.map((d) => (
                  <option key={d.value} value={d.value}>{d.label}</option>
                ))}
              </select>
            </Field>
            <Field id="schedule-task-time" label="Время">
              <input type="time" className={INPUT_CLASS} value={timeLocal} onChange={(e) => setTimeLocal(e.target.value)} disabled={saving} />
            </Field>
          </div>
        </div>
        <div>
          <button
            type="button"
            aria-expanded={advancedOpen}
            onClick={() => setAdvancedOpen((v) => !v)}
            className="text-xs text-accent hover:underline"
          >
            Дополнительно <span aria-hidden="true">{advancedOpen ? '▴' : '▾'}</span>
          </button>
          {advancedOpen ? (
            <div className="mt-2 space-y-3 rounded-md border border-line bg-surface-2 p-3">
              <Field id="schedule-task-timezone" label="Таймзона (IANA)" hint="Например Europe/Moscow.">
                <input
                  className={`${INPUT_CLASS} w-full`}
                  value={timezone}
                  maxLength={64}
                  onChange={(e) => setTimezone(e.target.value)}
                  disabled={saving}
                />
              </Field>
              <Field
                id="schedule-task-variants"
                label="Вариантов поста"
                hint={isPreset ? 'Храмовый пресет: всегда 1 вариант (verbatim).' : undefined}
              >
                <select
                  className={INPUT_CLASS}
                  value={isPreset ? 1 : variants}
                  onChange={(e) => setVariants(Number(e.target.value))}
                  disabled={saving || isPreset}
                >
                  <option value={1}>1</option>
                  <option value={2}>2</option>
                  <option value={3}>3</option>
                </select>
              </Field>
              <Field id="schedule-task-enabled" label="Задача включена">
                <input
                  type="checkbox"
                  checked={enabled}
                  onChange={(e) => setEnabled(e.target.checked)}
                  className="accent-accent"
                  disabled={saving}
                />
              </Field>
              <Field
                id="schedule-task-autopublish"
                label="Автопубликация"
                hint="«Наследовать» — решение правила блога (/automation). Черновик с предупреждением валидатора не публикуется никогда."
              >
                <select className={INPUT_CLASS} value={autoPublish} onChange={(e) => setAutoPublish(e.target.value)} disabled={saving}>
                  <option value="">Наследовать правило блога</option>
                  <option value="0">Нет — только черновик</option>
                  <option value="1">Да — публиковать в канал</option>
                </select>
              </Field>
            </div>
          ) : null}
        </div>
        {error ? (
          <p role="alert" className="text-xs text-err">
            {error}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}
