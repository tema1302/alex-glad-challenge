// Чистая сборка промпта schedule-задачи (§4.1 Plan-01, PINNED-порядок блоков).
// Без БД/сети/часов/рандома: раннер (run/runNow) и schedule_preview собирают
// один и тот же промпт на одних входах (snapshot-тест идентичности).
// Зависимости (base prompt, recent, blessing, календарь) резолвит
// assembleSchedulePrompt в blogScheduleRun.ts.

import type { BlogScheduleRow } from '../blogSchedule.js';
import { localClock } from '../blogSchedule.js';

export interface SchedulePromptInput {
  readonly renderMode: 'default' | 'verbatim'; // verbatim ⇔ preset_key != null
  readonly basePrompt: string;      // УЖЕ разрешённый resolveBlogAgentPrompt + applyPromptVars
  readonly channel: string;         // p?.канал ?? blog.name
  readonly signature: string;       // для храма '' (profile:null)
  readonly taboos: string;
  readonly language: string;
  readonly contextPrompt: string | null;
  readonly angleInstruction: string | null; // null в verbatim; иначе TOPIC_VARIANTS[variant]
  readonly instructions: string;    // '' → блок опускается
  readonly calendarBlock: string | null;    // formatChurchDayBlock(day) или preview-статус
  readonly blessing: string | null;
  readonly recentExcerpts: readonly string[]; // ≤8, head+tail
  readonly topic: string;           // title || topic || fallback
}

/**
 * Head+tail excerpt для anti-repeat (D11): norm = collapse whitespace;
 * при длине ≤440 — целиком, иначе первые 220 + ' […] ' + последние 220.
 */
export function recentExcerpt(content: string): string {
  const norm = content.replace(/\s+/g, ' ').trim();
  if (norm.length <= 440) return norm;
  return `${norm.slice(0, 220)} […] ${norm.slice(-220)}`;
}

/**
 * PINNED-порядок system: base → (default-only: канал + угол) → context →
 * инструкции → календарь → напутствие-override ПОСЛЕ инструкций → recent 8
 * head+tail в конце system. В verbatim шапки/угла/подписи нет; строки
 * «Табу / Язык / Не выдумывай факты» сохраняются в обоих режимах.
 */
export function buildSchedulePrompt(input: SchedulePromptInput): { system: string; user: string } {
  const blocks: string[] = [input.basePrompt];
  if (input.renderMode === 'default') {
    blocks.push(
      [
        'КАНАЛ (обязательно):',
        `- Шапка поста: «${input.channel}: » (без даты/времени). Первый символ ответа — «${input.channel[0]}».`,
        ...(input.signature ? [`- Подпись в конце: ${input.signature}`] : []),
        `- Табу: ${input.taboos}.`,
        `- Язык: ${input.language}.`,
        '- Не выдумывай факты, цитаты, даты и имена, которых нет в теме/контексте.',
      ].join('\n'),
    );
    if (input.angleInstruction) blocks.push(input.angleInstruction);
  } else {
    blocks.push(
      [
        `- Табу: ${input.taboos}.`,
        `- Язык: ${input.language}.`,
        '- Не выдумывай факты, цитаты, даты и имена, которых нет в теме/контексте.',
      ].join('\n'),
    );
  }
  if (input.contextPrompt) {
    blocks.push(`=== КОНТЕКСТ БЛОГА (постоянные факты и тон) ===\n${input.contextPrompt}`);
  }
  if (input.instructions.trim() !== '') {
    blocks.push(
      `=== ИНСТРУКЦИИ ЗАДАЧИ (выполнять дословно) ===\n${input.instructions}\n=== КОНЕЦ ИНСТРУКЦИЙ ===`,
    );
  }
  if (input.calendarBlock) blocks.push(input.calendarBlock);
  if (input.blessing != null) {
    blocks.push(
      `=== НАПУТСТВИЕ (заверши пост ровно этой фразой) ===\n${input.blessing}\n` +
        'Список напутствий в инструкциях — справочный; выбор сделан сервером, используй только эту фразу.',
    );
  }
  if (input.recentExcerpts.length > 0) {
    blocks.push(
      `=== ПОСЛЕДНИЕ ПОСТЫ (не повторяй притчи, зачины и финалы) ===\n${input.recentExcerpts
        .map((s, i) => `${i + 1}. ${s}`)
        .join('\n')}`,
    );
  }
  const system = blocks.join('\n\n');
  const user = `=== ТЕМА ===\n${input.topic}\n\nНапиши пост. Выдай только готовый текст.`;
  return { system, user };
}

/**
 * Ближайшая дата слота для preview: сегодня, если weekday совпал и локальное
 * время ещё не прошло; иначе ближайший будущий день (чистая арифметика дат).
 */
export function nextOccurrenceLocalDate(
  task: Pick<BlogScheduleRow, 'day_of_week' | 'time_local' | 'timezone'>,
  now: Date,
): string {
  const clock = localClock(now, task.timezone);
  const [h, m] = task.time_local.split(':').map(Number);
  const slotMinutes = h * 60 + m;
  let delta = (task.day_of_week - clock.weekday + 7) % 7;
  if (delta === 0 && clock.minutes >= slotMinutes) delta = 7;
  const [y, mo, d] = clock.date.split('-').map(Number);
  const t = new Date(Date.UTC(y, mo - 1, d, 12) + delta * 86_400_000);
  return t.toISOString().slice(0, 10);
}
