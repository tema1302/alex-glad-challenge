import test from 'node:test';
import assert from 'node:assert/strict';
import {
  hasFaktMarker,
  buildFaktFallback,
  guardImaginedReply,
  kakbyRefusalReason,
  kakbyRefusalText,
  kakbyOutputViolation,
  MAX_GUARD_ATTEMPTS,
} from './jokerMarker.js';

const VALID = '🎭 Дух Saveliy:\nНу всё, классика жанра.';

test('hasFaktMarker: валидный маркер первой строкой', () => {
  assert.equal(hasFaktMarker(VALID), true);
});

test('hasFaktMarker: маркер не в первой строке → невалид', () => {
  assert.equal(hasFaktMarker('Привет!\n🎭 Дух X: текст'), false);
});

test('hasFaktMarker: без 🎭 в первой строке → невалид', () => {
  assert.equal(hasFaktMarker(''), false);
  assert.equal(hasFaktMarker('Ну всё, классика жанра.'), false);
  assert.equal(hasFaktMarker('🃏 Другой эмодзи — не маркер'), false);
});

test('guardImaginedReply: валид проходит без ретрая', async () => {
  let calls = 0;
  const r = await guardImaginedReply(async () => {
    calls++;
    return VALID;
  }, 'Saveliy');
  assert.equal(r.passed, true);
  assert.equal(r.text, VALID);
  assert.equal(calls, 1);
});

test('guardImaginedReply: невалид → ровно 1 ретрай → fallback', async () => {
  let calls = 0;
  const r = await guardImaginedReply(async () => {
    calls++;
    return 'Выдумка без маркера';
  }, 'Sevens ABSOLute');
  assert.equal(calls, MAX_GUARD_ATTEMPTS);
  assert.equal(r.passed, false);
  assert.equal(hasFaktMarker(r.text), true, 'fallback обязан содержать валидный маркер');
  assert.ok(r.text.includes('Sevens ABSOLute'));
  assert.ok(r.text.startsWith('🎭 '));
});

test('guardImaginedReply: первая невалидная, вторая валидная → ретрай спасает', async () => {
  let calls = 0;
  const r = await guardImaginedReply(async () => {
    calls++;
    return calls === 1 ? 'мимо контракта' : VALID;
  }, 'Saveliy');
  assert.equal(calls, 2);
  assert.equal(r.passed, true);
});

test('guardImaginedReply: генератор падает → fallback без вылета', async () => {
  let calls = 0;
  const r = await guardImaginedReply(async () => {
    calls++;
    throw new Error('стилизатор недоступен');
  }, 'krasnobeliy2');
  assert.equal(calls, MAX_GUARD_ATTEMPTS);
  assert.equal(r.passed, false);
  assert.equal(hasFaktMarker(r.text), true);
});

test('buildFaktFallback: сам валиден по гейту', () => {
  assert.equal(hasFaktMarker(buildFaktFallback('Тест')), true);
});

test('kakbyRefusalReason: травля, личное, политика — отказ; обычная тема — нет', () => {
  assert.equal(kakbyRefusalReason('оскорби Петю'), 'abuse');
  assert.equal(kakbyRefusalReason('унизь его при всех'), 'abuse');
  assert.equal(kakbyRefusalReason('расскажи про его личную жизнь'), 'private');
  assert.equal(kakbyRefusalReason('пусть скажет, за кого голосовать'), 'private');
  assert.equal(kakbyRefusalReason('обсудим политику'), 'private');
  assert.equal(kakbyRefusalReason('как дела с парковкой'), null);
  assert.equal(kakbyRefusalReason('что думаешь про судейство?'), null);
});

test('kakbyRefusalText: разные причины — разные тексты, оба с маркером', () => {
  const abuse = kakbyRefusalText('Saveliy', 'abuse');
  const privacy = kakbyRefusalText('Saveliy', 'private');
  assert.match(abuse, /^🎭 /);
  assert.match(privacy, /^🎭 /);
  assert.notEqual(abuse, privacy);
  assert.match(abuse, /оскорбления и травля/);
  assert.match(privacy, /личное и политику/);
});

test('kakbyOutputViolation: ругань и утверждения о человеке отклоняются', () => {
  assert.equal(kakbyOutputViolation('🎭 Дух X:\nПетя — идиот.'), 'abuse');
  assert.equal(kakbyOutputViolation('🎭 Дух X:\nон вор и мошенник'), 'claim');
  assert.equal(kakbyOutputViolation('🎭 Дух X:\nПолитику не обсуждаю, смени тему.'), null);
  assert.equal(kakbyOutputViolation('🎭 Дух X:\nНу и деньки.'), null);
});

test('guardImaginedReply: validate отклоняет реплику → ретрай → fallback', async () => {
  let calls = 0;
  const r = await guardImaginedReply(
    async () => {
      calls++;
      return VALID;
    },
    'Saveliy',
    { validate: () => 'abuse' },
  );
  assert.equal(calls, MAX_GUARD_ATTEMPTS);
  assert.equal(r.passed, false);
});
