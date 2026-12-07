// Прогон календарного расписания блогов (Сб/Вс, фиксированное локальное время).
// Отличается от AutomationRunner: там свежие RSS-новости каждые N минут, здесь —
// пост по теме расписания независимо от новостей. Слоты идемпотентны: повторный
// тик не создаёт дубль, ошибка ретраится до MAX_ATTEMPTS (blogSchedule.ts).
// DI: blogDb/store/client/getRule/publish/calendar инжектятся — тесты без сети и TG.
//
// Schedule-путь (K5): preset и custom schedule-задачи собираются раннером через
// assembleSchedulePrompt + buildSchedulePrompt + client.chat; TopicPostWriter
// для schedule-пути НЕ используется (manual-путь байт-в-байт). Preset (verbatim):
// календарь fail-closed ДО генерации, серверное напутствие, cleanPostPlain,
// validateChurchPost + один corrective-retry → черновик+warning без публикации.
// runNow — manual-слот (manual:<id>:<epochMs>), всегда черновик (forceDraft).

import { createHash } from 'node:crypto';

import type { LlmClient } from '../client.js';
import type { AutomationRuleRow } from '../automation.js';
import type { BlogDb, BlogRow } from '../db.js';
import { DEFAULT_BLOG_SLUG } from '../db.js';
import type { ProfileManager } from '../profile.js';
import type { BlogScheduleRow, BlogScheduleStore, ScheduleSlot } from '../blogSchedule.js';
import { ScheduleConflictError, ScheduleNotFoundError, localClock } from '../blogSchedule.js';
import { CHURCH_BLESSINGS } from '../churchSchedulePresets.js';
import { resolveBlogAgentPrompt, applyPromptVars } from '../blogAgentPrompts.js';
import { msg, type ChatParams } from '../types.js';
import { getLlmModelAllowlist } from '../env.js';
import {
  ChurchCalendarError,
  createChurchCalendarLookup,
  formatChurchDayBlock,
  loadChurchCalendar,
  type ChurchCalendarLookup,
} from '../churchCalendar.js';
import { loadBlogProfile } from './automationRun.js';
import { publishPost, type PublishResult } from './telegram.js';
import { cleanPost } from './postWriter.js';
import { TOPIC_VARIANTS } from './topicWriter.js';
import { buildSchedulePrompt, recentExcerpt } from './schedulePrompt.js';
import {
  churchValidationVerdict,
  cleanPostPlain,
  isWarnedChurchVerdict,
  pickBlessing,
  seedFromKey,
  validateChurchPost,
} from './churchPost.js';

/** Публикация поста расписания: контент + блог + id созданного поста. */
export type SchedulePublish = (
  content: string,
  blog: BlogRow,
  postId: number,
) => Promise<PublishResult>;

export interface BlogScheduleRunnerOptions {
  readonly blogDb: BlogDb;
  readonly store: BlogScheduleStore;
  /**
   * LLM-клиент или per-task фабрика (web: pickTaskLlmClient(task.model)).
   * Обратно совместимо: zero-arg функции присваиваются. Local-модель задаётся
   * конструктором клиента в фабрике (Ollama игнорирует params.model).
   */
  readonly client: LlmClient | ((task: BlogScheduleRow) => LlmClient);
  readonly getRule: (blogId: number) => AutomationRuleRow | null;
  /** Публикация; по умолчанию publishPost(content, 'HTML', blogs.tg_chat_id). */
  readonly publish?: SchedulePublish;
  readonly profileDir?: string;
  readonly now?: () => Date;
  readonly windowMinutes?: number;
  /** Календарь; по умолчанию — production-файл (placeholder → fail-closed). */
  readonly calendar?: ChurchCalendarLookup;
}

export interface ScheduleRunOutcome {
  readonly scheduleId: number;
  readonly blogId: number;
  readonly slotKey: string;
  readonly status: 'success' | 'error';
  readonly postId: number | null;
  readonly message: string;
}

