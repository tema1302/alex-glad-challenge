// Unit: zod-схемы форм, задействованные в TG-постинге.
import { describe, expect, it } from 'vitest';
import {
  chatSendSchema,
  newsOptsSchema,
  NUMBER_FIELD_LIMITS,
  ragQuerySchema,
  scoutOptsSchema,
  styleSampleSchema,
  tgPublishSchema,
  todoAddSchema,
  TWEET_HANDLE_RE,
  inboundEventSchema,
} from '../../lib/shared/forms';

describe('tgPublishSchema', () => {
  it('пустой текст отклоняется', () => {
    const r = tgPublishSchema.safeParse({ text: '   ' });
    expect(r.success).toBe(false);
  });

  it('4096 символов проходит, 4097 — нет (Bot API limit)', () => {
    expect(tgPublishSchema.safeParse({ text: 'a'.repeat(4096) }).success).toBe(true);
    expect(tgPublishSchema.safeParse({ text: 'a'.repeat(4097) }).success).toBe(false);
  });

  it('parseMode принимает только HTML|none; отсутствие = дефолт HTML', () => {
    expect(tgPublishSchema.safeParse({ text: 'x', parseMode: 'none' }).success).toBe(true);
    expect(tgPublishSchema.safeParse({ text: 'x', parseMode: 'MARKDOWN' }).success).toBe(false);
    const parsed = tgPublishSchema.parse({ text: 'x' });
    expect(parsed.parseMode ?? 'HTML').toBe('HTML');
  });
});

describe('newsOptsSchema / scoutOptsSchema', () => {
  it('hours ограничены 1..168', () => {
    expect(newsOptsSchema.safeParse({ hours: 0 }).success).toBe(false);
    expect(newsOptsSchema.safeParse({ hours: 169 }).success).toBe(false);
    expect(newsOptsSchema.safeParse({ hours: 48 }).success).toBe(true);
  });

  it('scout topK 1..10, llm enum', () => {
    expect(scoutOptsSchema.safeParse({ topK: 11 }).success).toBe(false);
    expect(scoutOptsSchema.safeParse({ topK: 3, llm: 'cloud' }).success).toBe(true);
    expect(scoutOptsSchema.safeParse({ llm: 'gpt5' }).success).toBe(false);
  });

  it('topic: опционален, тримится, пустой/длинный отклоняются', () => {
    expect(newsOptsSchema.safeParse({ topic: '  Палмер и хет-трик ' }).success).toBe(true);
    expect(newsOptsSchema.parse({ topic: '  Палмер и хет-трик ' }).topic).toBe('Палмер и хет-трик');
    expect(newsOptsSchema.safeParse({ topic: '   ' }).success).toBe(false);
    expect(newsOptsSchema.safeParse({ topic: 'а'.repeat(201) }).success).toBe(false);
    expect(newsOptsSchema.safeParse({ topic: 'а'.repeat(200) }).success).toBe(true);
    expect(newsOptsSchema.safeParse({}).success).toBe(true);
  });

  // S4 number-draft: граница forIndex не была покрыта — coerce и min(0),
  // верха нет (индекс новости может быть любым неотрицательным).
  it('forIndex: coerce из строки, минимум 0, без верхней границы', () => {
    expect(newsOptsSchema.safeParse({ forIndex: '2' }).success).toBe(true);
    expect(newsOptsSchema.parse({ forIndex: '2' }).forIndex).toBe(2);
    expect(newsOptsSchema.safeParse({ forIndex: 0 }).success).toBe(true);
    expect(newsOptsSchema.safeParse({ forIndex: 1000 }).success).toBe(true);
    expect(newsOptsSchema.safeParse({ forIndex: -1 }).success).toBe(false);
    expect(newsOptsSchema.safeParse({ forIndex: 1.5 }).success).toBe(false);
  });
});

