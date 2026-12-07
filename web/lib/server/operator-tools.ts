// Инструменты чат-оператора (plan-01 §5.5): фиксированный литеральный allowlist 9,
// per-tool zod (схемы в lib/shared/operator), slug→blog через getBlogDb.
// executeOperatorCall синхронный (вызывается под withDb) и бросает типизированно;
// callTool-обёртка оператора (operator-service) сама НЕ бросает — ошибки → строка
// «Ошибка: …». НЕТ инструментов publish/telegram/sql/file/http/shell/model_call.
import 'server-only';
import { createHash } from 'node:crypto';
import { z } from 'zod';

import {
  assembleSchedulePrompt,
  createChurchCalendarLookup,
  loadChurchCalendar,
  ChurchCalendarError,
  nextOccurrenceLocalDate,
  ScheduleNotFoundError,
  DEFAULT_TIMEZONE,
  type BlogScheduleRow,
  type BlogRow,
  type McpHttpTool,
} from './challenge';
import { getBlogDb } from './db';
import { getBlogScheduleStore } from './blog-schedule-service';
import { getModelAllowlist } from './env';
import {
  OPERATOR_TOOL_NAMES,
  blogsListArgsSchema,
  scheduleListArgsSchema,
  scheduleGetArgsSchema,
  scheduleCreateArgsSchema,
  scheduleUpdateArgsSchema,
  scheduleDeleteArgsSchema,
  scheduleSetEnabledArgsSchema,
  scheduleRunNowArgsSchema,
  schedulePreviewArgsSchema,
  type BlogsListArgs,
  type ScheduleListArgs,
  type ScheduleGetArgs,
  type ScheduleCreateArgs,
  type ScheduleUpdateArgs,
  type ScheduleUpdatePatch,
  type ScheduleDeleteArgs,
  type ScheduleSetEnabledArgs,
  type ScheduleRunNowArgs,
  type SchedulePreviewArgs,
  type OperatorToolName,
  type OperatorTaskDto,
  type OperatorPendingDiff,
} from '../shared/operator';

/** Спецификации для system-промпта runToolLoop (форма McpHttpTool). */
export const OPERATOR_TOOL_SPECS: readonly McpHttpTool[] = [
  { name: 'blogs_list', description: 'Список блогов', inputSchema: { type: 'object', properties: {} } },
  { name: 'schedule_list', description: 'Задачи расписания блога (кратко)', inputSchema: { type: 'object', properties: { slug: { type: 'string' } } } },
  { name: 'schedule_get', description: 'Задача расписания целиком (включая инструкции)', inputSchema: { type: 'object', properties: { slug: { type: 'string' }, id: { type: 'number' } } } },
  { name: 'schedule_create', description: 'Создать задачу расписания (autoPublish:true — только с подтверждением пользователя)', inputSchema: { type: 'object', properties: { slug: { type: 'string' }, title: { type: 'string' }, instructions: { type: 'string' }, dayOfWeek: { type: 'number' }, timeLocal: { type: 'string' }, timezone: { type: 'string' }, model: { type: 'string' }, variants: { type: 'number' }, enabled: { type: 'boolean' }, autoPublish: { type: 'boolean' } } } },
  { name: 'schedule_update', description: 'Изменить задачу расписания (patch); awaitInstructions:true — запросить новые инструкции у пользователя', inputSchema: { type: 'object', properties: { slug: { type: 'string' }, id: { type: 'number' }, patch: { type: 'object' }, awaitInstructions: { type: 'boolean' } } } },
  { name: 'schedule_delete', description: 'Удалить задачу (только с подтверждением пользователя)', inputSchema: { type: 'object', properties: { slug: { type: 'string' }, id: { type: 'number' } } } },
  { name: 'schedule_set_enabled', description: 'Включить/выключить задачу (выключение — с подтверждением)', inputSchema: { type: 'object', properties: { slug: { type: 'string' }, id: { type: 'number' }, enabled: { type: 'boolean' } } } },
  { name: 'schedule_run_now', description: 'Manual-прогон задачи, всегда черновик (только с подтверждением)', inputSchema: { type: 'object', properties: { slug: { type: 'string' }, id: { type: 'number' } } } },
  { name: 'schedule_preview', description: 'Промпт задачи без LLM + статус календаря', inputSchema: { type: 'object', properties: { slug: { type: 'string' }, id: { type: 'number' } } } },
];

