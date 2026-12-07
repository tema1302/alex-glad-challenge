// «Свежее в канале» на лендинге: парсинг публичной веб-версии Telegram-канала
// (t.me/s/<username>) без Bot API и без внешних зависимостей — только netFetch
// из chokepoint и regex. Разметка t.me/s стабильна годами: каждое сообщение —
// блок с data-post="<канал>/<id>", внутри datetime и tgme_widget_message_text.
// Деликатная деградация обязательна: канал недоступен (сеть/прокси/блокировка)
// → { ok: false }, лендинг просто не рисует секцию.
//
// Рендер не блокируется сетью: успех свеж 10 мин, stale отдаётся до 24 ч с
// фоновым обновлением (stale-while-revalidate), ошибка/пустая разметка держат
// негативный кэш 60 с — он же глушит фоновый refresh stale-кэша. Холодный кэш
// ждёт сеть не дольше coldBudgetMs (~300 мс);
// не успели — { ok: false } сразу, а поздний ответ дозаполняет кэш для
// следующего запроса. Параллельные вызовы делят один in-flight fetch.
import 'server-only';
import { netFetch } from './challenge';

export interface ChannelPost {
  id: number;
  url: string;
  dateIso: string;
  text: string;
}

export type ChannelPreview =
  | { ok: true; posts: ChannelPost[] }
  | { ok: false };

const ENTITIES: Record<string, string> = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  '#39': "'",
};

/** HTML блока текста → читаемый текст: <br> → перенос, теги долой, энтити → символы. */
export function messageHtmlToText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#?\w+);/g, (m, name: string) => ENTITIES[name] ?? m)
    .replace(/[ \t]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

/**
 * Достаёт последние посты из HTML t.me/s/<username>. Посты без текста
 * (фото-без-подписи, сервисные) пропускаются. Результат — новые первыми.
 */
export function parseChannelHtml(html: string, username: string, limit = 4): ChannelPost[] {
  const posts: ChannelPost[] = [];
  const marker = /data-post="([^"]+)"/g;
  const starts: Array<{ id: number; index: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = marker.exec(html)) !== null) {
    const id = Number.parseInt(m[1].split('/')[1] ?? '', 10);
    if (Number.isFinite(id)) starts.push({ id, index: m.index });
  }
  for (let i = 0; i < starts.length; i++) {
    const block = html.slice(starts[i].index, i + 1 < starts.length ? starts[i + 1].index : undefined);
    const dt = /datetime="([^"]+)"/.exec(block);
    const textMatch = /<div class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/.exec(block);
    if (!dt || !textMatch) continue;
    const text = messageHtmlToText(textMatch[1]);
    if (text.length === 0) continue;
    posts.push({
      id: starts[i].id,
      url: `https://t.me/${username.replace(/^@/, '')}/${starts[i].id}`,
      dateIso: dt[1],
      text,
    });
  }
  return posts.sort((a, b) => b.id - a.id).slice(0, Math.max(limit, 0));
}

export interface ChannelPreviewDeps {
  /** Скачивает HTML веб-версии канала (по умолчанию — netFetch через chokepoint). */
  fetcher?: (url: string) => Promise<string>;
  now?: () => number;
  /** Свежесть успешного кэша: моложе — отдаём без сети. */
  okTtlMs?: number;
  /** Окно негативного кэша после ошибки/пустой разметки. */
  failTtlMs?: number;
  /** Бюджет ожидания сети на критическом пути (холодный кэш), мс. */
  coldBudgetMs?: number;
  /** Сколько можно отдавать протухший успешный кэш, обновляя его в фоне. */
  staleTtlMs?: number;
}

export function createChannelPreview(username: string, deps: ChannelPreviewDeps = {}) {
  const {
    fetcher = async (url: string) => {
      const resp = await netFetch(url, { label: 'телеграм-канал', timeoutMs: 6000 });
      return resp.text();
    },
    now = () => Date.now(),
    okTtlMs = 10 * 60_000,
    failTtlMs = 60_000,
    coldBudgetMs = 300,
    staleTtlMs = 24 * 60 * 60_000,
  } = deps;

  const url = `https://t.me/s/${username.replace(/^@/, '')}`;
  let cache: { at: number; posts: ChannelPost[] } | null = null;
  let failedAt: number | null = null;
  // Общий fetch для параллельных вызовов: второй вызов не идёт в сеть повторно.
  let inflight: Promise<void> | null = null;

  /** Один сетевой прогон с заполнением кэша. Не бросает: ошибка уходит в failedAt. */
  function refresh(): Promise<void> {
    if (inflight) return inflight;
    const run = (async (): Promise<void> => {
      try {
        const html = await fetcher(url);
        const posts = parseChannelHtml(html, username);
        if (posts.length === 0) {
          failedAt = now();
          return;
        }
        cache = { at: now(), posts };
        failedAt = null;
      } catch {
        // Наружу не отдаём ни URL, ни тело ответа, ни текст ошибки.
        failedAt = now();
      }
    })();
    inflight = run;
    void run.then(
      () => {
        if (inflight === run) inflight = null;
      },
      () => {
        if (inflight === run) inflight = null;
      },
    );
    return run;
  }

  /** true — прогон завершился в бюджет; false — бюджет истёк, прогон доигрывает в фоне. */
  function withinBudget(p: Promise<void>, ms: number): Promise<boolean> {
    if (ms <= 0) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve(false);
      }, ms);
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(true);
      };
      p.then(finish, finish);
    });
  }

  return async function getChannelPreview(): Promise<ChannelPreview> {
    const t = now();

    if (cache) {
      const age = t - cache.at;
      if (age < okTtlMs) return { ok: true, posts: cache.posts };
      if (age < staleTtlMs) {
        // Негативный кэш сильнее stale-while-revalidate: пока окно failTtlMs
        // не истекло, не дёргаем сеть повторно, а отдаём пригодный stale.
        if (failedAt !== null && t - failedAt < failTtlMs) {
          return { ok: true, posts: cache.posts };
        }
        // Stale-while-revalidate: отдаём сразу, сеть доигрывает в фоне.
        void refresh();
        return { ok: true, posts: cache.posts };
      }
      // Слишком старый кэш не показываем: идём по холодному пути (ниже),
      // а после прогона проверяем, стал ли он свежим.
    }

    if (failedAt !== null && t - failedAt < failTtlMs) return { ok: false };

    const settled = await withinBudget(refresh(), coldBudgetMs);
    // Разница now() - cache.at отсекает протухший кэш, если прогон не удался.
    if (settled && cache && now() - cache.at < okTtlMs) {
      return { ok: true, posts: cache.posts };
    }
    return { ok: false };
  };
}

/** Синглтон для лендинга. */
export const getChannelPreview = createChannelPreview('@artemiyartel');
