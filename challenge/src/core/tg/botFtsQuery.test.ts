import test from 'node:test';
import assert from 'node:assert/strict';
import { tokenizeTheme, buildFtsQuery, scoreQuote, themeFromReplyText } from './botFtsQuery.js';

test('tokenizeTheme: нормализация, стоп-слова, дедуп', () => {
  const tokens = tokenizeTheme('Парковка у ТТК и про парковку, не это');
  assert.deepEqual(tokens, ['парковка', 'ттк', 'парковку']); // «про» — стоп-слово (предлог)
});

test('buildFtsQuery: префикс + стем + вариант с ё', () => {
  const q = buildFtsQuery('судейство Челси');
  assert.ok(q.includes('судейство*'), 'оригинал');
  assert.ok(q.includes('судейств*'), 'стем без падежного суффикса');
  assert.ok(q.includes('челси*'), 'оригинал');
  assert.ok(q.includes('челс*'), 'стем');
  const yo = buildFtsQuery('ёлка');
  assert.ok(yo.includes('елка*') && yo.includes('ёлка*'), 'обе формы ё/е');
});

test('buildFtsQuery: падежи и короткие значимые токены не теряются', () => {
  const q = buildFtsQuery('парковки');
  assert.ok(q.includes('парковки*'));
  assert.ok(q.includes('парковк*'), '«парковки» находит «парковка»');
  assert.ok(buildFtsQuery('ИИ').includes('ии*'), 'двухбуквенный токен остаётся');
  assert.ok(buildFtsQuery('3:0').includes('"3 0"'), 'счёт — фразой');
});

test('buildFtsQuery: пусто/стоп-слова → пустая строка', () => {
  assert.equal(buildFtsQuery(''), '');
  assert.equal(buildFtsQuery('и на не что'), '');
});

test('buildFtsQuery: кап на число исходных токенов', () => {
  const q = buildFtsQuery('арбуз груша слива яблоко банан апельсин манго', 3);
  assert.ok(q.includes('арбуз*') && q.includes('груша*') && q.includes('слива*'));
  assert.ok(!q.includes('яблоко*'), 'седьмой/четвёртый токен отрезан');
});

test('themeFromReplyText: 3–5 значимых слов реплики', () => {
  const theme = themeFromReplyText('Это что за парковка у ТТК, вы видели? И вообще это не так', 4);
  assert.equal(theme, 'парковка ттк видели', 'дискурсивные «это/вообще/что» не в теме');
});

test('scoreQuote: реакции и свежесть детерминированы', () => {
  const now = Date.parse('2026-09-24T00:00:00Z');
  const fresh = scoreQuote(10, '2026-09-01T00:00:00Z', now);
  const old = scoreQuote(10, '2022-01-01T00:00:00Z', now);
  const hyped = scoreQuote(50, '2022-01-01T00:00:00Z', now);
  assert.ok(fresh > old, 'свежая цитата бустится');
  assert.ok(hyped > fresh, 'реакции перевешивают свежесть');
  assert.equal(scoreQuote(5, 'мусорная дата', now), 5, 'битая дата → без буста, реакции остаются');
});
