// /blog/scout — source-агенты (RSS/соцсети-форумы/TG/X) → оркестратор (день 28, web P4b).
// 'use client': форма (query/hours/topK/Forum/TG/X/llm) → SSE (start/[twitter]/sources → done/error).
// runSourceAgents без onProgress → прогресс = индикатор «работаю». В done — финальный топ
// оркестратора + сводка по агентам с темами-кандидатами. НИКАКИХ импортов core/.
'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { SseBlogScoutEvent } from '../../../lib/shared/sse';
import { intFieldError, NUMBER_FIELD_LIMITS, TWEET_HANDLE_RE } from '../../../lib/shared/forms';
import { Button } from '../../components/ui/Button';
import { Card } from '../../components/ui/Card';
import { SectionHead } from '../../components/ui/SectionHead';
import { Field, INPUT_CLASS } from '../../components/ui/Field';
import { IconPlay } from '../../components/ui/icons';

type Llm = 'local' | 'cloud';

interface RankedTopic {
  title: string;
  source: string;
  hypeScore: number;
  hypeReason: string;
  orchestratorScore: number;
  orchestratorReason: string;
  url: string | null;
}
interface AgentTopic {
  title: string;
  url: string | null;
  source: string;
}
interface AgentSummary {
  agent: string;
  count: number;
  error: string | null;
  topics?: AgentTopic[];
}

interface BlogOption {
  slug: string;
  name: string;
}

// X/Twitter handles: split по запятой/пробелам/переводам строк, снять один
// ведущий '@'; дедуп без учёта регистра (в X handle регистронезависим).
function parseTwitterHandles(raw: string): string[] {
  const seen = new Set<string>();
  const handles: string[] = [];
  for (const part of raw.split(/[\s,]+/)) {
    const handle = part.trim().replace(/^@/, '');
    if (!handle) continue;
    const key = handle.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    handles.push(handle);
  }
  return handles;
}

const AGENT_LABELS: Record<string, string> = {
  rss: 'RSS',
  forum: 'Форумы',
  telegram: 'Telegram',
  twitter: 'X (Twitter)',
};
const agentLabel = (agent: string): string => AGENT_LABELS[agent] ?? agent;

// SSE-стадия сервера → честная подпись (sources — сбор RSS/форумов/TG + оркестратор,
// а не «X всё ещё грузится»).
function stageLabel(step: 'start' | 'twitter' | 'sources' | null): string {
  switch (step) {
    case 'twitter':
      return 'Загружаю посты из X…';
    case 'sources':
      return 'Собираю RSS, форумы и Telegram…';
    default:
      return 'Scout работает… (RSS/соцсети/+TG параллельно → оркестратор)';
  }
}

// Кликабельные примеры: подставляют запрос в поле, чтобы не набирать вручную.
const QUERY_EXAMPLES = [
  'Футбольные новости мужского футбола АПЛ и Челси',
  'Продвинутая статистика по Челси',
  'Трансферы АПЛ: Челси, Арсенал, Ливерпуль',
  'xG и форма команд в АПЛ',
] as const;

