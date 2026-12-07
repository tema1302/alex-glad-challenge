// Тесты храмового поста: cleanPostPlain (убирает/сохраняет/не добавляет),
// validateChurchPost (фикстуры §8), pickBlessing (окно 14/LRU/ties/seed),
// seedFromKey и verdict-хелперы. Без сети/БД.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  churchValidationVerdict,
  cleanPostPlain,
  isWarnedChurchVerdict,
  pickBlessing,
  seedFromKey,
  validateChurchPost,
} from './churchPost.js';

const CHANNEL = 'Невский храм на Доваторцев';
// Синтетический список для тестов ротации (реальные 14 пинованы в I1).
const BLESSINGS: readonly string[] = Array.from({ length: 14 }, (_, i) => `Напутствие номер ${i + 1}!`);

function postWithFinale(id: number, finale: string, body = 'Тело поста.'): { id: number; content: string } {
  return { id, content: `Заголовок\n\n${body}\n\n${finale}` };
}

// --- cleanPostPlain ---

test('cleanPostPlain: убирает code-fence-обёртки и преамбулы', () => {
  assert.equal(cleanPostPlain('```\nЗаголовок\nТело\n```'), 'Заголовок\nТело');
  assert.equal(cleanPostPlain('```text\nЗаголовок\nТело\n```'), 'Заголовок\nТело');
  assert.equal(cleanPostPlain('Вот пост: Заголовок\nТело'), 'Заголовок\nТело');
  assert.equal(cleanPostPlain('Готово: Заголовок'), 'Заголовок');
  assert.equal(cleanPostPlain('Пост готов Заголовок'), 'Заголовок');
  assert.equal(cleanPostPlain('```\nВот пост: Заголовок\n```'), 'Заголовок');
});

test('cleanPostPlain: убирает inline-markdown и эмодзи', () => {
  assert.equal(cleanPostPlain('**bold** __x__ *i* _u_ `code`'), 'bold x i u code');
  assert.equal(cleanPostPlain('# Заголовок\n## Подзаголовок'), 'Заголовок\nПодзаголовок');
  assert.equal(cleanPostPlain('Текст 🙏 ещё ✨ конец'), 'Текст ещё конец');
  assert.equal(cleanPostPlain('Семья 👨‍👩‍👧 вместе'), 'Семья вместе'); // ZWJ-последовательность
  assert.equal(cleanPostPlain('Флаг 🇷🇺 здесь'), 'Флаг здесь'); // regional indicators
  assert.equal(cleanPostPlain('Цифра 1️⃣ осталась'), 'Цифра 1 осталась'); // keycap: цифра не эмодзи
});

test('cleanPostPlain: сохраняет переносы/ёлочки/тире/восклицания и ничего не добавляет', () => {
  const src = '«Праздник, который не заканчивается» — день!\n\nВторая строка. С Богом!';
  assert.equal(cleanPostPlain(src), src);
  assert.equal(cleanPostPlain('Заголовок'), 'Заголовок');
  assert.ok(!cleanPostPlain('Заголовок').startsWith(CHANNEL), 'шапка канала не добавляется');
  assert.equal(cleanPostPlain('  Заголовок\nТело  '), 'Заголовок\nТело');
});

// --- validateChurchPost ---

const VALID_POST = `Праздник, который не заканчивается

Сегодня мы стояли плечом к плечу. Короткая притча о живом огоньке веры.
Спасибо всем, кто пришёл на Литургию в 8:00.

Пусть Господь хранит вас и ваших близких!`;
const BLESSING = 'Пусть Господь хранит вас и ваших близких!';

test('validateChurchPost: валидный пост', () => {
  const res = validateChurchPost(VALID_POST, { blessing: BLESSING, channel: CHANNEL });
  assert.deepEqual(res, { ok: true, violations: [] });
});

test('validateChurchPost: приветствие первой строкой (case-insensitive)', () => {
  const res = validateChurchPost(`Дорогие братья и сёстры!\n\nТело.\n\n${BLESSING}`, {
    blessing: BLESSING,
    channel: CHANNEL,
  });
  assert.ok(res.violations.includes('header-greeting'));
  const upper = validateChurchPost(`ДОРОГИЕ БРАТЬЯ И СЁСТРЫ\n\nТело.\n\n${BLESSING}`, {
    blessing: BLESSING,
    channel: CHANNEL,
  });
  assert.ok(upper.violations.includes('header-greeting'));
});

