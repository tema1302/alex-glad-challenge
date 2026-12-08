// Чистый маппер строки blog_schedules → DTO расписания (#357).
// server-only и без БД/сервисов: только сериализация, второй chokepoint не создаёт.
import 'server-only';

import { autoPublishFromColumn, type BlogScheduleRow } from './challenge';
import type { SchedulePresetKey, ScheduleTaskDto } from '../shared/schedule';

// preset_key в БД — string|null; наружу только литеральный набор (runtime-сужение).
export function toPresetKey(v: string | null): SchedulePresetKey | null {
  return v === 'temple-saturday' || v === 'temple-sunday' ? v : null;
}

export function toScheduleTaskDto(r: BlogScheduleRow): ScheduleTaskDto {
  return {
    id: r.id,
    title: r.title,
    instructions: r.instructions,
    model: r.model,
    presetKey: toPresetKey(r.preset_key),
    dayOfWeek: r.day_of_week,
    timeLocal: r.time_local,
    timezone: r.timezone,
    topic: r.topic,
    variants: r.variants,
    autoPublish: autoPublishFromColumn(r.auto_publish),
    angle: r.angle ?? null,
    enabled: r.enabled === 1,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}