export interface BlogScheduleRunner {
  /** Обработать все due-слоты; ошибка одного слота не рвёт остальные. */
  runDue(): Promise<ScheduleRunOutcome[]>;
  /** Manual-прогон задачи (§4.6): всегда черновик, собственный manual-слот. */
  runNow(blogId: number, scheduleId: number): Promise<ScheduleRunOutcome>;
}

export interface SchedulePromptWhen {
  readonly localDate: string;
  readonly seedKey: string;
  readonly variantIndex?: number;
}

export type ScheduleCalendarStatus = 'ok' | 'missing' | 'pending' | 'not-required';

export interface AssembledSchedulePrompt {
  readonly system: string;
  readonly user: string;
  readonly renderMode: 'default' | 'verbatim';
  readonly channel: string;
  readonly topic: string;
  readonly blessing: string | null;
  readonly calendarStatus: ScheduleCalendarStatus;
  readonly instructionsHash: string;
}

/**
 * Резолвит зависимости промпта (base prompt, recent 8/14, blessing, календарь)
 * и вызывает buildSchedulePrompt. run: отсутствие календаря → ChurchCalendarError
 * ДО генерации (fail-closed). preview: catch → блок-статус, промпт собирается.
 * Одни входы → один промпт для раннера и schedule_preview.
 */
export function assembleSchedulePrompt(
  blogDb: BlogDb,
  blog: BlogRow,
  task: BlogScheduleRow,
  when: SchedulePromptWhen,
  calendar: ChurchCalendarLookup | null,
  mode: 'run' | 'preview',
  profile?: ProfileManager | null,
): AssembledSchedulePrompt {
  const renderMode: 'default' | 'verbatim' = task.preset_key != null ? 'verbatim' : 'default';
  const p = profile?.active ?? null;
  const channel = p?.канал ?? blog.name;
  const signature = p?.подпись ?? (blog.slug === DEFAULT_BLOG_SLUG ? '@lookatfacts' : '');
  const taboos = p?.табу ?? 'без мата, без политики';
  const language = p?.язык ?? 'русский';
  const styleLine = p?.стиль ? `Стиль: ${p.стиль}.` : '';
  const topic = task.title.trim() || task.topic.trim() || `Регулярный пост блога «${blog.name}»`;

  const resolved = resolveBlogAgentPrompt(blogDb, blog, 'post.topic');
  const basePrompt =
    (resolved.prompt
      ? applyPromptVars(resolved.prompt, {
          channel,
          topic,
          style: p?.стиль ?? '',
          language,
          taboos,
          signature,
        })
      : null) ??
    `Ты — автор Telegram-канала «${channel}». Пиши живым, человеческим языком, без канцелярита, штампов и пафоса. ${styleLine}`.trim();

  const contextPrompt = blog.context_prompt?.trim() || null;
  const variant = Math.min(Math.max(Math.trunc(when.variantIndex ?? 0), 0), TOPIC_VARIANTS.length - 1);
  const angleInstruction = renderMode === 'default' ? TOPIC_VARIANTS[variant].instruction : null;
  const instructions = task.instructions ?? '';

  // Полные тексты: окно 14 — ротация напутствия, первые 8 — anti-repeat excerpts.
  const recent = blogDb.recentPosts(14, blog.id);
  const recentExcerpts = recent.slice(0, 8).map((post) => recentExcerpt(post.content));
  const blessing =
    renderMode === 'verbatim'
      ? pickBlessing(
          recent.map((post) => ({ id: post.id, content: post.content })),
          CHURCH_BLESSINGS,
          seedFromKey(when.seedKey),
        )
      : null;

  let calendarBlock: string | null = null;
  let calendarStatus: ScheduleCalendarStatus = 'not-required';
  if (renderMode === 'verbatim') {
    if (mode === 'run') {
      if (!calendar) {
        throw new ChurchCalendarError('Церковный календарь недоступен (issue #353)', 'unavailable');
      }
      calendarBlock = formatChurchDayBlock(calendar.lookup(when.localDate));
      calendarStatus = 'ok';
    } else {
      try {
        if (!calendar) {
          throw new ChurchCalendarError('Церковный календарь недоступен (issue #353)', 'unavailable');
        }
        calendarBlock = formatChurchDayBlock(calendar.lookup(when.localDate));
        calendarStatus = 'ok';
      } catch (e) {
        if (!(e instanceof ChurchCalendarError)) throw e;
        calendarStatus = e.reason === 'pending' ? 'pending' : 'missing';
        calendarBlock = `Данные календаря на ${when.localDate} не утверждены/отсутствуют (issue #353). Прогон будет остановлен (fail-closed).`;
      }
    }
  }

  const { system, user } = buildSchedulePrompt({
    renderMode,
    basePrompt,
    channel,
    signature,
    taboos,
    language,
    contextPrompt,
    angleInstruction,
    instructions,
    calendarBlock,
    blessing,
    recentExcerpts,
    topic,
  });
  const instructionsHash = createHash('sha256').update(instructions).digest('hex').slice(0, 8);
  return { system, user, renderMode, channel, topic, blessing, calendarStatus, instructionsHash };
}

