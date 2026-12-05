import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { BlogDb } from '../db.js';
import { windowSinceIso, type Tweet } from '../tweets.js';
import {
  fetchTweet,
  fetchAuthor,
  fetchAuthorTimeline,
  fetchTwitterTimelines,
  persistTwitterTimelines,
  extractTweetsFromJson,
  parseFxTimeline,
  ingestTweet,
  ingestManualTweet,
  TwitterScannerAgent,
  type TwitterFetcher,
} from './twitterSource.js';

function safeRm(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== 'EPERM' && code !== 'EBUSY') throw e;
  }
}
function jsonResponse(data: unknown): Response {
  return new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
}

const FX_TWEET = {
  code: 200,
  tweet: {
    url: 'https://x.com/markrstats/status/2122351771880456203',
    id: '2122351771880456203',
    text: 'Chelsea conceded 1.56 non-penalty xG per game; since Caicedo — 1.00, 6th.',
    author: { screen_name: 'markrstats', name: 'markstats' },
    created_timestamp: 1794843068,
    likes: 236, retweets: 43, replies: 1, quotes: 23, views: 25084, bookmarks: 32,
    media: { all: [{ type: 'photo', url: 'https://pbs.twimg.com/media/x.jpg' }] },
  },
};
const FX_AUTHOR = { code: 200, user: { screen_name: 'markrstats', name: 'markstats', description: 'football data', followers: 63619 } };

const fxFetcher: TwitterFetcher = async (url) => {
  if (url.includes('/status/')) return jsonResponse(FX_TWEET);
  return jsonResponse(FX_AUTHOR);
};

test('fetchTweet: URL → твит; не-ссылка и HTTP-ошибка → throw', async () => {
  const t = await fetchTweet('https://x.com/markrstats/status/2122351771880456203?s=19', fxFetcher);
  assert.equal(t.tweetId, '2122351771880456203');
  assert.equal(t.likes, 236);
  await assert.rejects(() => fetchTweet('не ссылка', fxFetcher), /Не ссылка на твит/);
  await assert.rejects(
    () => fetchTweet('2122351771880456203', async () => new Response('no', { status: 404 })),
    /HTTP 404/,
  );
});

test('fetchAuthor: профиль блогера', async () => {
  const a = await fetchAuthor('@markrstats', fxFetcher);
  assert.equal(a.handle, 'markrstats');
  assert.equal(a.followers, 63619);
});

test('сетевые вызовы: redirect: error для фиксированных хостов', async () => {
  const redirects: Array<string | undefined> = [];
  const fetcher: TwitterFetcher = async (url, init) => {
    redirects.push(init?.redirect);
    if (url.includes('/2/profile/')) return jsonResponse({ code: 200, results: [v2Status('1', 60)] });
    if (url.includes('/status/')) return jsonResponse(FX_TWEET);
    return jsonResponse(FX_AUTHOR);
  };
  await fetchTweet('2122351771880456203', fetcher);
  await fetchAuthor('@markrstats', fetcher);
  await fetchAuthorTimeline('markrstats', fetcher);
  assert.equal(redirects.length, 3);
  assert.ok(redirects.every((r) => r === 'error'));
});

test('ingestTweet: твит+автор в БД, повторный ингест не дубль', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'twsrc-'));
  const db = new BlogDb(path.join(dir, 'blog.sqlite'));
  try {
    const r1 = await ingestTweet(db, 'https://x.com/markrstats/status/2122351771880456203', { fetcher: fxFetcher });
    assert.equal(r1.isNew, true);
    assert.equal(r1.tweet.author_handle, 'markrstats');
    assert.equal(db.getTweetAuthor('markrstats')!.followers, 63619);
    const r2 = await ingestTweet(db, '2122351771880456203', { fetcher: fxFetcher });
    assert.equal(r2.isNew, false);
    assert.equal(db.tweetsCount(), 1);
  } finally {
    db.close();
    safeRm(dir);
  }
});

test('ingestTweet: профиль недоступен → минимальный автор из твита', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'twsrc-'));
  const db = new BlogDb(path.join(dir, 'blog.sqlite'));
  try {
    const fetcher: TwitterFetcher = async (url) => {
      if (url.includes('/status/')) return jsonResponse(FX_TWEET);
      throw new Error('profile down');
    };
    const r = await ingestTweet(db, 'https://x.com/markrstats/status/2122351771880456203', { fetcher });
    assert.equal(r.tweet.author_handle, 'markrstats');
    assert.equal(db.getTweetAuthor('markrstats')!.name, 'markstats');
  } finally {
    db.close();
    safeRm(dir);
  }
});