test('validateChurchPost: шапка канала первой строкой', () => {
  const res = validateChurchPost(`${CHANNEL}: Заголовок\n\nТело.\n\n${BLESSING}`, {
    blessing: BLESSING,
    channel: CHANNEL,
  });
  assert.ok(res.violations.includes('header-channel'));
});

test('validateChurchPost: заголовок >120 символов', () => {
  const res = validateChurchPost(`${'Я'.repeat(121)}\n\nТело.\n\n${BLESSING}`, {
    blessing: BLESSING,
    channel: CHANNEL,
  });
  assert.ok(res.violations.includes('header-long'));
  const ok120 = validateChurchPost(`${'Я'.repeat(120)}\n\nТело.\n\n${BLESSING}`, {
    blessing: BLESSING,
    channel: CHANNEL,
  });
  assert.ok(!ok120.violations.includes('header-long'));
});

test('validateChurchPost: эмодзи и markdown — второй эшелон', () => {
  const emoji = validateChurchPost(`Заголовок\n\nТело 🙏\n\n${BLESSING}`, {
    blessing: BLESSING,
    channel: CHANNEL,
  });
  assert.ok(emoji.violations.includes('emoji'));
  const md = validateChurchPost(`Заголовок\n\n**Тело**\n\n${BLESSING}`, {
    blessing: BLESSING,
    channel: CHANNEL,
  });
  assert.ok(md.violations.includes('markdown'));
});

test('validateChurchPost: >4096 → too-long, молча не обрезает', () => {
  const long = `Заголовок\n\n${'а'.repeat(4100)}\n\n${BLESSING}`;
  const res = validateChurchPost(long, { blessing: BLESSING, channel: CHANNEL });
  assert.ok(res.violations.includes('too-long'));
  assert.ok(!res.violations.includes('header-long'), 'заголовок короткий — только too-long');
});

test('validateChurchPost: чужой/отсутствующий финал → finale-mismatch', () => {
  const wrong = validateChurchPost(`Заголовок\n\nТело.\n\nС праздником!`, {
    blessing: BLESSING,
    channel: CHANNEL,
  });
  assert.ok(wrong.violations.includes('finale-mismatch'));
  const missing = validateChurchPost('Заголовок\n\nТело без финала.', {
    blessing: BLESSING,
    channel: CHANNEL,
  });
  assert.ok(missing.violations.includes('finale-mismatch'));
  // Финал сравнивается с ВЫБРАННЫМ сервером напутствием, не со всем списком.
  const other = validateChurchPost(`Заголовок\n\nТело.\n\n${BLESSINGS[0]}`, {
    blessing: BLESSING,
    channel: CHANNEL,
  });
  assert.ok(other.violations.includes('finale-mismatch'));
});

test('validateChurchPost: нормализация whitespace в финале; порядок кодов детерминирован', () => {
  const spaced = validateChurchPost(`Заголовок\n\nТело.\n\nПусть  Господь хранит вас\nи ваших близких!`, {
    blessing: BLESSING,
    channel: CHANNEL,
  });
  assert.deepEqual(spaced, { ok: true, violations: [] });
  const multi = validateChurchPost(`Дорогие братья и сёстры 🙏\n\nТело.\n\nЧужой финал.`, {
    blessing: BLESSING,
    channel: CHANNEL,
  });
  assert.deepEqual(multi.violations, ['header-greeting', 'emoji', 'finale-mismatch']);
});

// --- pickBlessing ---

test('pickBlessing: детерминизм от seed; другой seed → другой выбор', () => {
  const a = pickBlessing([], BLESSINGS, 42);
  const b = pickBlessing([], BLESSINGS, 42);
  assert.equal(a, b);
  const c = pickBlessing([], BLESSINGS, 43);
  assert.notEqual(a, c, 'при 14 кандидатах seeds 42/43 дают разный выбор');
  assert.ok(BLESSINGS.includes(a));
});

