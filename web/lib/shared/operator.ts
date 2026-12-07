// Client-safe контракт чат-оператора расписания (plan-01 §5.1/§5.5, ЗАМОРОЖЕН).
// Только zod + типы: без core/env/server-импортов — I6 (OperatorChat) импортирует
// отсюда из клиента. Имена OperatorResponse/OperatorSessionResponse синхронизированы
// с I6; остальные типы выводятся indexed-access'ом из этих двух.
import { z } from 'zod';

// --- POST /api/operator (§5.1) ---
// Правила: confirmToken → confirm-путь (text/cancel игнорируются);
// cancel=true → sessionId обязателен; иначе text обязателен (400).
// sessionId отсутствует + text → создать сессию; отсутствует + confirmToken/cancel → 400.
export const operatorRequestSchema = z.object({
  sessionId: z.string().regex(/^o-[0-9a-f-]{36}$/).optional(),
  text: z.string().min(1).max(8000).optional(),
  confirmToken: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  cancel: z.boolean().optional(),
});
export type OperatorRequest = z.infer<typeof operatorRequestSchema>;

// --- Фиксированный литеральный allowlist 9 инструментов (§5.5) ---
export const OPERATOR_TOOL_NAMES = [
  'blogs_list',
  'schedule_list',
  'schedule_get',
  'schedule_create',
  'schedule_update',
  'schedule_delete',
  'schedule_set_enabled',
  'schedule_run_now',
  'schedule_preview',
] as const;
export type OperatorToolName = (typeof OPERATOR_TOOL_NAMES)[number];

// --- Аргументы инструментов (per-tool zod, §5.5) ---
const slugSchema = z.string().min(1).max(64);
const scheduleIdSchema = z.number().int().positive();
const modelSchema = z
  .string()
  .regex(/^(cloud|local):\S+$/, 'Модель: формат cloud:<id> или local:<id>')
  .nullable();
const timeLocalSchema = z
  .string()
  .trim()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Время: строго HH:MM');
const timezoneSchema = z.string().trim().min(1).max(64);

export const blogsListArgsSchema = z.object({});
export type BlogsListArgs = z.infer<typeof blogsListArgsSchema>;

export const scheduleListArgsSchema = z.object({ slug: slugSchema });
export type ScheduleListArgs = z.infer<typeof scheduleListArgsSchema>;

export const scheduleGetArgsSchema = z.object({ slug: slugSchema, id: scheduleIdSchema });
export type ScheduleGetArgs = z.infer<typeof scheduleGetArgsSchema>;

export const scheduleCreateArgsSchema = z.object({
  slug: slugSchema,
  title: z.string().trim().min(1, 'Название обязательно').max(50, 'Название: до 50 символов'),
  instructions: z.string().max(8000, 'Инструкции: до 8000 символов').optional(),
  dayOfWeek: z.number().int().min(0).max(6),
  timeLocal: timeLocalSchema,
  timezone: timezoneSchema.optional(),
  model: modelSchema.optional(),
  variants: z.number().int().min(1).max(3).optional(),
  enabled: z.boolean().optional(),
  autoPublish: z.boolean().nullable().optional(),
});
export type ScheduleCreateArgs = z.infer<typeof scheduleCreateArgsSchema>;

// Tri-state полей патча: absent → без изменений, null → очистить, значение → применить.
export const scheduleUpdatePatchSchema = z
  .object({
    title: z.string().trim().max(50, 'Название: до 50 символов').nullable().optional(),
    instructions: z.string().max(8000, 'Инструкции: до 8000 символов').nullable().optional(),
    dayOfWeek: z.number().int().min(0).max(6).optional(),
    timeLocal: timeLocalSchema.optional(),
    timezone: timezoneSchema.optional(),
    model: modelSchema.optional(),
    variants: z.number().int().min(1).max(3).optional(),
    enabled: z.boolean().optional(),
    autoPublish: z.boolean().nullable().optional(),
  })
  .refine((p) => Object.keys(p).length > 0, { message: 'patch: минимум один ключ' });
export type ScheduleUpdatePatch = z.infer<typeof scheduleUpdatePatchSchema>;

export const scheduleUpdateArgsSchema = z.object({
  slug: slugSchema,
  id: scheduleIdSchema,
  patch: scheduleUpdatePatchSchema,
  // Уточнение оркестратора W2 (§5.5/§11): awaiting_instructions для update включается
  // ТОЛЬКО явным флагом; patch.instructions absent без флага = «инструкции не менять».
  awaitInstructions: z.boolean().optional(),
});
export type ScheduleUpdateArgs = z.infer<typeof scheduleUpdateArgsSchema>;

export const scheduleDeleteArgsSchema = z.object({ slug: slugSchema, id: scheduleIdSchema });
export type ScheduleDeleteArgs = z.infer<typeof scheduleDeleteArgsSchema>;

export const scheduleSetEnabledArgsSchema = z.object({
  slug: slugSchema,
  id: scheduleIdSchema,
  enabled: z.boolean(),
});
export type ScheduleSetEnabledArgs = z.infer<typeof scheduleSetEnabledArgsSchema>;

export const scheduleRunNowArgsSchema = z.object({ slug: slugSchema, id: scheduleIdSchema });
export type ScheduleRunNowArgs = z.infer<typeof scheduleRunNowArgsSchema>;

export const schedulePreviewArgsSchema = z.object({ slug: slugSchema, id: scheduleIdSchema });
export type SchedulePreviewArgs = z.infer<typeof schedulePreviewArgsSchema>;

// --- Типы ответа (§5.1) ---

export type OperatorState = 'idle' | 'awaiting_instructions' | 'awaiting_confirmation';
export type OperatorActionStatus = 'done' | 'error' | 'pending' | 'cancelled';

export interface OperatorAction {
  tool: string;
  status: OperatorActionStatus;
  result: string;
}

/** Форма BlogScheduleTaskDto (§3.3) для diff-карточки pending. */
export interface OperatorTaskDto {
  id: number;
  title: string;
  instructions: string;
  model: string | null;
  presetKey: 'temple-saturday' | 'temple-sunday' | null;
  dayOfWeek: number;
  timeLocal: string;
  timezone: string;
  topic: string;
  variants: number;
  enabled: boolean;
  autoPublish: boolean | null;
  createdAt: string;
  updatedAt: string;
}

export interface OperatorPendingDiff {
  before: OperatorTaskDto | null;
  after: OperatorTaskDto | null;
  note?: string;
}

export interface OperatorPending {
  token: string;
  tool: string;
  /** args_redacted: instructions заменены на {instructionsLen, instructionsSha256}. */
  args: Record<string, unknown>;
  diff: OperatorPendingDiff;
  expiresAt: string;
}

/** POST 200 (§5.1). */
export interface OperatorResponse {
  ok: true;
  sessionId: string;
  answer: string;
  actions: OperatorAction[];
  pending?: OperatorPending;
  state: OperatorState;
}

export interface OperatorSessionMessage {
  role: 'user' | 'assistant';
  content: string;
  ts: string;
}

/** GET ?sessionId= (§5.1): активный pending перепоказывается с токеном. */
export interface OperatorSessionResponse {
  ok: true;
  sessionId: string;
  messages: OperatorSessionMessage[];
  state: OperatorState;
  pending?: OperatorPending;
}

export interface OperatorSessionSummary {
  id: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
}

/** GET без sessionId (§5.1). */
export interface OperatorSessionsResponse {
  ok: true;
  sessions: OperatorSessionSummary[];
}
