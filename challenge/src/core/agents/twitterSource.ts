// Twitter-источник статистических постов: ингест твитов блогеров + source-агент scout.
//
// Пути ингеста:
//   1. fetchTweet/ingestTweet — одиночный твит по URL/ID через api.fxtwitter.com (rich JSON,
//      работает без ключей). Основной валидируемый путь.
//   2. fetchAuthorTimeline — таймлайн блогера: основной путь FxTwitter v2
//      (/2/profile/<handle>/statuses, отдаёт views), fallback — syndication.twitter.com
//      (__NEXT_DATA__, best-effort). fetchTwitterTimelines — пакетный сбор по handles с
//      воркер-пулом; persistTwitterTimelines — идемпотентная запись в БД.
//   3. ingestManualTweet — офлайн-ввод (текст+метрики), когда scraping недоступен.
// Fetcher инжектируется (как ForumFetcher): тесты без сети, prod — netFetch.
// Source-агент TwitterScannerAgent читает УЖЕ сохранённые твиты из БД (без сети) и ранжирует
// по популярности или по хайпу автора (views строго выше среднего) — интеграция tweet-хранилища
// в scout (runSourceAgents, opt-in enableTwitter).
// Внешний контент — tainted: clean() на границе парсинга (tweets.ts).

import { createHash } from 'node:crypto';

import type { BlogDb, TweetRow } from '../db.js';
import { netFetch, type NetFetchInit } from '../net.js';
import { clean } from '../sanitize.js';
import {
  parseTweetUrl,
  parseFxTweet,
  parseFxAuthor,
  rankByPopularity,
  rankByAuthorHype,
  authorViewHypeScore,
  windowSinceIso,
  type Tweet,
  type TweetAuthor,
  type TweetMedia,
} from '../tweets.js';
import type { SourceAgent, SourceAgentResult, TrendingTopic } from './sourceAgent.js';

const FX_BASE = 'https://api.fxtwitter.com';
const SYNDICATION_BASE = 'https://syndication.twitter.com';
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 football-bot/1.0';

export type TwitterFetcher = (url: string, init?: NetFetchInit) => Promise<Response>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
function asNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}
function safeHttpUrl(value: string): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

/** Одиночный твит по URL/ID через fxtwitter. Бросает при недоступности/битом ответе. */
export async function fetchTweet(input: string, fetcher: TwitterFetcher = netFetch): Promise<Tweet> {
  const ref = parseTweetUrl(input);
  if (!ref) throw new Error('Не ссылка на твит и не ID (ожидается x.com/<author>/status/<id>)');
  const url = `${FX_BASE}/${ref.handle ?? 'i'}/status/${ref.id}`;
  const resp = await fetcher(url, {
    headers: { 'User-Agent': USER_AGENT },
    timeoutMs: 15_000,
    label: 'twitter tweet',
    redirect: 'error', // фиксированный хост, редиректы не ожидаются
  });
  if (!resp.ok) throw new Error(`twitter tweet HTTP ${resp.status}`);
  const tweet = parseFxTweet(await resp.json());
  if (!tweet) throw new Error('twitter tweet: неожиданный формат ответа');
  return tweet;
}

/** Профиль блогера через fxtwitter (без таймлайна). */
export async function fetchAuthor(handle: string, fetcher: TwitterFetcher = netFetch): Promise<TweetAuthor> {
  const h = clean(handle, 15).replace(/^@/, '');
  const resp = await fetcher(`${FX_BASE}/${encodeURIComponent(h)}`, {
    headers: { 'User-Agent': USER_AGENT },
    timeoutMs: 15_000,
    label: `twitter author @${h}`,
    redirect: 'error', // фиксированный хост, редиректы не ожидаются
  });
  if (!resp.ok) throw new Error(`twitter author HTTP ${resp.status}`);
  const author = parseFxAuthor(await resp.json());
  if (!author) throw new Error('twitter author: неожиданный формат ответа');
  return author;
}

