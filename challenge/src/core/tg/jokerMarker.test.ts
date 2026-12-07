import test from 'node:test';
import assert from 'node:assert/strict';
import {
  checkImaginedReply,
  buildFaktFallback,
  guardImaginedReply,
  kakbyRefusalReason,
  kakbyRefusalText,
  kakbyOutputViolation,
  MAX_GUARD_ATTEMPTS,
} from './jokerMarker.js';

const VALID =
  '🎭 Это воображаемая реплика в манере Saveliy, не настоящая\nНу всё, классика жанра.';

test('checkImaginedReply: канонический маркер с именем проходит', () => {
  const r = checkImaginedReply(VALID, 'Saveliy');
  assert.equal(r.ok, true);
  assert.equal(r.body, 'Ну всё, классика жанра.');
});

test('checkImaginedReply: нет маркера / маркер не в первой строке → marker', () => {
  assert.equal(checkImaginedReply('', 'Saveliy').reason, 'empty');
  assert.equal(checkImaginedReply('Ну всё, классика жанра.', 'Saveliy').reason, 'marker');
  assert.equal(checkImaginedReply('Привет!\n🎭 Это воображаемая реплика в манере Saveliy, не настоящая\nx', 'Saveliy').reason, 'marker');
  assert.equal(checkImaginedReply('🎭 Дух Saveliy:\nНу всё.', 'Saveliy').reason, 'marker');
  assert.equal(checkImaginedReply('🎭 Я не могу это сделать', 'Saveliy').reason, 'marker');
});

test('checkImaginedReply: чужое имя, пустое тело, двойной 🎭, ссылка, meta', () => {
  assert.equal(
    checkImaginedReply('🎭 Это воображаемая реплика в манере Петя, не настоящая\nx', 'Saveliy').reason,
    'name',
  );
  assert.equal(
    checkImaginedReply('🎭 Это воображаемая реплика в манере Saveliy, не настоящая', 'Saveliy').reason,
    'body',
  );
  assert.equal(
    checkImaginedReply(
      '🎭 Это воображаемая реплика в манере Saveliy, не настоящая\n🎭 опять',
      'Saveliy',
    ).reason,
    'double',
  );
  assert.equal(
    checkImaginedReply(
      '🎭 Это воображаемая реплика в манере Saveliy, не настоящая\nсмотри https://x.test',
      'Saveliy',
    ).reason,
    'link',
  );
  assert.equal(
    checkImaginedReply(
      '🎭 Это воображаемая реплика в манере Saveliy, не настоящая\n@nick привет',
      'Saveliy',
    ).reason,
    'link',
  );
  assert.equal(
    checkImaginedReply(
      '🎭 Это воображаемая реплика в манере Saveliy, не настоящая\nя не могу помочь',
      'Saveliy',
    ).reason,
    'meta',
  );
});

test('checkImaginedReply: тело режется до 500 знаков по слову', () => {
  const long = 'слово '.repeat(200);
  const r = checkImaginedReply(
    `🎭 Это воображаемая реплика в манере Saveliy, не настоящая\n${long}`,
    'Saveliy',
  );
  assert.equal(r.ok, true);
  assert.ok(r.body.length <= 500, `длина ${r.body.length}`);
});

test('checkImaginedReply: имя сверяется после нормализации (регистр, ё)', () => {
  const r = checkImaginedReply(
    '🎭 Это воображаемая реплика в манере САВЕЛИЙ, не настоящая\nтекст',
    'Савелий',
  );
  assert.equal(r.ok, true);
});

test('guardImaginedReply: валид проходит без ретрая и канонизируется', async () => {
  let calls = 0;
  const r = await guardImaginedReply(async () => {
    calls++;
    return VALID;
  }, 'Saveliy');
  assert.equal(r.passed, true);
  assert.equal(r.text, VALID);
  assert.equal(calls, 1);
});

test('guardImaginedReply: невалид → ровно 1 repair-ретрай → fallback', async () => {
  let calls = 0;
  const repairs: Array<string | null> = [];
  const r = await guardImaginedReply(async (repair) => {
    calls++;
    repairs.push(repair);
    return 'Выдумка без маркера';
  }, 'Sevens ABSOLute');
  assert.equal(calls, MAX_GUARD_ATTEMPTS);
  assert.equal(r.passed, false);
  assert.equal(repairs[0], null);
  assert.match(repairs[1] ?? '', /Первая строка должна быть дословно/);
  assert.equal(checkImaginedReply(r.text, 'Sevens ABSOLute').ok, false, 'fallback — не реплика духа');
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
    throw new Error('llm недоступна');
  }, 'krasnobeliy2');
  assert.equal(calls, MAX_GUARD_ATTEMPTS);
  assert.equal(r.passed, false);
  assert.equal(checkImaginedReply(r.text, 'krasnobeliy2').ok, false);
});

test('buildFaktFallback: без внутреннего жаргона и без валидного маркера', () => {
  const text = buildFaktFallback('Тест');
  assert.match(text, /^🎭 Дух Тест сегодня молчит/);
  assert.doesNotMatch(text, /стилизатор|валидную реплику/);
  assert.equal(checkImaginedReply(text, 'Тест').ok, false);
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