test('ingestManualTweet: офлайн-ввод, стабильный dedup по author:text', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'twsrc-'));
  const db = new BlogDb(path.join(dir, 'blog.sqlite'));
  try {
    const input = { authorHandle: '@markrstats', text: 'Chelsea xG 1.56 → 1.00', likes: 100, views: 5000 };
    const r1 = ingestManualTweet(db, input);
    assert.equal(r1.isNew, true);
    assert.equal(r1.tweet.author_handle, 'markrstats');
    assert.equal(r1.tweet.likes, 100);
    const r2 = ingestManualTweet(db, input);
    assert.equal(r2.isNew, false);
    assert.equal(db.tweetsCount(), 1);
    assert.throws(() => ingestManualTweet(db, { authorHandle: '', text: 'x' }), /обязательны/);
  } finally {
    db.close();
    safeRm(dir);
  }
});

const SYND_HTML = `<html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
  props: { pageProps: { timeline: { entries: [
    { type: 'tweet', content: { tweet: {
      id_str: '111', full_text: 'Chelsea xG 1.56 to 1.00 since Caicedo', created_at: 'Mon Nov 16 15:31:08 +0000 2026',
      user: { screen_name: 'markrstats', name: 'markstats' }, favorite_count: 236, retweet_count: 43, reply_count: 1, quote_count: 23,
      entities: { media: [{ type: 'photo', media_url_https: 'https://pbs.twimg.com/media/x.jpg' }] },
    } } },
    { type: 'tweet', content: { tweet: {
      id_str: '222', full_text: 'other author tweet', created_at: 'Mon Nov 16 10:00:00 +0000 2026',
      user: { screen_name: 'someoneelse', name: 'Some' }, favorite_count: 5, retweet_count: 0,
    } } },
  ] } } },
})}</script></body></html>`;

test('fetchAuthorTimeline: парсит __NEXT_DATA__, только твиты автора', async () => {
  const fetcher: TwitterFetcher = async () => new Response(SYND_HTML, { status: 200 });
  const tweets = await fetchAuthorTimeline('markrstats', fetcher);
  assert.equal(tweets.length, 1);
  assert.equal(tweets[0].tweetId, '111');
  assert.equal(tweets[0].likes, 236);
  assert.equal(tweets[0].media[0].type, 'photo');
});

test('extractTweetsFromJson: дедуп по id, защита от мусора', () => {
  const data = { a: { id_str: '1', full_text: 't', created_at: 'Mon Nov 16 15:31:08 +0000 2026', user: { screen_name: 'h' } },
    b: { id_str: '1', full_text: 't', created_at: 'Mon Nov 16 15:31:08 +0000 2026', user: { screen_name: 'h' } },
    c: { not: 'a tweet' } };
  assert.equal(extractTweetsFromJson(data).length, 1);
  assert.equal(extractTweetsFromJson(null).length, 0);
});

test('TwitterScannerAgent: ранжирует сохранённые твиты, фильтр авторов и окно', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'twsrc-'));
  const db = new BlogDb(path.join(dir, 'blog.sqlite'));
  try {
    const base: Tweet = {
      tweetId: '1', authorHandle: 'markrstats', authorName: 'markstats', text: 'xG Chelsea', url: 'https://x.com/markrstats/status/1',
      publishedAt: new Date().toISOString(), likes: 10, retweets: 0, replies: 0, quotes: 0, views: 0, bookmarks: 0, media: [],
    };
    db.upsertTweet(base);
    db.upsertTweet({ ...base, tweetId: '2', authorHandle: 'other', text: 'big stats', likes: 500, retweets: 100, views: 90000 });
    db.upsertTweet({ ...base, tweetId: '3', publishedAt: windowSinceIso(40), likes: 9999 }); // вне окна 7д

    const all = await new TwitterScannerAgent(db, { windowDays: 7 }).fetch();
    assert.equal(all.agent, 'twitter');
    assert.equal(all.topics.length, 2); // '3' вне окна
    assert.equal(all.topics[0].source, 'twitter/other'); // популярность выше
    assert.ok(all.topics[0].hypeScore > all.topics[1].hypeScore);

    const filtered = await new TwitterScannerAgent(db, { handles: ['markrstats'] }).fetch();
    assert.equal(filtered.topics.length, 1);
    assert.equal(filtered.topics[0].source, 'twitter/markrstats');
  } finally {
    db.close();
    safeRm(dir);
  }
});