// --- legacy-твит (syndication timeline): id_str/full_text/user/favorite_count ---
function parseLegacyTweet(obj: Record<string, unknown>): Tweet | null {
  const tweetId = asString(obj.id_str) || asString(obj.id);
  const text = clean(asString(obj.full_text) || asString(obj.text), 4000);
  const user = isRecord(obj.user) ? obj.user : {};
  const authorHandle = clean(asString(user.screen_name), 15);
  const parsed = Date.parse(asString(obj.created_at));
  if (!tweetId || !text || !authorHandle || !Number.isFinite(parsed)) return null;
  const mediaRaw = isRecord(obj.extended_entities) && Array.isArray(obj.extended_entities.media)
    ? obj.extended_entities.media
    : isRecord(obj.entities) && Array.isArray(obj.entities.media)
      ? obj.entities.media
      : [];
  const media: TweetMedia[] = [];
  for (const m of mediaRaw) {
    if (!isRecord(m)) continue;
    const url = safeHttpUrl(asString(m.media_url_https) || asString(m.url));
    if (!url) continue;
    const t = asString(m.type);
    const type = t === 'animated_gif' ? 'gif' : t === 'video' ? 'video' : 'photo';
    media.push({ type, url });
  }
  return {
    tweetId,
    authorHandle,
    authorName: clean(asString(user.name), 120),
    text,
    url: `https://x.com/${authorHandle}/status/${tweetId}`,
    publishedAt: new Date(parsed).toISOString(),
    likes: asNumber(obj.favorite_count),
    retweets: asNumber(obj.retweet_count),
    replies: asNumber(obj.reply_count),
    quotes: asNumber(obj.quote_count),
    views: asNumber(obj.view_count),
    bookmarks: asNumber(obj.bookmark_count),
    media,
  };
}

/** Рекурсивно собрать tweet-подобные объекты из JSON (защита от вариаций структуры). */
function collectTweets(node: unknown, out: Map<string, Tweet>, depth = 0): void {
  if (depth > 12 || out.size > 200) return;
  if (Array.isArray(node)) {
    for (const item of node) collectTweets(item, out, depth + 1);
    return;
  }
  if (!isRecord(node)) return;
  const parsed = parseLegacyTweet(node);
  if (parsed) out.set(parsed.tweetId, parsed);
  for (const value of Object.values(node)) collectTweets(value, out, depth + 1);
}

export function extractTweetsFromJson(data: unknown): Tweet[] {
  const out = new Map<string, Tweet>();
  collectTweets(data, out);
  return Array.from(out.values());
}

const HANDLE_RE = /^[A-Za-z0-9_]{1,15}$/;
const TIMELINE_TIMEOUT_MS = 8_000;

/** Нормализовать handle таймлайна (без @) и проверить допустимость; иначе throw. */
function normalizeTimelineHandle(handle: string): string {
  const h = clean(handle).replace(/^@/, '');
  if (!HANDLE_RE.test(h)) {
    throw new Error('twitter timeline: некорректный handle (ожидается 1-15 символов A-Z, 0-9, _)');
  }
  return h;
}

/** limit: положительное целое, не больше 100; мусор → fallback. */
function timelineLimit(limit: number | undefined, fallback: number): number {
  if (limit === undefined || !Number.isFinite(limit) || limit < 1) return fallback;
  return Math.min(100, Math.floor(limit));
}

/** Отфильтровать по автору/окну sinceIso, отсортировать свежие сверху, обрезать limit. */
function finalizeTimeline(
  tweets: readonly Tweet[],
  handle: string,
  sinceIso: string | undefined,
  limit: number,
): Tweet[] {
  const sinceMs = sinceIso ? Date.parse(sinceIso) : Number.NaN;
  const h = handle.toLowerCase();
  return tweets
    .filter((t) => t.authorHandle.toLowerCase() === h)
    .filter((t) => !Number.isFinite(sinceMs) || Date.parse(t.publishedAt) >= sinceMs)
    .sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt))
    .slice(0, limit);
}

/**
 * Разобрать ответ FxTwitter v2 `/2/profile/<handle>/statuses` ({code, results[]}) → Tweet[].
 * Формат статуса v2 отличается от single-tweet: `reposts` вместо `retweets`, `views` может
 * быть null. Мапим в форму parseFxTweet, чтобы переиспользовать parseMedia/clean/даты.
 * Дедуп по tweetId: повтор ID не дублирует твит, последняя версия статуса перезаписывает
 * предыдущую; порядок — по первому появлению ID.
 */
