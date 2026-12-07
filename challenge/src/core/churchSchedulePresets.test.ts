// Пины пресетов (plan-01 §3.5, AC1): дословность текстов Приложения A защищена
// длиной + sha256, без дублирования 2.7 КБ текста в тесте. Любое «улучшение»
// текста без решения владельца ломает пин — это намеренно.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import {
  TEMPLE_PRESETS,
  CHURCH_BLESSINGS,
  LEGACY_TEMPLE_TOPICS,
} from './churchSchedulePresets.js';

const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

test('churchSchedulePresets: слоты Сб6/Вс0 10:00 Europe/Moscow, variants=1, autoPublish=0', () => {
  assert.equal(TEMPLE_PRESETS.length, 2);
  const sat = TEMPLE_PRESETS.find((p) => p.key === 'temple-saturday');
  const sun = TEMPLE_PRESETS.find((p) => p.key === 'temple-sunday');
  assert.ok(sat);
  assert.ok(sun);
  assert.equal(sat.dayOfWeek, 6);
  assert.equal(sun.dayOfWeek, 0);
  for (const p of TEMPLE_PRESETS) {
    assert.equal(p.timeLocal, '10:00');
    assert.equal(p.timezone, 'Europe/Moscow');
    assert.equal(p.variants, 1);
    assert.equal(p.enabled, true);
    assert.equal(p.autoPublish, false, 'черновик: автопубликация выключена');
    assert.ok(p.title.length <= 50, 'title проходит лимит core');
    assert.ok(p.instructions.length <= 8000, 'instructions проходит лимит core');
    assert.ok(p.instructions.length > 0);
  }
});

test('churchSchedulePresets: verbatim-пины A.1/A.2 — titles 40/41, длины 2676/2733, sha256', () => {
  const sat = TEMPLE_PRESETS.find((p) => p.key === 'temple-saturday')!;
  const sun = TEMPLE_PRESETS.find((p) => p.key === 'temple-sunday')!;
  assert.equal(sat.title, 'Субботний пост для канала Невского храма');
  assert.equal(sat.title.length, 40);
  assert.equal(sun.title, 'Воскресный пост для канала Невского храма');
  assert.equal(sun.title.length, 41);

  assert.equal(sat.instructions.length, 2676);
  assert.equal(
    sha256(sat.instructions),
    '11edd1a230f577a3c6a4b7e3f61f0d3bc86b791c89b35f52d2c25025b4b6a080',
  );
  assert.equal(sun.instructions.length, 2733);
  assert.equal(
    sha256(sun.instructions),
    '2fb6aa3348ea09dd687cdfa7aca21ffd8041e769767b2a12a6a78670d089fb22',
  );
});

test('churchSchedulePresets: 14 уникальных напутствий, joined-пин A.3 (683 симв.)', () => {
  assert.equal(CHURCH_BLESSINGS.length, 14);
  assert.equal(new Set(CHURCH_BLESSINGS).size, 14, 'все напутствия уникальны');
  for (const b of CHURCH_BLESSINGS) {
    assert.ok(b.length > 0, 'непустое напутствие');
    assert.ok(!/^\d+\./.test(b), 'без нумерации');
  }
  const joined = CHURCH_BLESSINGS.join('\n');
  assert.equal(joined.length, 683);
  assert.equal(
    sha256(joined),
    '71dceaa4930023a843d65ee911887db214cf8285cfbd6bf546874432d2685f56',
  );
  // №3 — verbatim владельца («Хорошего вечера!» при выходе в 10:00 не «улучшать»).
  assert.ok(CHURCH_BLESSINGS[2].includes('Хорошего вечера!'));
});

test('churchSchedulePresets: legacy-topic строки дословно (matching seed v2)', () => {
  assert.equal(LEGACY_TEMPLE_TOPICS.saturday, 'Субботняя заметка: жизнь прихода, люди и события');
  assert.equal(
    LEGACY_TEMPLE_TOPICS.sunday,
    'Воскресная заметка: служба, Евангелие дня, мысли настоятеля',
  );
  for (const p of TEMPLE_PRESETS) {
    assert.equal(
      p.legacyTopic,
      p.key === 'temple-saturday' ? LEGACY_TEMPLE_TOPICS.saturday : LEGACY_TEMPLE_TOPICS.sunday,
    );
  }
});