/** Разобранный вызов: дискриминированный union — аргументы типизированы per-tool. */
export type ParsedOperatorCall =
  | { tool: 'blogs_list'; args: BlogsListArgs }
  | { tool: 'schedule_list'; args: ScheduleListArgs }
  | { tool: 'schedule_get'; args: ScheduleGetArgs }
  | { tool: 'schedule_create'; args: ScheduleCreateArgs }
  | { tool: 'schedule_update'; args: ScheduleUpdateArgs }
  | { tool: 'schedule_delete'; args: ScheduleDeleteArgs }
  | { tool: 'schedule_set_enabled'; args: ScheduleSetEnabledArgs }
  | { tool: 'schedule_run_now'; args: ScheduleRunNowArgs }
  | { tool: 'schedule_preview'; args: SchedulePreviewArgs };

function parseArgs<S extends z.ZodTypeAny>(schema: S, raw: Record<string, unknown>): z.infer<S> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(parsed.error.issues[0]?.message ?? 'невалидные аргументы инструмента');
  }
  return parsed.data;
}

/** Allowlist + per-tool zod. Бросает Error с коротким сообщением (→ error-RESULT). */
export function parseOperatorCall(name: string, raw: Record<string, unknown>): ParsedOperatorCall {
  switch (name) {
    case 'blogs_list': return { tool: name, args: parseArgs(blogsListArgsSchema, raw) };
    case 'schedule_list': return { tool: name, args: parseArgs(scheduleListArgsSchema, raw) };
    case 'schedule_get': return { tool: name, args: parseArgs(scheduleGetArgsSchema, raw) };
    case 'schedule_create': return { tool: name, args: parseArgs(scheduleCreateArgsSchema, raw) };
    case 'schedule_update': return { tool: name, args: parseArgs(scheduleUpdateArgsSchema, raw) };
    case 'schedule_delete': return { tool: name, args: parseArgs(scheduleDeleteArgsSchema, raw) };
    case 'schedule_set_enabled': return { tool: name, args: parseArgs(scheduleSetEnabledArgsSchema, raw) };
    case 'schedule_run_now': return { tool: name, args: parseArgs(scheduleRunNowArgsSchema, raw) };
    case 'schedule_preview': return { tool: name, args: parseArgs(schedulePreviewArgsSchema, raw) };
    default:
      throw new Error(`инструмент "${name}" не существует. Доступны: ${OPERATOR_TOOL_NAMES.join(', ')}.`);
  }
}

/** Destructive → confirm-token независимо от источника CALL (§5.5 + SEC-1). */
export function requiresConfirmation(call: ParsedOperatorCall): boolean {
  switch (call.tool) {
    case 'schedule_delete':
    case 'schedule_run_now':
      return true;
    case 'schedule_create':
      // SEC-1: любое взведение автопубликации оператором — через подтверждение.
      // Null-наследование (autoPublish=null/absent) — без confirm (решение §11).
      return call.args.autoPublish === true;
    case 'schedule_set_enabled':
      return call.args.enabled === false;
    case 'schedule_update':
      return call.args.patch.enabled === false || call.args.patch.autoPublish === true;
    default:
      return false;
  }
}

/** create без instructions / update с явным awaitInstructions=true → awaiting_instructions (§5.2, уточнение W2). */
export function requiresInstructions(call: ParsedOperatorCall): boolean {
  if (call.tool === 'schedule_create') return call.args.instructions === undefined;
  if (call.tool === 'schedule_update') {
    return call.args.awaitInstructions === true && call.args.patch.instructions === undefined;
  }
  return false;
}

/** Write-мутации аудируются; read — нет (§5.4). */
export function isWriteOperatorTool(tool: OperatorToolName): boolean {
  return (
    tool === 'schedule_create' ||
    tool === 'schedule_update' ||
    tool === 'schedule_set_enabled' ||
    tool === 'schedule_delete' ||
    tool === 'schedule_run_now'
  );
}

/** Цель confirm-действия: slug + id; id=null для create (задача ещё не существует, SEC-1). */
export function confirmationTarget(call: ParsedOperatorCall): { slug: string; id: number | null } | null {
  switch (call.tool) {
    case 'schedule_create':
      return call.args.autoPublish === true ? { slug: call.args.slug, id: null } : null;
    case 'schedule_delete':
    case 'schedule_update':
    case 'schedule_set_enabled':
    case 'schedule_run_now':
      return { slug: call.args.slug, id: call.args.id };
    default:
      return null;
  }
}

function instructionsMeta(text: string): { instructionsLen: number; instructionsSha256: string } {
  return {
    instructionsLen: text.length,
    instructionsSha256: createHash('sha256').update(text, 'utf8').digest('hex'),
  };
}