export function parseFxTimeline(data: unknown): Tweet[] {
  if (!isRecord(data) || !Array.isArray(data.results)) return [];
  const out = new Map<string, Tweet>();
  for (const item of data.results) {
    if (!isRecord(item) || item.type !== 'status') continue;
    const tweet = parseFxTweet({ tweet: { ...item, retweets: item.reposts } });
    if (tweet) out.set(tweet.tweetId, tweet);
  }
  return Array.from(out.values());
}

interface TimelineFetchOptions {
  readonly sinceIso?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

/** Fallback-путь: syndication timeline (__NEXT_DATA__), тот же фильтр/сортировка/limit. */
async function fetchSyndicationTimeline(
  handle: string,
  fetcher: TwitterFetcher,
  limit: number,
  opts: TimelineFetchOptions,
): Promise<Tweet[]> {
  const url = `${SYNDICATION_BASE}/srv/timeline-profile/screen-name/${encodeURIComponent(handle)}`;
  const resp = await fetcher(url, {
    headers: { 'User-Agent': USER_AGENT },
    timeoutMs: opts.timeoutMs ?? TIMELINE_TIMEOUT_MS,
    label: `twitter timeline @${handle}`,
    signal: opts.signal,
    redirect: 'error', // фиксированный хост, редиректы не ожидаются
  });
  if (!resp.ok) throw new Error(`syndication HTTP ${resp.status}`);
  const html = await resp.text();
  const m = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
  if (!m) throw new Error('syndication: нет __NEXT_DATA__ (возможно, хост недоступен)');
  let data: unknown;
  try {
    data = JSON.parse(m[1]);
  } catch {
    throw new Error('syndication: битый JSON');
  }
  return finalizeTimeline(extractTweetsFromJson(data), handle, opts.sinceIso, limit);
}

/**
 * Таймлайн блогера: FxTwitter v2 (с просмотрами) — основной путь, syndication — fallback
 * при non-ok/parse error/исключении. Ошибки наружу — без URL. Сеть инжектится fetcher'ом.
 */
export async function fetchAuthorTimeline(
  handle: string,
  fetcher: TwitterFetcher = netFetch,
  limit = 20,
  opts: TimelineFetchOptions = {},
): Promise<Tweet[]> {
  const h = normalizeTimelineHandle(handle);
  const count = timelineLimit(limit, 20);
  const sinceSec = opts.sinceIso ? Math.floor(Date.parse(opts.sinceIso) / 1000) : Number.NaN;
  const query = new URLSearchParams({ count: String(count) });
  if (Number.isFinite(sinceSec)) query.set('since', String(sinceSec));
  const url = `${FX_BASE}/2/profile/${encodeURIComponent(h)}/statuses?${query.toString()}`;

  let primaryError = '';
  try {
    const resp = await fetcher(url, {
      headers: { 'User-Agent': USER_AGENT },
      timeoutMs: opts.timeoutMs ?? TIMELINE_TIMEOUT_MS,
      label: `twitter timeline @${h}`,
      signal: opts.signal,
      redirect: 'error', // фиксированный хост, редиректы не ожидаются
    });
    if (resp.status === 204) return [];
    if (!resp.ok) throw new Error(`FxTwitter HTTP ${resp.status}`);
    const data: unknown = await resp.json();
    if (!isRecord(data) || data.code !== 200 || !Array.isArray(data.results)) {
      throw new Error('FxTwitter: неожиданный формат ответа');
    }
    return finalizeTimeline(parseFxTimeline(data), h, opts.sinceIso, count);
  } catch (e) {
    if (opts.signal?.aborted) throw e;
    primaryError = e instanceof Error ? e.message : 'неизвестная ошибка';
  }

  try {
    return await fetchSyndicationTimeline(h, fetcher, count, opts);
  } catch (e) {
    if (opts.signal?.aborted) throw e;
    const fallbackError = e instanceof Error ? e.message : 'неизвестная ошибка';
    throw new Error(
      `twitter timeline @${h}: FxTwitter v2 и syndication недоступны (${primaryError}; ${fallbackError})`,
    );
  }
}

export interface TwitterTimelineOptions {
  readonly limit?: number; // default 20, cap 100
  readonly windowDays?: number; // default 3
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number; // default 8000
  readonly concurrency?: number; // default 2
  readonly now?: Date;
}

export interface TwitterTimelineResult {
  readonly handle: string;
  readonly tweets: Tweet[];
  readonly error?: string;
}

function normalizeListHandle(value: string): string {
  return clean(value).replace(/^@/, '').toLowerCase();
}

/**
 * Отмена вызывающей стороной — не per-handle ошибка: бросаем наружу, чтобы route
 * не продолжал работу после disconnect'а клиента.
 */
function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  const reason: unknown = signal.reason;
  if (reason instanceof Error) throw reason;
  throw new Error(
    'twitter timelines: отменено',
    reason === undefined ? undefined : { cause: reason },
  );
}

