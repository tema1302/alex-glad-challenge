// Тесты чистой сборки промпта: PINNED-порядок блоков (snapshot), verbatim без
// шапки/угла/подписи, recentExcerpt head+tail, nextOccurrenceLocalDate.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildSchedulePrompt,
  nextOccurrenceLocalDate,
  recentExcerpt,
  type SchedulePromptInput,
} from './schedulePrompt.js';

const FULL_INPUT: SchedulePromptInput = {
  renderMode: 'verbatim',
  basePrompt: 'БАЗОВЫЙ ПРОМПТ',
  channel: 'Невский храм на Доваторцев',
  signature: '',
  taboos: 'без мата, без политики',
  language: 'русский',
  contextPrompt: 'КОНТЕКСТНЫЕ ФАКТЫ',
  angleInstruction: null,
  instructions: 'ИНСТРУКЦИИ ЗАДАЧИ ТЕКСТ',
  calendarBlock: '=== ЦЕРКОВНЫЙ КАЛЕНДАРЬ НА 2026-12-12 (суббота) ===\nПраздник/память: Тест',
  blessing: 'Пусть Господь хранит вас и ваших близких!',
  recentExcerpts: ['ПЕРВЫЙ ПОСТ', 'ВТОРОЙ ПОСТ'],
  topic: 'ТЕМА ДНЯ',
};

test('buildSchedulePrompt: PINNED-порядок блоков system (snapshot)', () => {
  const { system, user } = buildSchedulePrompt(FULL_INPUT);
  const iBase = system.indexOf('БАЗОВЫЙ ПРОМПТ');
  const iTaboo = system.indexOf('- Табу: без мата, без политики.');
  const iContext = system.indexOf('=== КОНТЕКСТ БЛОГА (постоянные факты и тон) ===');
  const iInstr = system.indexOf('=== ИНСТРУКЦИИ ЗАДАЧИ (выполнять дословно) ===');
  const iInstrEnd = system.indexOf('=== КОНЕЦ ИНСТРУКЦИЙ ===');
  const iCal = system.indexOf('=== ЦЕРКОВНЫЙ КАЛЕНДАРЬ НА 2026-12-12 (суббота) ===');
  const iBless = system.indexOf('=== НАПУТСТВИЕ (заверши пост ровно этой фразой) ===');
  const iRecent = system.indexOf('=== ПОСЛЕДНИЕ ПОСТЫ (не повторяй притчи, зачины и финалы) ===');
  for (const idx of [iBase, iTaboo, iContext, iInstr, iInstrEnd, iCal, iBless, iRecent]) {
    assert.ok(idx >= 0, 'все блоки присутствуют');
  }
  assert.ok(iBase < iTaboo, 'base первый');
  assert.ok(iTaboo < iContext, 'табу/язык до контекста');
  assert.ok(iContext < iInstr, 'контекст до инструкций');
  assert.ok(iInstr < iInstrEnd && iInstrEnd < iCal, 'инструкции до календаря');
  assert.ok(iCal < iBless, 'календарь до напутствия (override ПОСЛЕ инструкций)');
  assert.ok(iBless < iRecent, 'напутствие до recent');
  assert.ok(system.endsWith('1. ПЕРВЫЙ ПОСТ\n2. ВТОРОЙ ПОСТ'), 'recent — в конце system');
  assert.match(
    system,
    /=== НАПУТСТВИЕ \(заверши пост ровно этой фразой\) ===\nПусть Господь хранит вас и ваших близких!\nСписок напутствий в инструкциях — справочный; выбор сделан сервером, используй только эту фразу\./,
  );
  assert.equal(user, '=== ТЕМА ===\nТЕМА ДНЯ\n\nНапиши пост. Выдай только готовый текст.');
});