// --- FxTwitter v2 timeline: фикстуры/хелперы (без сети) ---

const NOW_SEC = Math.floor(Date.now() / 1000);

function v2Status(
  id: string,
  ageSec: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: 'status',
    id,
    url: `https://x.com/markrstats/status/${id}`,
    text: `stats ${id}`,
    created_at: new Date((NOW_SEC - ageSec) * 1000).toUTCString(),
    created_timestamp: NOW_SEC - ageSec,
    likes: 1,
    reposts: 0,
    quotes: 0,
    replies: 0,
    author: { screen_name: 'markrstats', name: 'markstats' },
    media: { all: [] },
    views: 100,
    bookmarks: 0,
    ...overrides,
  };
}

function makeTweet(id: string, overrides: Partial<Tweet> = {}): Tweet {
  return {
    tweetId: id,
    authorHandle: 'markrstats',
    authorName: 'markstats',
    text: `stats ${id}`,
    url: `https://x.com/markrstats/status/${id}`,
    publishedAt: new Date().toISOString(),
    likes: 10,
    retweets: 1,
    replies: 0,
    quotes: 0,
    views: 5000,
    bookmarks: 0,
    media: [],
    ...overrides,
  };
}

test('fetchAuthorTimeline: FxTwitter v2 — views, reposts→retweets, media, автор/окно, sort/limit', async () => {
  const urls: string[] = [];
  const results = [
    v2Status('300', 1_800, { views: 100 }),
    v2Status('100', 3_600, {
      views: 5_000,
      reposts: 7,
      media: { all: [{ type: 'photo', url: 'https://pbs.twimg.com/media/x.jpg' }] },
    }),
    v2Status('400', 7_200, { views: null }),
    v2Status('200', 172_800, { views: 3_000 }),
    v2Status('500', 900, { views: 999_999, author: { screen_name: 'other', name: 'Other' } }),
    v2Status('600', 432_000, { views: 888_888 }), // вне окна 3 дня
    v2Status('700', 600, { type: 'note' }), // не status
  ];
  const fetcher: TwitterFetcher = async (url) => {
    urls.push(url);
    return jsonResponse({ code: 200, results });
  };
  const sinceIso = new Date((NOW_SEC - 3 * 86_400) * 1000).toISOString();

  const tweets = await fetchAuthorTimeline('@markrstats', fetcher, 10, { sinceIso });
  assert.deepEqual(tweets.map((t) => t.tweetId), ['300', '100', '400', '200']);
  const top = tweets.find((t) => t.tweetId === '100');
  assert.ok(top);
  assert.equal(top.views, 5_000);
  assert.equal(top.retweets, 7);
  assert.equal(top.media[0].type, 'photo');
  assert.equal(tweets.find((t) => t.tweetId === '400')?.views, 0);
  assert.match(urls[0], /\/2\/profile\/markrstats\/statuses/);
  assert.match(urls[0], /count=10/);
  assert.match(urls[0], new RegExp(`since=${Math.floor(Date.parse(sinceIso) / 1000)}`));

  const limited = await fetchAuthorTimeline('markrstats', fetcher, 1, { sinceIso });
  assert.deepEqual(limited.map((t) => t.tweetId), ['300']);
});

test('parseFxTimeline: дедуп по tweetId, последняя версия статуса выигрывает', () => {
  const tweets = parseFxTimeline({
    code: 200,
    results: [
      v2Status('900', 120, { views: 10, likes: 1 }),
      v2Status('900', 60, { views: 999, likes: 5 }),
      v2Status('901', 90),
    ],
  });
  assert.deepEqual(tweets.map((t) => t.tweetId), ['900', '901']);
  assert.equal(tweets[0].views, 999);
  assert.equal(tweets[0].likes, 5);
});

