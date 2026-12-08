// DTO недельного расписания блога (#357): client-safe, без импортов core/server.
// Форма повторяет ответ /api/blogs/[slug]/schedule (GET/POST/PATCH/PUT).
export type SchedulePresetKey = 'temple-saturday' | 'temple-sunday';

export interface ScheduleTaskBaseDto {
  readonly id: number;
  readonly title: string;
  readonly instructions: string;
  readonly model: string | null;
  readonly presetKey: SchedulePresetKey | null;
  readonly dayOfWeek: number;
  readonly timeLocal: string;
  readonly timezone: string;
  readonly topic: string;
  readonly variants: number;
  /** null = наследовать automation_rules.auto_publish. */
  readonly autoPublish: boolean | null;
  readonly enabled: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ScheduleTaskDto extends ScheduleTaskBaseDto {
  /** human | short | reflection; null = автоматический порядок. */
  readonly angle: string | null;
}

// Единственный runtime-экспорт: чистая проверка id из параметра роута
// (`[id]` / `[id]/run`); клиентского графа не касается.
export function parseScheduleId(raw: string): number | null {
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : null;
}