/**
 * Параллельно забрать таймлайны блогеров (FxTwitter v2 + syndication fallback).
 * Один упавший handle не роняет остальные: в его результате будет error.
 * Отмена (opts.signal) — исключение, а не error-результат: route обязан прекратить работу.
 * Порядок результатов — порядок уникальных входных handles (без @, lowercase).
 */
export async function fetchTwitterTimelines(
  handles: readonly string[],
  fetcher: TwitterFetcher = netFetch,
  opts: TwitterTimelineOptions = {},
): Promise<TwitterTimelineResult[]> {
  throwIfAborted(opts.signal);
  const limit = timelineLimit(opts.limit, 20);
  const timeoutMs = opts.timeoutMs ?? TIMELINE_TIMEOUT_MS;
  const rawConcurrency = opts.concurrency ?? 2;
  const concurrency = Number.isFinite(rawConcurrency) && rawConcurrency >= 1
    ? Math.floor(rawConcurrency)
    : 2;
  const windowDays =
    opts.windowDays !== undefined && Number.isFinite(opts.windowDays) && opts.windowDays > 0
      ? opts.windowDays
      : 3;
  const sinceIso = windowSinceIso(windowDays, opts.now);

  const tasks: string[] = [];
  const seen = new Set<string>();
  for (const raw of handles) {
    const handle = normalizeListHandle(raw);
    if (seen.has(handle)) continue;
    seen.add(handle);
    tasks.push(handle);
  }

  const results: TwitterTimelineResult[] = new Array(tasks.length);
  let cursor = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      throwIfAborted(opts.signal);
      const index = cursor++;
      if (index >= tasks.length) return;
      const handle = tasks[index];
      if (!HANDLE_RE.test(handle)) {
        results[index] = {
          handle,
          tweets: [],
          error: 'некорректный handle (ожидается 1-15 символов A-Z, 0-9, _)',
        };
        continue;
      }
      try {
        const tweets = await fetchAuthorTimeline(handle, fetcher, limit, {
          sinceIso,
          signal: opts.signal,
          timeoutMs,
        });
        results[index] = { handle, tweets };
      } catch (e) {
        if (opts.signal?.aborted) throw e;
        results[index] = {
          handle,
          tweets: [],
          error: e instanceof Error ? e.message : 'twitter timeline: неизвестная ошибка',
        };
      }
    }
  };
  const workers = Math.min(concurrency, tasks.length);
  await Promise.all(Array.from({ length: workers }, () => worker()));
  return results;
}

export interface TwitterPersistStats {
  readonly inserted: number;
  readonly updated: number;
  readonly authors: number;
}

/**
 * Сохранить собранные таймлайны идемпотентно: повторный вызов даёт inserted=0, updated=N.
 * Минимальный профиль автора создаётся, только если его ещё нет (существующий не перетираем).
 * Наличие автора проверяется без учёта регистра handle (MarkRstats == markrstats), чтобы
 * не создавать дубль; записывается handle в том виде, как он пришёл в твите.
 */