test('fetchAuthorTimeline: FxTwitter 500 → syndication fallback, окно/limit применяются', async () => {
  const urls: string[] = [];
  const fetcher: TwitterFetcher = async (url) => {
    urls.push(url);
    if (url.includes('/2/profile/')) return new Response('down', { status: 500 });
    return new Response(SYND_HTML, { status: 200 });
  };
  const tweets = await fetchAuthorTimeline('markrstats', fetcher, 10, {
    sinceIso: windowSinceIso(3_650),
  });
  assert.equal(urls.length, 2);
  assert.match(urls[0], /\/2\/profile\//);
  assert.match(urls[1], /syndication\.twitter\.com/);
  assert.equal(tweets.length, 1);
  assert.equal(tweets[0].tweetId, '111');
});

test('fetchAuthorTimeline: невалидный handle и оба источника недоступны → throw без URL', async () => {
  let calls = 0;
  const fetcher: TwitterFetcher = async () => {
    calls += 1;
    return new Response('x', { status: 503 });
  };
  await assert.rejects(() => fetchAuthorTimeline('bad handle!', fetcher), /некорректный handle/);
  assert.equal(calls, 0);
  await assert.rejects(
    () => fetchAuthorTimeline('markrstats', fetcher),
    (err: unknown) =>
      err instanceof Error &&
      /FxTwitter v2 и syndication/.test(err.message) &&
      !/https?:\/\//.test(err.message),
  );
  assert.equal(calls, 2); // primary + fallback
});

test('fetchTwitterTimelines: partial failure, дедуп/порядок, проброс signal/timeout', async () => {
  const controller = new AbortController();
  const signals: Array<AbortSignal | undefined> = [];
  const timeouts: Array<number | null | undefined> = [];
  const fetcher: TwitterFetcher = async (url, init) => {
    signals.push(init?.signal);
    timeouts.push(init?.timeoutMs);
    if (url.includes('/broken/')) throw new Error('boom');
    return new Response(null, { status: 204 });
  };
  const results = await fetchTwitterTimelines(['@Ok', 'broken', 'ok'], fetcher, {
    signal: controller.signal,
    timeoutMs: 1_234,
    windowDays: 3,
  });
  assert.deepEqual(results.map((r) => r.handle), ['ok', 'broken']);
  assert.deepEqual(results[0].tweets, []);
  assert.equal(results[0].error, undefined);
  assert.match(results[1].error ?? '', /boom/);
  assert.equal(signals.length, 3); // ok + broken (primary + syndication fallback)
  assert.ok(signals.every((s) => s === controller.signal));
  assert.ok(timeouts.every((t) => t === 1_234));
});

test('fetchTwitterTimelines: невалидный handle → error; abort пробрасывается, не маскируется', async () => {
  let calls = 0;
  const fetcher: TwitterFetcher = async () => {
    calls += 1;
    return new Response(null, { status: 204 });
  };
  const invalid = await fetchTwitterTimelines(['bad handle!'], fetcher);
  assert.match(invalid[0].error ?? '', /handle/);
  assert.equal(calls, 0);

  // Сигнал уже сработал до старта: fetch не вызывается, наружу — ошибка отмены.
  const controller = new AbortController();
  controller.abort(new Error('caller cancelled'));
  await assert.rejects(
    () => fetchTwitterTimelines(['ok'], fetcher, { signal: controller.signal }),
    /caller cancelled/,
  );
  assert.equal(calls, 0);

  // Отмена посреди fetch: ошибка пробрасывается, worker не пишет error-результат.
  const mid = new AbortController();
  const abortingFetcher: TwitterFetcher = async () => {
    calls += 1;
    mid.abort();
    const err = new Error('client aborted mid-fetch');
    err.name = 'AbortError';
    throw err;
  };
  await assert.rejects(
    () => fetchTwitterTimelines(['ok'], abortingFetcher, { signal: mid.signal }),
    (err: unknown) => err instanceof Error && err.name === 'AbortError',
  );
});

test('persistTwitterTimelines: insert/update идемпотентно, минимальный автор', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'twsrc-'));
  const db = new BlogDb(path.join(dir, 'blog.sqlite'));
  try {
    const results = [{ handle: 'markrstats', tweets: [makeTweet('1'), makeTweet('2')] }];
    const first = persistTwitterTimelines(db, results);
    assert.deepEqual(first, { inserted: 2, updated: 0, authors: 1 });
    const author = db.getTweetAuthor('markrstats');
    assert.ok(author);
    assert.equal(author.name, 'markstats');
    assert.equal(author.followers, 0);
    assert.equal(db.tweetsCount(), 2);

    const second = persistTwitterTimelines(db, results);
    assert.deepEqual(second, { inserted: 0, updated: 2, authors: 1 });
    assert.equal(db.tweetsCount(), 2);
  } finally {
    db.close();
    safeRm(dir);
  }
});

