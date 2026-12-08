// Unit: server-маппер blog_schedules → ScheduleTaskDto (#357). Прямая проверка
// 15 полей и граничных значений; БД/сервисы не участвуют (чистая функция).
import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

// Баррель — граница: маппер использует только core-конвертер auto_publish.
vi.mock('../../lib/server/challenge', () => ({
  // -1 → null (inherit), 0 → false, 1 → true — контракт core.
  autoPublishFromColumn: (v: number): boolean | null =>
    v === 1 ? true : v === 0 ? false : null,
}));

import { toPresetKey, toScheduleTaskDto } from '../../lib/server/blog-schedule-dto';
import type { BlogScheduleRow } from '../../lib/server/challenge';
import { parseScheduleId } from '../../lib/shared/schedule';

const ROW: BlogScheduleRow = {
  id: 3,
  blog_id: 7,
  day_of_week: 6,
  time_local: '10:00',
  timezone: 'Europe/Moscow',
  topic: 'Субботняя заметка',
  title: 'Субботний пост',
  instructions: 'Пиши дословно.',
  model: 'cloud:deepseek-chat',
  preset_key: 'temple-saturday',
  variants: 2,
  auto_publish: 0,
  angle: 'short',
  enabled: 1,
  created_at: '2026-10-01 10:00:00',
  updated_at: '2026-10-02 11:00:00',
};

describe('toScheduleTaskDto', () => {
  it('мапит все 15 полей DTO', () => {
    const dto = toScheduleTaskDto(ROW);
    expect(Object.keys(dto)).toHaveLength(15);
    expect(dto).toEqual({
      id: 3,
      title: 'Субботний пост',
      instructions: 'Пиши дословно.',
      model: 'cloud:deepseek-chat',
      presetKey: 'temple-saturday',
      dayOfWeek: 6,
      timeLocal: '10:00',
      timezone: 'Europe/Moscow',
      topic: 'Субботняя заметка',
      variants: 2,
      autoPublish: false,
      angle: 'short',
      enabled: true,
      createdAt: '2026-10-01 10:00:00',
      updatedAt: '2026-10-02 11:00:00',
    });
  });

  it('auto_publish -1/0/1 → null/false/true', () => {
    expect(toScheduleTaskDto({ ...ROW, auto_publish: -1 }).autoPublish).toBeNull();
    expect(toScheduleTaskDto({ ...ROW, auto_publish: 0 }).autoPublish).toBe(false);
    expect(toScheduleTaskDto({ ...ROW, auto_publish: 1 }).autoPublish).toBe(true);
  });

  it('preset_key custom/null → null, известные пресеты сохраняются', () => {
    expect(toScheduleTaskDto({ ...ROW, preset_key: 'custom' }).presetKey).toBeNull();
    expect(toScheduleTaskDto({ ...ROW, preset_key: null }).presetKey).toBeNull();
    expect(toScheduleTaskDto({ ...ROW, preset_key: 'temple-sunday' }).presetKey).toBe(
      'temple-sunday',
    );
    expect(toPresetKey('unknown')).toBeNull();
  });

  it('angle null остаётся null; model null остаётся null; enabled 0 → false', () => {
    const dto = toScheduleTaskDto({ ...ROW, angle: null, model: null, enabled: 0 });
    expect(dto.angle).toBeNull();
    expect(dto.model).toBeNull();
    expect(dto.enabled).toBe(false);
  });
});

describe('parseScheduleId', () => {
  it('целые положительные принимаются, остальное → null', () => {
    expect(parseScheduleId('3')).toBe(3);
    expect(parseScheduleId(' 42 ')).toBe(42);
    for (const raw of ['0', '-1', '1.5', 'abc', '', 'NaN', 'Infinity']) {
      expect(parseScheduleId(raw)).toBeNull();
    }
  });
});