test('pickBlessing: исключает использованные финалы (полные тексты, не 220-срезы)', () => {
  const recent = BLESSINGS.slice(0, 8).map((b, i) => postWithFinale(i + 1, b, 'а'.repeat(600)));
  for (const seed of [1, 7, 42, 100]) {
    const chosen = pickBlessing(recent, BLESSINGS, seed);
    assert.ok(!BLESSINGS.slice(0, 8).includes(chosen), 'финалы последних 8 исключены');
    assert.ok(BLESSINGS.slice(8).includes(chosen));
  }
});

test('pickBlessing: окно сканирования ровно 14 (15-й пост не учитывается)', () => {
  // id 1 (вне окна) использует BLESSINGS[0]; ids 2..15 — остальные 13 + повтор.
  const recent = [postWithFinale(1, BLESSINGS[0])];
  for (let id = 2; id <= 15; id++) {
    recent.push(postWithFinale(id, BLESSINGS[1 + ((id - 2) % 13)]));
  }
  const chosen = pickBlessing(recent, BLESSINGS, 42);
  assert.equal(chosen, BLESSINGS[0], 'единственный кандидат — финал поста вне окна 14');
});

test('pickBlessing: сортировка id DESC при ties created_at (вход не отсортирован)', () => {
  const ordered = BLESSINGS.map((b, i) => postWithFinale(i + 1, b));
  const shuffled = [...ordered].reverse();
  assert.equal(pickBlessing(shuffled, BLESSINGS, 42), pickBlessing(ordered, BLESSINGS, 42));
});

test('pickBlessing: исчерпание всех 14 в окне → LRU (наименьший id последнего появления)', () => {
  const recent = BLESSINGS.map((b, i) => postWithFinale(i + 1, b));
  // Все 14 использованы; последнее появление BLESSINGS[0] — id 1 (самый давний).
  assert.equal(pickBlessing(recent, BLESSINGS, 42), BLESSINGS[0]);
  assert.equal(pickBlessing([...recent].reverse(), BLESSINGS, 7), BLESSINGS[0]);
  // Сдвиг: BLESSINGS[0] теперь в id 15, BLESSINGS[1] — самый давний (id 2).
  const shifted = [postWithFinale(15, BLESSINGS[0])];
  for (let id = 2; id <= 14; id++) {
    shifted.push(postWithFinale(id, BLESSINGS[id - 1]));
  }
  assert.equal(pickBlessing(shifted, BLESSINGS, 42), BLESSINGS[1]);
});

test('pickBlessing: при нескольких совпадениях используется самое длинное', () => {
  const short = 'Мира!';
  const long = 'С Богом! Мира!';
  const recent = [postWithFinale(1, long)];
  assert.equal(pickBlessing(recent, [short, long], 42), short);
});

test('pickBlessing: нормализация whitespace финалов', () => {
  const recent = [{ id: 1, content: 'Заголовок\n\nТело.\n\nНапутствие  номер 1!' }];
  const chosen = pickBlessing(recent, BLESSINGS.slice(0, 2), 42);
  assert.equal(chosen, BLESSINGS[1]);
});

test('pickBlessing: пустой список напутствий → RangeError', () => {
  assert.throws(() => pickBlessing([], [], 42), RangeError);
});

// --- seedFromKey / verdict ---

test('seedFromKey: детерминированный числовой хеш, разные ключи → разные seed', () => {
  const a = seedFromKey('1:5:2026-12-12:10:00');
  assert.equal(a, seedFromKey('1:5:2026-12-12:10:00'));
  assert.ok(Number.isInteger(a) && a >= 0);
  assert.notEqual(a, seedFromKey('1:5:2026-12-13:10:00'));
  assert.notEqual(a, seedFromKey('manual:5:1765000000000'));
});

test('verdict: church-validation warning блокирует, чужие/битые — нет', () => {
  assert.equal(isWarnedChurchVerdict(churchValidationVerdict(['finale-mismatch'])), true);
  assert.equal(isWarnedChurchVerdict(churchValidationVerdict([])), false);
  assert.equal(isWarnedChurchVerdict('{"kind":"factcheck","status":"warning"}'), false);
  assert.equal(isWarnedChurchVerdict('{битый json'), false);
  assert.equal(isWarnedChurchVerdict(null), false);
  const parsed: unknown = JSON.parse(churchValidationVerdict(['emoji', 'too-long']));
  assert.deepEqual(parsed, {
    kind: 'church-validation',
    status: 'warning',
    violations: ['emoji', 'too-long'],
  });
});