describe('scoutOptsSchema — X/Twitter', () => {
  it('TWEET_HANDLE_RE: 1..15 символов, латиница/цифры/_, без @', () => {
    expect(TWEET_HANDLE_RE.test('markrstats')).toBe(true);
    expect(TWEET_HANDLE_RE.test('a')).toBe(true);
    expect(TWEET_HANDLE_RE.test('a'.repeat(15))).toBe(true);
    expect(TWEET_HANDLE_RE.test('a'.repeat(16))).toBe(false);
    expect(TWEET_HANDLE_RE.test('@markrstats')).toBe(false);
    expect(TWEET_HANDLE_RE.test('mark.stats')).toBe(false);
    expect(TWEET_HANDLE_RE.test('')).toBe(false);
  });

  it('enableTwitter:true + handles без @ принимаются; @-handle отклоняется', () => {
    const ok = scoutOptsSchema.safeParse({
      enableTwitter: true,
      twitterHandles: ['markrstats', 'ChelseaFC'],
      twitterRefresh: true,
      twitterRanking: 'authorHype',
      twitterWindowDays: 3,
    });
    expect(ok.success).toBe(true);
    expect(scoutOptsSchema.safeParse({ twitterHandles: ['@markrstats'] }).success).toBe(false);
    expect(scoutOptsSchema.safeParse({ twitterHandles: [' markrstats '] }).success).toBe(true);
  });

  it('twitterHandles: не больше 5; пустые/пробелы/точка/16 символов отклоняются', () => {
    expect(scoutOptsSchema.safeParse({ twitterHandles: ['a', 'b', 'c', 'd', 'e'] }).success).toBe(true);
    expect(scoutOptsSchema.safeParse({ twitterHandles: ['a', 'b', 'c', 'd', 'e', 'f'] }).success).toBe(false);
    expect(scoutOptsSchema.safeParse({ twitterHandles: [''] }).success).toBe(false);
    expect(scoutOptsSchema.safeParse({ twitterHandles: ['   '] }).success).toBe(false);
    expect(scoutOptsSchema.safeParse({ twitterHandles: ['mark.stats'] }).success).toBe(false);
    expect(scoutOptsSchema.safeParse({ twitterHandles: ['a'.repeat(16)] }).success).toBe(false);
  });

  it('twitterWindowDays: coerce, 1..30, целое', () => {
    expect(scoutOptsSchema.safeParse({ twitterWindowDays: 0 }).success).toBe(false);
    expect(scoutOptsSchema.safeParse({ twitterWindowDays: 31 }).success).toBe(false);
    expect(scoutOptsSchema.safeParse({ twitterWindowDays: 3 }).success).toBe(true);
    expect(scoutOptsSchema.parse({ twitterWindowDays: '3' }).twitterWindowDays).toBe(3);
    expect(scoutOptsSchema.safeParse({ twitterWindowDays: 3.5 }).success).toBe(false);
  });

  it('twitterRanking: только popularity|authorHype', () => {
    expect(scoutOptsSchema.safeParse({ twitterRanking: 'authorHype' }).success).toBe(true);
    expect(scoutOptsSchema.safeParse({ twitterRanking: 'popularity' }).success).toBe(true);
    expect(scoutOptsSchema.safeParse({ twitterRanking: 'views' }).success).toBe(false);
  });
});

describe('NUMBER_FIELD_LIMITS — границы number-draft-полей зеркалят zod', () => {
  // Константа — единственный источник границ для intFieldError (тексты ошибок
  // форм); zod остаётся авторитетом. Пин не даёт константе молча разъехаться.
  it('hours/top/forIndex (news) и hours/topK (scout) совпадают со схемами', () => {
    const hours = NUMBER_FIELD_LIMITS.hours;
    expect(newsOptsSchema.safeParse({ hours: hours.min }).success).toBe(true);
    expect(newsOptsSchema.safeParse({ hours: hours.max }).success).toBe(true);
    expect(newsOptsSchema.safeParse({ hours: hours.min - 1 }).success).toBe(false);
    expect(newsOptsSchema.safeParse({ hours: hours.max + 1 }).success).toBe(false);

    const top = NUMBER_FIELD_LIMITS.top;
    expect(newsOptsSchema.safeParse({ top: top.min }).success).toBe(true);
    expect(newsOptsSchema.safeParse({ top: top.max }).success).toBe(true);
    expect(newsOptsSchema.safeParse({ top: top.min - 1 }).success).toBe(false);
    expect(newsOptsSchema.safeParse({ top: top.max + 1 }).success).toBe(false);

    const forIndex = NUMBER_FIELD_LIMITS.forIndex;
    expect(newsOptsSchema.safeParse({ forIndex: forIndex.min }).success).toBe(true);
    expect(newsOptsSchema.safeParse({ forIndex: forIndex.min - 1 }).success).toBe(false);

    const topK = NUMBER_FIELD_LIMITS.topK;
    expect(scoutOptsSchema.safeParse({ topK: topK.min }).success).toBe(true);
    expect(scoutOptsSchema.safeParse({ topK: topK.max }).success).toBe(true);
    expect(scoutOptsSchema.safeParse({ topK: topK.min - 1 }).success).toBe(false);
    expect(scoutOptsSchema.safeParse({ topK: topK.max + 1 }).success).toBe(false);

    const twitterWindowDays = NUMBER_FIELD_LIMITS.twitterWindowDays;
    expect(scoutOptsSchema.safeParse({ twitterWindowDays: twitterWindowDays.min }).success).toBe(true);
    expect(scoutOptsSchema.safeParse({ twitterWindowDays: twitterWindowDays.max }).success).toBe(true);
    expect(scoutOptsSchema.safeParse({ twitterWindowDays: twitterWindowDays.min - 1 }).success).toBe(false);
    expect(scoutOptsSchema.safeParse({ twitterWindowDays: twitterWindowDays.max + 1 }).success).toBe(false);

    expect(scoutOptsSchema.safeParse({ hours: NUMBER_FIELD_LIMITS.hours.max }).success).toBe(true);
  });

  it('k (rag) совпадает с ragQuerySchema', () => {
    const k = NUMBER_FIELD_LIMITS.k;
    expect(ragQuerySchema.safeParse({ query: 'q', k: k.min }).success).toBe(true);
    expect(ragQuerySchema.safeParse({ query: 'q', k: k.max }).success).toBe(true);
    expect(ragQuerySchema.safeParse({ query: 'q', k: k.min - 1 }).success).toBe(false);
    expect(ragQuerySchema.safeParse({ query: 'q', k: k.max + 1 }).success).toBe(false);
  });
});