export default function BlogScoutPage() {
  const [blogs, setBlogs] = useState<BlogOption[]>([]);
  const [blog, setBlog] = useState('');
  const [query, setQuery] = useState('');
  // number-draft (S4): строка до отправки — очистка не «отскакивает», ошибка
  // видна сразу; пустое поле не уходит в body (дефолт сервера). Границы — из
  // scoutOptsSchema (NUMBER_FIELD_LIMITS).
  const [hours, setHours] = useState('24');
  const [topK, setTopK] = useState('3');
  const hoursError = intFieldError(hours, { ...NUMBER_FIELD_LIMITS.hours, label: 'Часов' });
  const topKError = intFieldError(topK, { ...NUMBER_FIELD_LIMITS.topK, label: 'Топ (topK)' });
  const [enableForum, setEnableForum] = useState(true);
  const [enableTelegram, setEnableTelegram] = useState(false);
  const [enableTwitter, setEnableTwitter] = useState(false);
  const [twitterHandles, setTwitterHandles] = useState('');
  const [twitterRefresh, setTwitterRefresh] = useState(true);
  // Парсинг и валидация на клиенте — зеркало scoutOptsSchema (TWEET_HANDLE_RE,
  // max 5), чтобы не гонять заведомо 400-й запрос; сервер валидирует повторно.
  const twitterHandlesList = parseTwitterHandles(twitterHandles);
  const twitterError = ((): string | null => {
    if (!enableTwitter) return null;
    if (twitterHandlesList.length === 0) return 'Добавьте хотя бы одного блогера';
    if (twitterHandlesList.length > 5) return 'Блогеров X — не больше 5';
    const invalid = twitterHandlesList.find((h) => !TWEET_HANDLE_RE.test(h));
    if (invalid) return `Handle «${invalid}»: 1–15 символов, латиница/цифры/_, без @`;
    return null;
  })();
  const paramsInvalid = hoursError !== null || topKError !== null || twitterError !== null;
  const [llm, setLlm] = useState<Llm>('cloud');

  const [running, setRunning] = useState(false);
  const [stage, setStage] = useState<'start' | 'twitter' | 'sources' | null>(null);
  const [ranked, setRanked] = useState<RankedTopic[]>([]);
  const [agents, setAgents] = useState<AgentSummary[]>([]);
  const [error, setError] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);

  const [blogsError, setBlogsError] = useState(false);

  // S6: селектор блогов — сбой загрузки виден и повторяем (канон news/digest),
  // а не «блогов нет» из молчаливого catch. ?blog= применяем при успехе.
  const loadBlogs = useCallback(async () => {
    setBlogsError(false);
    try {
      const r = await fetch('/api/blogs');
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = (await r.json()) as { blogs?: BlogOption[] };
      const list = j.blogs ?? [];
      setBlogs(list);
      const fromQuery = new URLSearchParams(window.location.search).get('blog') ?? '';
      if (fromQuery && list.some((b) => b.slug === fromQuery)) setBlog(fromQuery);
    } catch {
      setBlogs([]);
      setBlogsError(true);
    }
  }, []);

  useEffect(() => {
    void loadBlogs();
  }, [loadBlogs]);

  const reset = (): void => {
    setRanked([]);
    setAgents([]);
    setError(null);
    setStage(null);
  };

  const run = useCallback(async () => {
    if (running || paramsInvalid) return;
    reset();
    setRunning(true);
    const ac = new AbortController();
    abortRef.current = ac;

    const handle = (ev: SseBlogScoutEvent): void => {
      switch (ev.type) {
        case 'stage':
          setStage(ev.step);
          break;
        case 'done':
          setRanked(ev.ranked);
          setAgents(ev.agents);
          break;
        case 'error':
          setError(ev.message);
          break;
      }
    };

    const handles = parseTwitterHandles(twitterHandles);

    try {
      const resp = await fetch('/api/blog/scout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(hours !== '' ? { hours: Number(hours) } : {}),
          ...(topK !== '' ? { topK: Number(topK) } : {}),
          ...(blog ? { blog } : {}),
          query: query.trim() || undefined,
          enableForum,
          enableTelegram,
          enableTwitter,
          ...(enableTwitter && handles.length > 0 ? { twitterHandles: handles } : {}),
          ...(enableTwitter
            ? { twitterRefresh, twitterRanking: 'authorHype', twitterWindowDays: 3 }
            : {}),
          llm,
        }),
        signal: ac.signal,
      });
      if (!resp.ok || !resp.body) {
        const txt = await resp.text().catch(() => '');
        setError(`HTTP ${resp.status}: ${txt.slice(0, 200)}`);
        return;
      }
      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let sep: number;
        while ((sep = buf.indexOf('\n\n')) >= 0) {
          const raw = buf.slice(0, sep).trim();
          buf = buf.slice(sep + 2);
          if (!raw.startsWith('data:')) continue;
          const dataLine = raw.slice(5).trim();
          if (!dataLine) continue;
          let ev: SseBlogScoutEvent;
          try {
            ev = JSON.parse(dataLine) as SseBlogScoutEvent;
          } catch {
            continue;
          }
          handle(ev);
        }
      }
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') {
        setError('Остановлено');
      } else {
        setError(e instanceof Error ? e.message : 'request failed');
      }
    } finally {
      setRunning(false);
      abortRef.current = null;
    }
  }, [
    query,
    hours,
    topK,
    enableForum,
    enableTelegram,
    enableTwitter,
    twitterHandles,
    twitterRefresh,
    llm,
    blog,
    paramsInvalid,
    running,
  ]);

  const cancel = (): void => {
    abortRef.current?.abort();
  };

  return (
    <div className="space-y-6">
      <SectionHead
        code="blog · scout"
        title="Scout: темы из RSS, соцсетей и X (Twitter)"
        description="Этап 1 пайплайна: RSS, Mastodon, Lemmy, Sports.ru и публичные посты блогеров в X (Twitter) собирают темы параллельно, оркестратор выбирает финальный топ под запрос — без написания поста."
      />

      <Card label="Параметры сбора">
        {/* <form> (S4): Enter в «Запросе» = «Запустить»; параметры — Field
            (label↔контрол), «Запрос» остаётся textbox (не searchbox). */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void run();
          }}
        >
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
              <Field id="scout-blog" label="Блог" className="col-span-2">
                <select
                  className={`w-full ${INPUT_CLASS}`}
                  value={blog}
                  onChange={(e) => setBlog(e.target.value)}
                  disabled={running}
                >
                  <option value="">— без блога —</option>
                  {blogs.map((b) => (
                    <option key={b.slug} value={b.slug}>{b.name}</option>
                  ))}
                </select>
              </Field>

              {blogsError ? (
                <p className="col-span-2 text-xs text-err sm:col-span-5">
                  Не удалось загрузить блоги —{' '}
                  <button type="button" className="text-accent" onClick={() => void loadBlogs()}>
                    обновить блоги
                  </button>
                </p>
              ) : null}

              <Field id="scout-hours" label="Часов" hint="1–168" error={hoursError ?? undefined}>
                <input
                  className={`w-full ${INPUT_CLASS}`}
                  type="number"
                  min={1}
                  max={168}
                  value={hours}
                  onChange={(e) => setHours(e.target.value)}
                  disabled={running}
                />
              </Field>

              <Field id="scout-topk" label="Топ (topK)" hint="1–10" error={topKError ?? undefined}>
                <input
                  className={`w-full ${INPUT_CLASS}`}
                  type="number"
                  min={1}
                  max={10}
                  value={topK}
                  onChange={(e) => setTopK(e.target.value)}
                  disabled={running}
                />
              </Field>

              <Field id="scout-llm" label="LLM" className="col-span-2 sm:col-span-1">
                <select
                  className={`w-full ${INPUT_CLASS}`}
                  value={llm}
                  onChange={(e) => setLlm(e.target.value as Llm)}
                  disabled={running}
                >
                  <option value="cloud">cloud</option>
                  <option value="local">local (Ollama)</option>
                </select>
              </Field>
            </div>

            <div>
              <Field id="scout-query" label="Запрос">
                <input
                  className={`w-full ${INPUT_CLASS}`}
                  type="text"
                  placeholder="Например: футбольные новости АПЛ и Челси"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  disabled={running}
                />
              </Field>
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                <span className="text-xs text-dim">Примеры:</span>
                {QUERY_EXAMPLES.map((example) => (
                  <button
                    key={example}
                    type="button"
                    onClick={() => setQuery(example)}
                    disabled={running}
                    className="rounded-full border border-line-strong px-2.5 py-1 text-left text-xs text-dim transition-colors duration-fast hover:border-accent-dim hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-dim disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {example}
                  </button>
                ))}
              </div>
            </div>

            {/* Поле handles/refresh — выше action-row: inline-ошибка видна рядом с CTA,
                а не под кнопками. */}
            {enableTwitter && (
              <div className="space-y-2 rounded-md border border-line-strong/60 p-3">
                <Field
                  id="scout-twitter-handles"
                  label="Блогеры X через запятую"
                  hint="Сравниваем просмотры постов за 3 дня со средним по этому блогеру; в список — только выше среднего"
                  error={twitterError ?? undefined}
                >
                  <input
                    className={`w-full ${INPUT_CLASS}`}
                    type="text"
                    placeholder="markrstats, FabrizioRomano"
                    value={twitterHandles}
                    onChange={(e) => setTwitterHandles(e.target.value)}
                    disabled={running}
                  />
                </Field>
                <label className="flex items-center gap-1.5 text-sm text-ink">
                  <input
                    type="checkbox"
                    checked={twitterRefresh}
                    onChange={(e) => setTwitterRefresh(e.target.checked)}
                    disabled={running}
                  />
                  Обновить из X перед прогоном
                </label>
              </div>
            )}

            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex flex-wrap items-center gap-4 text-sm text-ink">
                <label className="flex items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={enableForum}
                    onChange={(e) => setEnableForum(e.target.checked)}
                    disabled={running}
                  />
                  Соцсети/форумы
                </label>
                <label className="flex items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={enableTelegram}
                    onChange={(e) => setEnableTelegram(e.target.checked)}
                    disabled={running}
                  />
                  TG
                </label>
                <label className="flex items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={enableTwitter}
                    onChange={(e) => setEnableTwitter(e.target.checked)}
                    disabled={running}
                  />
                  X (Twitter)
                </label>
              </div>

              <div className="flex flex-col gap-2 sm:flex-row">
                <Button
                  variant="primary"
                  icon={<IconPlay />}
                  loading={running}
                  type="submit"
                  disabled={running || paramsInvalid}
                  className="w-full sm:w-auto"
                >
                  Запустить
                </Button>
                {/* «Стоп» — регресс-стоп: активна во время стрима, без loading. */}
                <Button variant="ghost" onClick={cancel} disabled={!running} className="w-full sm:w-auto">
                  Стоп
                </Button>
              </div>
            </div>
          </div>
        </form>
        <p className="mt-3 text-xs leading-relaxed text-dim">
          Соцсети/форумы: Mastodon + Lemmy + Sports.ru. TG требует настроенной MTProto-сессии и по
          умолчанию выключен; прогон ходит в RSS/соцсети + LLM. X: публичные посты блогеров, окно
          3 дня.
        </p>
      </Card>

      {running && (
        <Card>
          <div className="flex items-center gap-2 font-mono text-xs text-dim">
            <span
              className="spin inline-block h-3 w-3 rounded-full border border-line-strong border-t-accent"
              aria-hidden
            />
            {stageLabel(stage)}
          </div>
        </Card>
      )}

      {error && (
        <section className="rounded-md border border-err/40 bg-err/10 p-3 text-sm text-err">
          {error}
        </section>
      )}

      {agents.length > 0 && (
        <Card label={`Агенты-источники (${agents.length})`}>
          <p className="mb-2 text-xs text-dim">
            Кандидаты до оркестратора; кликните агента, чтобы увидеть темы.
          </p>
          <ul className="space-y-1 text-sm">
            {agents.map((a) => (
              <li key={a.agent}>
                <details>
                  <summary className="flex cursor-pointer flex-wrap items-center gap-2">
                    <span className="font-medium text-ink">{agentLabel(a.agent)}</span>
                    <span className="text-dim">кандидатов: {a.count}</span>
                    {a.error && <span className="text-xs text-err">ошибка: {a.error}</span>}
                  </summary>
                  {a.topics && a.topics.length > 0 ? (
                    <>
                      <ul className="mt-1 space-y-1 pl-4">
                        {a.topics.map((t, i) => (
                          <li key={i} className="text-xs">
                            <span className="text-ink">{t.title}</span>{' '}
                            <span className="text-dim">({t.source})</span>
                            {t.url && (
                              <>
                                {' '}
                                <a
                                  href={t.url}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="text-accent hover:underline"
                                >
                                  открыть ↗
                                </a>
                              </>
                            )}
                          </li>
                        ))}
                      </ul>
                      {a.topics.length < a.count && (
                        <p className="mt-1 pl-4 text-xs text-dim">
                          показаны первые {a.topics.length} из {a.count}
                        </p>
                      )}
                    </>
                  ) : (
                    <p className="mt-1 pl-4 text-xs text-dim">темы не переданы</p>
                  )}
                </details>
              </li>
            ))}
          </ul>
        </Card>
      )}

      {ranked.length > 0 && (
        <Card label={`Топ оркестратора (${ranked.length})`}>
          <ol className="space-y-2 text-sm">
            {ranked.map((t, i) => (
              <li key={i}>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-dim">[{i}]</span>
                  <span className="text-xs font-mono text-accent">{t.orchestratorScore}</span>
                  <span className="text-xs text-dim">({t.source})</span>
                  <span className="font-medium text-ink">{t.title}</span>
                  {t.url && (
                    <a
                      href={t.url}
                      target="_blank"
                      rel="noreferrer"
                      className="text-xs text-accent hover:underline"
                    >
                      источник ↗
                    </a>
                  )}
                </div>
                <p className="mt-0.5 text-xs text-dim">{t.orchestratorReason}</p>
                {t.hypeReason && (
                  <p className="text-xs text-dim">
                    накал [{t.hypeScore}]: {t.hypeReason}
                  </p>
                )}
              </li>
            ))}
          </ol>
        </Card>
      )}

      {!running && ranked.length === 0 && !error && (
        <p className="text-sm text-dim">
          Настройте источники и нажмите «Запустить». Оркестратор вернёт топ тем — без записи поста.
          Запрос можно не набирать: выберите пример выше.
        </p>
      )}
    </div>
  );
}