export function persistTwitterTimelines(
  db: BlogDb,
  results: readonly TwitterTimelineResult[],
  blogId?: number | null,
): TwitterPersistStats {
  let inserted = 0;
  let updated = 0;
  const knownAuthors = new Set(db.tweetAuthors().map((a) => a.handle.toLowerCase()));
  const authors = new Set<string>();
  for (const result of results) {
    for (const tweet of result.tweets) {
      if (!tweet.authorHandle) continue;
      if (db.upsertTweet(tweet, blogId ?? null)) inserted += 1;
      else updated += 1;
      const key = tweet.authorHandle.toLowerCase();
      if (!knownAuthors.has(key)) {
        db.upsertTweetAuthor({
          handle: tweet.authorHandle,
          name: tweet.authorName,
          description: '',
          followers: 0,
        });
        knownAuthors.add(key);
      }
      authors.add(key);
    }
  }
  return { inserted, updated, authors: authors.size };
}

export interface IngestResult {
  readonly tweet: TweetRow;
  readonly isNew: boolean;
}

/** Ингест одиночного твита по URL/ID: fetch → upsert твита + профиль автора (best-effort). */
export async function ingestTweet(
  db: BlogDb,
  input: string,
  opts: { fetcher?: TwitterFetcher; blogId?: number | null } = {},
): Promise<IngestResult> {
  const fetcher = opts.fetcher ?? netFetch;
  const parsed = await fetchTweet(input, fetcher);
  const isNew = db.upsertTweet(parsed, opts.blogId);
  if (parsed.authorHandle) {
    try {
      db.upsertTweetAuthor(await fetchAuthor(parsed.authorHandle, fetcher));
    } catch {
      // Профиль недоступен — минимальный автор из твита, существующего не перетираем.
      if (!db.getTweetAuthor(parsed.authorHandle)) {
        db.upsertTweetAuthor({ handle: parsed.authorHandle, name: parsed.authorName, description: '', followers: 0 });
      }
    }
  }
  return { tweet: db.getTweetByTweetId(parsed.tweetId)!, isNew };
}

export interface ManualTweetInput {
  readonly authorHandle: string;
  readonly text: string;
  readonly authorName?: string;
  readonly url?: string;
  readonly tweetId?: string;
  readonly publishedAt?: string;
  readonly likes?: number;
  readonly retweets?: number;
  readonly replies?: number;
  readonly quotes?: number;
  readonly views?: number;
  readonly bookmarks?: number;
  readonly media?: readonly TweetMedia[];
}

/** Офлайн-ингест: текст+метрики без сети. ID — из url/tweetId или стабильный hash(author:text). */
export function ingestManualTweet(
  db: BlogDb,
  input: ManualTweetInput,
  blogId?: number | null,
): IngestResult {
  const authorHandle = clean(input.authorHandle, 15).replace(/^@/, '');
  const text = clean(input.text, 4000);
  if (!authorHandle || !text) throw new Error('manual tweet: authorHandle и text обязательны');
  const fromUrl = input.url ? parseTweetUrl(input.url) : null;
  const tweetId =
    input.tweetId?.trim() ||
    fromUrl?.id ||
    `manual-${createHash('sha1').update(`${authorHandle}:${text}`).digest('hex').slice(0, 16)}`;
  const parsedDate = input.publishedAt ? Date.parse(input.publishedAt) : Number.NaN;
  const publishedAt = Number.isFinite(parsedDate)
    ? new Date(parsedDate).toISOString()
    : new Date().toISOString();
  const url =
    safeHttpUrl(input.url?.trim() ?? '') ??
    (fromUrl ? `https://x.com/${authorHandle}/status/${tweetId}` : `https://x.com/${authorHandle}`);
  const tweet: Tweet = {
    tweetId,
    authorHandle,
    authorName: clean(input.authorName ?? '', 120),
    text,
    url,
    publishedAt,
    likes: input.likes ?? 0,
    retweets: input.retweets ?? 0,
    replies: input.replies ?? 0,
    quotes: input.quotes ?? 0,
    views: input.views ?? 0,
    bookmarks: input.bookmarks ?? 0,
    media: input.media ?? [],
  };
  const isNew = db.upsertTweet(tweet, blogId);
  if (!db.getTweetAuthor(authorHandle)) {
    db.upsertTweetAuthor({ handle: authorHandle, name: tweet.authorName, description: '', followers: 0 });
  }
  return { tweet: db.getTweetByTweetId(tweetId)!, isNew };
}