describe('ragQuerySchema', () => {
  it('пустой/пробельный query отклоняется', () => {
    expect(ragQuerySchema.safeParse({ query: '' }).success).toBe(false);
    expect(ragQuerySchema.safeParse({ query: '   ' }).success).toBe(false);
  });

  it('query длиннее 2000 отклоняется, 2000 проходит', () => {
    expect(ragQuerySchema.safeParse({ query: 'в'.repeat(2001) }).success).toBe(false);
    expect(ragQuerySchema.safeParse({ query: 'в'.repeat(2000) }).success).toBe(true);
  });

  it('k — coerce к числу, границы 1..20, дробные отклоняются', () => {
    expect(ragQuerySchema.safeParse({ query: 'q', k: '5' }).success).toBe(true);
    expect(ragQuerySchema.safeParse({ query: 'q', k: 0 }).success).toBe(false);
    expect(ragQuerySchema.safeParse({ query: 'q', k: 21 }).success).toBe(false);
    expect(ragQuerySchema.safeParse({ query: 'q', k: 1.5 }).success).toBe(false);
  });

  it('strategy: только enum, llm: только local/cloud', () => {
    expect(ragQuerySchema.safeParse({ query: 'q', strategy: 'unknown' }).success).toBe(false);
    expect(ragQuerySchema.safeParse({ query: 'q', strategy: 'notes' }).success).toBe(true);
    expect(ragQuerySchema.safeParse({ query: 'q', llm: 'hybrid' }).success).toBe(false);
  });
});

describe('todoAddSchema', () => {
  it('пустой текст отклоняется, граница 500', () => {
    expect(todoAddSchema.safeParse({ text: ' ' }).success).toBe(false);
    expect(todoAddSchema.safeParse({ text: 'т'.repeat(500) }).success).toBe(true);
    expect(todoAddSchema.safeParse({ text: 'т'.repeat(501) }).success).toBe(false);
  });

  it('intervalHours: coerce, 1..168, только с recurring hourly по смыслу схемы', () => {
    expect(todoAddSchema.safeParse({ text: 'x', recurring: 'hourly', intervalHours: '24' }).success).toBe(true);
    expect(todoAddSchema.safeParse({ text: 'x', recurring: 'hourly', intervalHours: 0 }).success).toBe(false);
    expect(todoAddSchema.safeParse({ text: 'x', recurring: 'hourly', intervalHours: 169 }).success).toBe(false);
    expect(todoAddSchema.safeParse({ text: 'x', recurring: 'weekly', intervalHours: 2 }).success).toBe(true);
  });

  it('recurring: только enum или null', () => {
    expect(todoAddSchema.safeParse({ text: 'x', recurring: 'yearly' }).success).toBe(false);
    expect(todoAddSchema.safeParse({ text: 'x', recurring: null }).success).toBe(true);
  });
});

describe('chatSendSchema', () => {
  it('пробел отклоняется, границы 1..8000', () => {
    expect(chatSendSchema.safeParse({ text: ' ' }).success).toBe(false);
    expect(chatSendSchema.safeParse({ text: 'т'.repeat(8000) }).success).toBe(true);
    expect(chatSendSchema.safeParse({ text: 'т'.repeat(8001) }).success).toBe(false);
  });

  it('llm — только local/cloud', () => {
    expect(chatSendSchema.safeParse({ text: 'привет', llm: 'ollama' }).success).toBe(false);
    expect(chatSendSchema.safeParse({ text: 'привет', llm: 'cloud' }).success).toBe(true);
  });
});

describe('inboundEventSchema href (B10)', () => {
  it('пропускает внутренний путь и http(s)', () => {
    expect(inboundEventSchema.safeParse({ title: 'x', href: '/blog' }).success).toBe(true);
    expect(inboundEventSchema.safeParse({ title: 'x', href: 'https://example.com/a' }).success).toBe(true);
  });

  it('отклоняет javascript:, data: и protocol-relative', () => {
    for (const href of ['javascript:alert(1)', 'data:text/html,x', '//evil.example', 'vbscript:x', '/\\evil.example']) {
      expect(inboundEventSchema.safeParse({ title: 'x', href }).success).toBe(false);
    }
  });
});

describe('styleSampleSchema', () => {  it('границы текста 1..4000 и blog 1..100', () => {
    expect(styleSampleSchema.safeParse({ text: '' }).success).toBe(false);
    expect(styleSampleSchema.safeParse({ text: 'т'.repeat(4000) }).success).toBe(true);
    expect(styleSampleSchema.safeParse({ text: 'т'.repeat(4001) }).success).toBe(false);
    expect(styleSampleSchema.safeParse({ text: 'x', blog: '' }).success).toBe(false);
    expect(styleSampleSchema.safeParse({ text: 'x', blog: 'b'.repeat(101) }).success).toBe(false);
    expect(styleSampleSchema.safeParse({ text: 'x', blog: 'lookatfacts' }).success).toBe(true);
  });
});