test('persistTwitterTimelines: регистр handle не создаёт дубль автора', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'twsrc-'));
  const db = new BlogDb(path.join(dir, 'blog.sqlite'));
  try {
    const results = [{
      handle: 'markrstats',
      tweets: [
        makeTweet('1', { authorHandle: 'MarkRstats', authorName: 'Mark' }),
        makeTweet('2', { authorHandle: 'markrstats', authorName: 'markstats' }),
      ],
    }];
    const stats = persistTwitterTimelines(db, results);
    assert.equal(stats.authors, 1);
    assert.equal(db.tweetAuthors().length, 1);
    assert.equal(db.getTweetAuthor('MarkRstats')!.name, 'Mark');

    // Существующий автор в другом регистре не перетирается и не дублируется.
    const second = persistTwitterTimelines(db, [{
      handle: 'markrstats',
      tweets: [makeTweet('3', { authorHandle: 'markrstats', authorName: 'other' })],
    }]);
    assert.equal(second.authors, 1);
    assert.equal(db.tweetAuthors().length, 1);
    assert.equal(db.getTweetAuthor('MarkRstats')!.name, 'Mark');
  } finally {
    db.close();
    safeRm(dir);
  }
});

test('TwitterScannerAgent authorHype: только строго выше среднего; tie/ноль/одиночка отсекаются', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'twsrc-'));
  const db = new BlogDb(path.join(dir, 'blog.sqlite'));
  try {
    for (const [i, views] of [100, 100, 100, 100, 1_000].entries()) {
      db.upsertTweet(
        makeTweet(`h${i}`, {
          authorHandle: 'hype',
          authorName: 'Hype',
          text: `hype stats ${i}`,
          url: `https://x.com/hype/status/h${i}`,
          views,
        }),
      );
    }
    db.upsertTweet(makeTweet('t1', { authorHandle: 'tie', text: 'tie 1', views: 100 }));
    db.upsertTweet(makeTweet('t2', { authorHandle: 'tie', text: 'tie 2', views: 100 }));
    db.upsertTweet(makeTweet('z1', { authorHandle: 'zero', text: 'zero 1', views: 0 }));
    db.upsertTweet(makeTweet('z2', { authorHandle: 'zero', text: 'zero 2', views: 0 }));
    db.upsertTweet(makeTweet('z3', { authorHandle: 'zero', text: 'zero 3', views: 0 }));
    db.upsertTweet(makeTweet('s1', { authorHandle: 'solo', text: 'solo 1', views: 1_000 }));

    const hype = await new TwitterScannerAgent(db, {
      windowDays: 7,
      ranking: 'authorHype',
      handles: ['hype'],
    }).fetch();
    assert.equal(hype.topics.length, 1);
    assert.equal(hype.topics[0].source, 'twitter/hype');
    assert.equal(hype.topics[0].url, 'https://x.com/hype/status/h4');
    assert.equal(hype.topics[0].hypeScore, 100);
    assert.match(hype.topics[0].hypeReason, /views 1000 · avg 280 · ×3\.6/);

    for (const handle of ['tie', 'zero', 'solo']) {
      const res = await new TwitterScannerAgent(db, {
        windowDays: 7,
        ranking: 'authorHype',
        handles: [handle],
      }).fetch();
      assert.deepEqual(res, { agent: 'twitter', topics: [] });
    }
  } finally {
    db.close();
    safeRm(dir);
  }
});

test('TwitterScannerAgent authorHype: baselineWindowDays шире окна кандидатов', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'twsrc-'));
  const db = new BlogDb(path.join(dir, 'blog.sqlite'));
  try {
    const older = windowSinceIso(2);
    for (let i = 0; i < 4; i += 1) {
      db.upsertTweet(
        makeTweet(`old${i}`, {
          authorHandle: 'wide',
          text: `old ${i}`,
          views: 100,
          publishedAt: older,
        }),
      );
    }
    db.upsertTweet(
      makeTweet('new', {
        authorHandle: 'wide',
        text: 'new big',
        url: 'https://x.com/wide/status/new',
        views: 1_000,
      }),
    );

    const narrow = await new TwitterScannerAgent(db, {
      windowDays: 1,
      ranking: 'authorHype',
      handles: ['wide'],
    }).fetch();
    assert.equal(narrow.topics.length, 0); // 1 кандидат < minBaselineCount

    const wide = await new TwitterScannerAgent(db, {
      windowDays: 1,
      baselineWindowDays: 7,
      ranking: 'authorHype',
      handles: ['wide'],
    }).fetch();
    assert.equal(wide.topics.length, 1);
    assert.equal(wide.topics[0].url, 'https://x.com/wide/status/new');
  } finally {
    db.close();
    safeRm(dir);
  }
});