export type TwitterRanking = 'popularity' | 'authorHype';

export interface TwitterScannerOptions {
  readonly limit?: number;
  readonly windowDays?: number;
  readonly handles?: readonly string[];
  /** popularity (default) — взвешенный engagement; authorHype — views строго выше среднего по автору. */
  readonly ranking?: TwitterRanking;
  /** Окно baseline для authorHype (default — windowDays); шире окна кандидатов → отдельный запрос. */
  readonly baselineWindowDays?: number;
  readonly minViews?: number; // authorHype: default 1
  readonly minBaselineCount?: number; // authorHype: default 2
}

/** Source-агент scout: читает сохранённые твиты из БД (без сети), ранжирует. */
export class TwitterScannerAgent implements SourceAgent {
  readonly name = 'twitter';
  private readonly db: BlogDb;
  private readonly limit: number;
  private readonly windowDays: number;
  private readonly handleSet: ReadonlySet<string> | null;
  private readonly ranking: TwitterRanking;
  private readonly baselineWindowDays: number;
  private readonly minViews: number;
  private readonly minBaselineCount: number;

  constructor(db: BlogDb, opts: TwitterScannerOptions = {}) {
    this.db = db;
    this.limit = opts.limit ?? 10;
    this.windowDays = opts.windowDays ?? 7;
    const handles = opts.handles ?? [];
    this.handleSet =
      handles.length > 0
        ? new Set(handles.map((h) => clean(h).replace(/^@/, '').toLowerCase()))
        : null;
    this.ranking = opts.ranking ?? 'popularity';
    this.baselineWindowDays = opts.baselineWindowDays ?? this.windowDays;
    this.minViews = opts.minViews ?? 1;
    this.minBaselineCount = opts.minBaselineCount ?? 2;
  }

  private filterHandles(rows: TweetRow[]): TweetRow[] {
    const set = this.handleSet;
    if (!set) return rows;
    return rows.filter((r) => set.has(r.author_handle.toLowerCase()));
  }

  async fetch(): Promise<SourceAgentResult> {
    const candidates = this.filterHandles(
      this.db.listTweets({ sinceIso: windowSinceIso(this.windowDays) }),
    );
    const topics =
      this.ranking === 'authorHype'
        ? this.authorHypeTopics(candidates)
        : this.popularityTopics(candidates);
    return { agent: this.name, topics };
  }

  private popularityTopics(rows: readonly TweetRow[]): TrendingTopic[] {
    return rankByPopularity(rows)
      .slice(0, this.limit)
      .map((r) => {
        const flat = r.text.replace(/\s+/g, ' ');
        return {
          title: flat.slice(0, 120),
          description: flat.slice(0, 200),
          source: `twitter/${r.author_handle}`,
          url: r.url,
          hypeScore: Math.min(100, r.popularity),
          hypeReason: `${r.likes} likes, ${r.retweets} RT, ${r.views} views`,
          rawContent: r.text,
        };
      });
  }

  private authorHypeTopics(candidates: readonly TweetRow[]): TrendingTopic[] {
    // Baseline шире окна кандидатов — среднее по автору считается по отдельному запросу.
    const baselineRows =
      this.baselineWindowDays > this.windowDays
        ? this.filterHandles(
            this.db.listTweets({ sinceIso: windowSinceIso(this.baselineWindowDays) }),
          )
        : candidates;
    return rankByAuthorHype(candidates, {
      baselineRows,
      minViews: this.minViews,
      minBaselineCount: this.minBaselineCount,
    })
      .slice(0, this.limit)
      .map((r) => {
        const flat = r.text.replace(/\s+/g, ' ');
        return {
          title: flat.slice(0, 120),
          description: flat.slice(0, 200),
          source: `twitter/${r.author_handle}`,
          url: r.url,
          hypeScore: authorViewHypeScore(r.viewsRatio),
          hypeReason: `views ${r.views} · avg ${Math.round(r.authorAvgViews)} · ×${r.viewsRatio.toFixed(1)}`,
          rawContent: r.text,
        };
      });
  }
}