test('buildSchedulePrompt: verbatim — без шапки/угла/подписи, табу/язык сохранены', () => {
  const { system } = buildSchedulePrompt({
    ...FULL_INPUT,
    signature: '@podpis',
    angleInstruction: 'Угол: тёплый человеческий.',
  });
  assert.ok(!system.includes('КАНАЛ (обязательно)'));
  assert.ok(!system.includes('Шапка поста'));
  assert.ok(!system.includes('Первый символ ответа'));
  assert.ok(!system.includes('Подпись в конце'));
  assert.ok(!system.includes('Угол:'));
  assert.ok(system.includes('- Табу: без мата, без политики.'));
  assert.ok(system.includes('- Язык: русский.'));
  assert.ok(system.includes('- Не выдумывай факты, цитаты, даты и имена, которых нет в теме/контексте.'));
});

test('buildSchedulePrompt: default — блок канала, подпись и угол присутствуют', () => {
  const { system } = buildSchedulePrompt({
    ...FULL_INPUT,
    renderMode: 'default',
    signature: '@lookatfacts',
    angleInstruction: 'Угол: короткий факт.',
    calendarBlock: null,
    blessing: null,
  });
  assert.ok(system.includes('КАНАЛ (обязательно):'));
  assert.ok(system.includes('- Шапка поста: «Невский храм на Доваторцев: » (без даты/времени). Первый символ ответа — «Н».'));
  assert.ok(system.includes('- Подпись в конце: @lookatfacts'));
  assert.ok(system.includes('Угол: короткий факт.'));
  assert.ok(!system.includes('=== ЦЕРКОВНЫЙ КАЛЕНДАРЬ'));
  assert.ok(!system.includes('=== НАПУТСТВИЕ'));
});

test('buildSchedulePrompt: пустые блоки опускаются (instructions/context/calendar/blessing/recent)', () => {
  const { system } = buildSchedulePrompt({
    ...FULL_INPUT,
    instructions: '',
    contextPrompt: null,
    calendarBlock: null,
    blessing: null,
    recentExcerpts: [],
  });
  assert.ok(!system.includes('ИНСТРУКЦИИ ЗАДАЧИ'));
  assert.ok(!system.includes('КОНТЕКСТ БЛОГА'));
  assert.ok(!system.includes('ЦЕРКОВНЫЙ КАЛЕНДАРЬ'));
  assert.ok(!system.includes('НАПУТСТВИЕ'));
  assert.ok(!system.includes('ПОСЛЕДНИЕ ПОСТЫ'));
  const whitespace = buildSchedulePrompt({ ...FULL_INPUT, instructions: '   \n  ' });
  assert.ok(!whitespace.system.includes('ИНСТРУКЦИИ ЗАДАЧИ'));
});

test('recentExcerpt: ≤440 целиком (collapse whitespace), >440 — head+tail', () => {
  assert.equal(recentExcerpt('  короткий   пост \n с переносом '), 'короткий пост с переносом');
  const exact = 'x'.repeat(440);
  assert.equal(recentExcerpt(exact), exact);
  const long = 'a'.repeat(300) + 'b'.repeat(300);
  assert.equal(recentExcerpt(long), `${'a'.repeat(220)} […] ${'b'.repeat(220)}`);
  const norm = recentExcerpt('первая  часть\n\nвторая   часть');
  assert.equal(norm, 'первая часть вторая часть');
});

test('nextOccurrenceLocalDate: сегодня если время не прошло, иначе ближайший будущий день', () => {
  // 2026-12-07T06:00:00Z = понедельник 09:00 Europe/Moscow.
  const now = new Date('2026-12-07T06:00:00Z');
  const task = { day_of_week: 1, time_local: '10:00', timezone: 'Europe/Moscow' };
  assert.equal(nextOccurrenceLocalDate(task, now), '2026-12-07');
  assert.equal(nextOccurrenceLocalDate({ ...task, time_local: '09:00' }, now), '2026-12-14');
  assert.equal(nextOccurrenceLocalDate({ ...task, time_local: '08:00' }, now), '2026-12-14');
  assert.equal(nextOccurrenceLocalDate({ ...task, day_of_week: 6 }, now), '2026-12-12');
  assert.equal(nextOccurrenceLocalDate({ ...task, day_of_week: 0 }, now), '2026-12-13');
});