/** args_redacted (§5.4): текст инструкций заменяется на {instructionsLen, instructionsSha256}. */
export function redactArgs(call: ParsedOperatorCall): Record<string, unknown> {
  const args: Record<string, unknown> = { ...call.args };
  if (call.tool === 'schedule_create' && typeof args['instructions'] === 'string') {
    args['instructions'] = instructionsMeta(args['instructions']);
  }
  if (call.tool === 'schedule_update') {
    const patch = args['patch'];
    // Граница JSON-объекта: runtime-проверка формы выше, ниже — только известные ключи.
    if (typeof patch === 'object' && patch !== null && !Array.isArray(patch)) {
      const patchRec = patch as Record<string, unknown>;
      if (typeof patchRec['instructions'] === 'string') {
        args['patch'] = { ...patchRec, instructions: instructionsMeta(patchRec['instructions']) };
      }
    }
  }
  return args;
}

// preset_key в БД — string|null; наружу только литеральный набор (runtime-сужение).
function toPresetKey(v: string | null): 'temple-saturday' | 'temple-sunday' | null {
  return v === 'temple-saturday' || v === 'temple-sunday' ? v : null;
}

/** DTO задачи (§3.3) для diff-карточки и schedule_get. */
export function toOperatorTaskDto(row: BlogScheduleRow): OperatorTaskDto {
  return {
    id: row.id,
    title: row.title,
    instructions: row.instructions,
    model: row.model,
    presetKey: toPresetKey(row.preset_key),
    dayOfWeek: row.day_of_week,
    timeLocal: row.time_local,
    timezone: row.timezone,
    topic: row.topic,
    variants: row.variants,
    enabled: row.enabled === 1,
    autoPublish: row.auto_publish === null ? null : row.auto_publish === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Проекция «станет» для update: tri-state absent→preserve / null→clear / value→apply. */
function projectUpdate(row: BlogScheduleRow, patch: ScheduleUpdatePatch): BlogScheduleRow {
  return {
    ...row,
    day_of_week: patch.dayOfWeek ?? row.day_of_week,
    time_local: patch.timeLocal ?? row.time_local,
    timezone: patch.timezone ?? row.timezone,
    title: patch.title !== undefined ? (patch.title ?? '') : row.title,
    instructions: patch.instructions !== undefined ? (patch.instructions ?? '') : row.instructions,
    model: patch.model !== undefined ? patch.model : row.model,
    variants: patch.variants ?? row.variants,
    enabled: patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : row.enabled,
    auto_publish:
      patch.autoPublish !== undefined
        ? patch.autoPublish === null
          ? null
          : patch.autoPublish
            ? 1
            : 0
        : row.auto_publish,
  };
}

/** Diff «было→станет» для pending-карточки (§5.1). */
export function projectDiff(call: ParsedOperatorCall, row: BlogScheduleRow | null): OperatorPendingDiff {
  const before = row ? toOperatorTaskDto(row) : null;
  switch (call.tool) {
    case 'schedule_create': {
      // SEC-1: проекция создаваемой задачи; id присвоится при исполнении (placeholder 0).
      const a = call.args;
      const projected: BlogScheduleRow = {
        id: 0,
        blog_id: row?.blog_id ?? 0,
        day_of_week: a.dayOfWeek,
        time_local: a.timeLocal,
        timezone: a.timezone ?? DEFAULT_TIMEZONE,
        topic: '',
        variants: a.variants ?? 1,
        enabled: a.enabled === false ? 0 : 1,
        title: a.title,
        instructions: a.instructions ?? '',
        model: a.model ?? null,
        preset_key: null,
        auto_publish: a.autoPublish === undefined ? null : a.autoPublish ? 1 : 0,
        created_at: '',
        updated_at: '',
      };
      return { before: null, after: toOperatorTaskDto(projected), note: 'Задача будет создана; id присвоится при исполнении' };
    }
    case 'schedule_delete':
      return { before, after: null };
    case 'schedule_set_enabled':
      return { before, after: row ? toOperatorTaskDto({ ...row, enabled: call.args.enabled ? 1 : 0 }) : null };
    case 'schedule_update':
      return { before, after: row ? toOperatorTaskDto(projectUpdate(row, call.args.patch)) : null };
    case 'schedule_run_now':
      return { before, after: before, note: 'Manual-прогон: всегда черновик, публикация запрещена' };
    default:
      return { before, after: before };
  }
}

function resolveBlog(slug: string): BlogRow {
  const blog = getBlogDb().getBlogBySlug(slug);
  if (!blog) throw new ScheduleNotFoundError(`Блог «${slug}» не найден`);
  return blog;
}

function requireRow(blogId: number, id: number): BlogScheduleRow {
  const row = getBlogScheduleStore().getSchedule(blogId, id);
  if (!row) throw new ScheduleNotFoundError(`Задача расписания ${id} не найдена`);
  return row;
}

/** Membership в allowlist — на сервере (схемы проверяют только формат, §5.5). */
function assertModelAllowed(model: string | null | undefined): void {
  if (typeof model === 'string' && !getModelAllowlist().includes(model)) {
    throw new Error(`Модель «${model}» не в allowlist`);
  }
}

/** Календарь для preview: fail-closed загрузка → null (assemble покажет статус, не упадёт). */
function resolvePreviewCalendar(): ReturnType<typeof createChurchCalendarLookup> | null {
  try {
    return createChurchCalendarLookup(loadChurchCalendar());
  } catch (e) {
    if (e instanceof ChurchCalendarError) return null;
    throw e;
  }
}

/**
 * Исполнить read/write инструмент (синхронно, под withDb). Destructive сюда не
 * попадают — сервис создаёт pending. Бросает типизированно; обёртка ловит.
 */
export function executeOperatorCall(call: ParsedOperatorCall): string {
  switch (call.tool) {
    case 'blogs_list': {
      const blogs = getBlogDb().listBlogs();
      return JSON.stringify(
        blogs.map((b) => ({ id: b.id, slug: b.slug, name: b.name, archived: b.archived_at !== null })),
      );
    }
    case 'schedule_list': {
      const blog = resolveBlog(call.args.slug);
      const rows = getBlogScheduleStore().list(blog.id);
      return JSON.stringify(
        rows.map((r) => ({
          id: r.id,
          title: r.title,
          dayOfWeek: r.day_of_week,
          timeLocal: r.time_local,
          timezone: r.timezone,
          enabled: r.enabled === 1,
          autoPublish: r.auto_publish === null ? null : r.auto_publish === 1,
          model: r.model,
          presetKey: toPresetKey(r.preset_key),
          instructionsLen: r.instructions.length,
        })),
      );
    }
    case 'schedule_get': {
      const blog = resolveBlog(call.args.slug);
      return JSON.stringify(toOperatorTaskDto(requireRow(blog.id, call.args.id)));
    }
    case 'schedule_create': {
      const blog = resolveBlog(call.args.slug);
      const a = call.args;
      // Защита инварианта SEC-1: создание с автопубликацией — только confirm-путьём.
      if (a.autoPublish === true) {
        throw new Error('Создание с автопубликацией выполняется только через подтверждение пользователя');
      }
      assertModelAllowed(a.model);
      const row = getBlogScheduleStore().createSchedule(blog.id, {
        title: a.title,
        instructions: a.instructions,
        dayOfWeek: a.dayOfWeek,
        timeLocal: a.timeLocal,
        timezone: a.timezone,
        model: a.model,
        variants: a.variants,
        enabled: a.enabled,
        autoPublish: a.autoPublish,
      });
      return `created id=${row.id}`;
    }
    case 'schedule_update': {
      const blog = resolveBlog(call.args.slug);
      assertModelAllowed(call.args.patch.model);
      const row = getBlogScheduleStore().updateSchedule(blog.id, call.args.id, call.args.patch);
      if (!row) throw new ScheduleNotFoundError(`Задача расписания ${call.args.id} не найдена`);
      return `updated id=${call.args.id}`;
    }
    case 'schedule_set_enabled': {
      const blog = resolveBlog(call.args.slug);
      const row = getBlogScheduleStore().updateSchedule(blog.id, call.args.id, {
        enabled: call.args.enabled,
      });
      if (!row) throw new ScheduleNotFoundError(`Задача расписания ${call.args.id} не найдена`);
      return `updated id=${call.args.id} enabled=${call.args.enabled}`;
    }
    case 'schedule_delete':
    case 'schedule_run_now':
      // Защита инварианта: destructive исполняется только confirm-путьом (§5.3).
      throw new Error('Разрушающее действие выполняется только через подтверждение пользователя');
    case 'schedule_preview': {
      const blog = resolveBlog(call.args.slug);
      const row = requireRow(blog.id, call.args.id);
      const localDate = nextOccurrenceLocalDate(row, new Date());
      const assembled = assembleSchedulePrompt(
        getBlogDb(),
        blog,
        row,
        { localDate, seedKey: `preview:${row.id}:${localDate}` },
        resolvePreviewCalendar(),
        'preview',
      );
      return (
        `calendarStatus=${assembled.calendarStatus}; renderMode=${assembled.renderMode}\n\n` +
        `=== SYSTEM ===\n${assembled.system}\n\n=== USER ===\n${assembled.user}`
      );
    }
  }
}