interface GeneratedPost {
  readonly content: string;
  readonly variant: number;
  readonly verdict: string | null;
  readonly violations: string[];
}

export function createBlogScheduleRunner(
  opts: BlogScheduleRunnerOptions,
): BlogScheduleRunner {
  const now = opts.now ?? (() => new Date());
  const resolveClient = (task: BlogScheduleRow): LlmClient =>
    typeof opts.client === 'function' ? opts.client(task) : opts.client;
  const publish: SchedulePublish =
    opts.publish ??
    ((content, blog) => publishPost(content, 'HTML', blog.tg_chat_id ?? undefined));

  // DI-календарь или ленивая загрузка production-файла (placeholder → null).
  let calendarCache: ChurchCalendarLookup | null | undefined;
  const resolveCalendar = (): ChurchCalendarLookup | null => {
    if (opts.calendar) return opts.calendar;
    if (calendarCache === undefined) {
      try {
        calendarCache = createChurchCalendarLookup(loadChurchCalendar());
      } catch (e) {
        if (!(e instanceof ChurchCalendarError)) throw e;
        calendarCache = null;
      }
    }
    return calendarCache;
  };

  async function runSlot(
    slot: ScheduleSlot,
    runId: number,
    profile: ProfileManager | null,
    blog: BlogRow,
    forceDraft = false,
  ): Promise<ScheduleRunOutcome> {
    let postId: number | null = null;
    const startedAt = Date.now();
    const task = slot.schedule;
    try {
      // Membership fail-closed: изменившийся allowlist → run=error, поста нет.
      if (task.model != null && !getLlmModelAllowlist().includes(task.model)) {
        throw new Error(`Модель задачи не в allowlist: ${task.model}`);
      }
      const client = resolveClient(task);
      const calendar = resolveCalendar();
      const first = assembleSchedulePrompt(
        opts.blogDb,
        blog,
        task,
        { localDate: slot.localDate, seedKey: slot.slotKey },
        calendar,
        'run',
        profile,
      );
      const count = Math.min(Math.max(Math.trunc(task.variants), 1), TOPIC_VARIANTS.length);
      const generated: GeneratedPost[] = [];
      for (let i = 0; i < count; i++) {
        const assembled =
          i === 0
            ? first
            : assembleSchedulePrompt(
                opts.blogDb,
                blog,
                task,
                { localDate: slot.localDate, seedKey: slot.slotKey, variantIndex: i },
                calendar,
                'run',
                profile,
              );
        // verbatim: фиксированная 0.7 без ротации; default — как сегодня.
        const temperature =
          assembled.renderMode === 'verbatim' ? 0.7 : Math.min(0.7 + i * 0.12, 0.94);
        const params: ChatParams = { temperature, maxTokens: 2000 };
        // cloud: bare-id в params.model; local: параметр безвреден (игнорируется).
        if (task.model != null) params.model = task.model.slice(task.model.indexOf(':') + 1);

        let content = await client.chat([msg.system(assembled.system), msg.user(assembled.user)], params);
        let violations: string[] = [];
        if (assembled.renderMode === 'verbatim') {
          content = cleanPostPlain(content);
          const blessing = assembled.blessing ?? '';
          let check = validateChurchPost(content, { blessing, channel: assembled.channel });
          if (!check.ok) {
            // Один corrective-retry: тот же system + user-блок нарушений.
            const correctiveUser =
              `${assembled.user}\n\n=== НАРУШЕНИЯ (исправь все) ===\n${check.violations.join(', ')}\n` +
              `Заверши пост ровно фразой: ${blessing}`;
            content = cleanPostPlain(
              await client.chat([msg.system(assembled.system), msg.user(correctiveUser)], params),
            );
            check = validateChurchPost(content, { blessing, channel: assembled.channel });
          }
          violations = check.violations;
        } else {
          // Custom schedule-задача: легаси-очистка с шапкой канала (как manual-путь).
          content = cleanPost(content, assembled.channel);
        }
        generated.push({
          content,
          variant: i,
          verdict: assembled.renderMode === 'verbatim' ? churchValidationVerdict(violations) : null,
          violations,
        });
      }
      const ids = generated.map((g) =>
        opts.blogDb.insertPost(g.content, null, g.verdict, blog.id, first.topic, g.variant),
      );
      postId = ids[0] ?? null;

      // ADR-6/D7: override задачи → правило блога → 0; warning-verdict блокирует.
      const rule = opts.getRule(blog.id);
      const override = task.auto_publish ?? rule?.auto_publish ?? 0;
      const firstViolations = generated[0]?.violations ?? [];
      let published = false;
      if (!forceDraft && override === 1 && firstViolations.length === 0) {
        const pub = await publish(generated[0].content, blog, ids[0]);
        if (!pub.ok) throw new Error(`Публикация не удалась: ${pub.error ?? 'unknown'}`);
        published = true;
      }

      const durationMs = Date.now() - startedAt;
      const base = `Создано вариантов: ${ids.length}${
        published ? '; первый опубликован в TG' : ' (черновики)'
      }`;
      const warn = firstViolations.length > 0 ? `; warning: ${firstViolations.join(',')}` : '';
      const meta = `; model=${task.model ?? 'default'}; calendar=${first.calendarStatus}; instructions=${first.instructionsHash}; durationMs=${durationMs}`;
      const message = `${base}${warn}${meta}`.slice(0, 500);
      opts.store.finish(runId, 'success', postId, message, now());
      return {
        scheduleId: task.id,
        blogId: slot.blogId,
        slotKey: slot.slotKey,
        status: 'success',
        postId,
        message,
      };
    } catch (e) {
      const message = (e instanceof Error ? e.message : String(e)).slice(0, 500);
      opts.store.finish(runId, 'error', postId, message, now());
      return {
        scheduleId: task.id,
        blogId: slot.blogId,
        slotKey: slot.slotKey,
        status: 'error',
        postId,
        message,
      };
    }
  }

  /**
   * Ретрай после сбоя публикации: пост уже создан, заново генерировать не нужно
   * (иначе каждый тик плодил бы дубликаты черновиков). Генерация повторяется
   * только если предыдущая попытка не дошла до вставки поста.
   * Warned-черновик (church-validation warning) не публикуется даже при override=1.
   */
  async function retryExistingPost(
    slot: ScheduleSlot,
    runId: number,
    postId: number,
    blog: BlogRow,
    forceDraft = false,
  ): Promise<ScheduleRunOutcome> {
    try {
      const post = opts.blogDb.getPost(postId);
      if (!post) throw new Error('Ранее созданный пост не найден');
      const rule = opts.getRule(blog.id);
      const override = slot.schedule.auto_publish ?? rule?.auto_publish ?? 0;
      const warned = isWarnedChurchVerdict(post.verdict);
      let published = false;
      if (!forceDraft && override === 1 && !warned) {
        const pub = await publish(post.content, blog, post.id);
        if (!pub.ok) throw new Error(`Публикация не удалась: ${pub.error ?? 'unknown'}`);
        published = true;
      }
      const message = published
        ? 'Ранее созданный вариант опубликован в TG'
        : warned
          ? 'Черновик уже создан (warning валидации, публикация заблокирована)'
          : 'Черновик уже создан (без автопубликации)';
      opts.store.finish(runId, 'success', post.id, message, now());
      return {
        scheduleId: slot.schedule.id,
        blogId: slot.blogId,
        slotKey: slot.slotKey,
        status: 'success',
        postId: post.id,
        message,
      };
    } catch (e) {
      const message = (e instanceof Error ? e.message : String(e)).slice(0, 500);
      opts.store.finish(runId, 'error', postId, message, now());
      return {
        scheduleId: slot.schedule.id,
        blogId: slot.blogId,
        slotKey: slot.slotKey,
        status: 'error',
        postId,
        message,
      };
    }
  }

  return {
    async runDue(): Promise<ScheduleRunOutcome[]> {
      const slots = opts.store.due(now(), opts.windowMinutes ?? 180);
      const out: ScheduleRunOutcome[] = [];
      for (const slot of slots) {
        const runId = opts.store.claim(slot, now());
        if (runId === null) continue;

        const blog = opts.blogDb.getBlog(slot.blogId);
        if (!blog) {
          const message = `Блог ${slot.blogId} не найден`;
          opts.store.finish(runId, 'error', null, message, now());
          out.push({
            scheduleId: slot.schedule.id,
            blogId: slot.blogId,
            slotKey: slot.slotKey,
            status: 'error',
            postId: null,
            message,
          });
          continue;
        }
        if (blog.archived_at) {
          const message = `Блог «${blog.name}» в архиве — слот пропущен`;
          opts.store.finish(runId, 'error', null, message, now());
          out.push({
            scheduleId: slot.schedule.id,
            blogId: slot.blogId,
            slotKey: slot.slotKey,
            status: 'error',
            postId: null,
            message,
          });
          continue;
        }

        const claimed = opts.store.getRun(runId);
        if (claimed?.post_id != null && opts.blogDb.getPost(claimed.post_id)) {
          out.push(await retryExistingPost(slot, runId, claimed.post_id, blog));
          continue;
        }

        const profile = loadBlogProfile(opts.profileDir, blog);
        out.push(await runSlot(slot, runId, profile, blog));
      }
      return out;
    },

    async runNow(blogId: number, scheduleId: number): Promise<ScheduleRunOutcome> {
      const task = opts.store.getSchedule(blogId, scheduleId);
      if (!task) throw new ScheduleConflictError(`Задача расписания ${scheduleId} не найдена`);
      if (task.enabled !== 1) throw new ScheduleConflictError(`Задача расписания ${scheduleId} выключена`);
      const blog = opts.blogDb.getBlog(blogId);
      if (!blog) throw new ScheduleNotFoundError(`Блог ${blogId} не найден`);
      if (blog.archived_at) throw new ScheduleConflictError(`Блог «${blog.name}» в архиве`);

      // Manual-слот не занимает календарный: собственный ключ и бюджет попыток.
      const slot: ScheduleSlot = {
        schedule: task,
        blogId,
        slotKey: `manual:${scheduleId}:${now().getTime()}`,
        localDate: localClock(now(), task.timezone).date,
      };
      const runId = opts.store.claim(slot, now());
      if (runId === null) {
        throw new ScheduleConflictError('Manual-слот уже выполняется или лимит попыток исчерпан');
      }
      const profile = loadBlogProfile(opts.profileDir, blog);
      // forceDraft=true: publish не вызывается никогда, независимо от task/rule.
      return runSlot(slot, runId, profile, blog, true);
    },
  };
}
