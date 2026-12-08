// Прогон календарного расписания блогов (Сб/Вс, фиксированное локальное время).
// Отличается от AutomationRunner: там свежие RSS-новости каждые N минут, здесь —
// пост по теме расписания независимо от новостей. Слоты идемпотентны: повторный
// тик не создаёт дубль, ошибка ретраится до MAX_ATTEMPTS (blogSchedule.ts).
// DI: blogDb/store/client/getRule/publish/calendar инжектятся — тесты без сети и TG.
//
// Weekly schedule-путь (K5): preset и custom schedule-задачи собираются раннером
// через assembleSchedulePrompt + buildSchedulePrompt + client.chat; TopicPostWriter
// для weekly-пути НЕ используется (manual-путь байт-в-байт). Preset (verbatim):
// календарь fail-closed ДО генерации, серверное напутствие, cleanPostPlain,
// validateChurchPost + один corrective-retry → черновик+warning без публикации.
// One-off-путь — generic TopicPostWriter (без validator/calendar).
// runNow — manual-слот (manual:<id>:<epochMs>), всегда черновик (forceDraft).
// Crash-recovery: setRunPost/setOneOffPost сразу после вставки поста, lease-guard
// по startedAt-токену, releaseStaleRuns + recordMissed после due.

import { createHash } from 'node:crypto';

import type { LlmClient } from '../client.js';
import type { AutomationRuleRow } from '../automation.js';
import type { BlogDb, BlogRow } from '../db.js';
import { DEFAULT_BLOG_SLUG } from '../db.js';
import { assertPublishableBlog } from './blogChannel.js';
import type { ProfileManager } from '../profile.js';
import type {
  BlogScheduleRow,
  BlogScheduleStore,
  OneOffSlot,
  ScheduleSlot,
} from '../blogSchedule.js';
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
import { TOPIC_ANGLE_IDS } from '../topicAngles.js';
import { TOPIC_VARIANTS, TopicPostWriter } from './topicWriter.js';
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
  /** Сколько часов после окна ещё фиксировать missed (по умолчанию 7 дней). */
  readonly missedLookbackHours?: number;
  /** Календарь; по умолчанию — production-файл (placeholder → fail-closed). */
  readonly calendar?: ChurchCalendarLookup;
}

export interface ScheduleRunOutcome {
  readonly kind: 'weekly' | 'oneoff';
  /** id недельного слота; для oneoff — 0. */
  readonly scheduleId: number;
  /** id записи blog_schedule_runs/blog_one_off_runs текущей попытки. */
  readonly runId: number;
  readonly oneOffId?: number;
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

/** Опции одной попытки: lease-токен и запрет публикации (runNow). */
interface RunAttemptOptions {
  readonly forceDraft?: boolean;
  readonly startedAt?: string | null;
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
  // Явный variantIndex (раннер: стартовый угол + ротация) сильнее задачи;
  // preview без variantIndex начинает с того же угла слота, что и run.
  const requestedVariant = when.variantIndex ?? startVariantIndex(task);
  const variant = Math.min(Math.max(Math.trunc(requestedVariant), 0), TOPIC_VARIANTS.length - 1);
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

/**
 * Публикация слота: явный выбор слота сильнее правила блога. -1/null —
 * обратная совместимость: слоты, созданные до per-slot флага, наследуют
 * automation_rules.auto_publish.
 */
export function shouldPublishSlot(
  slot: Pick<BlogScheduleRow, 'auto_publish'>,
  rule: AutomationRuleRow | null,
): boolean {
  if (slot.auto_publish === 1) return true;
  if (slot.auto_publish === 0) return false;
  return rule?.auto_publish === 1;
}

export { assertPublishableBlog } from './blogChannel.js';

interface GeneratedPost {
  readonly content: string;
  readonly variant: number;
  readonly verdict: string | null;
  readonly violations: string[];
}

/** Единый publish-предикат weekly-пути (runSlot и retryExistingPost). */
function canPublish(input: {
  readonly forceDraft: boolean;
  readonly task: Pick<BlogScheduleRow, 'auto_publish'>;
  readonly rule: AutomationRuleRow | null;
  readonly warning: boolean;
}): boolean {
  return !input.forceDraft && !input.warning && shouldPublishSlot(input.task, input.rule);
}

/**
 * Стартовый вариант weekly-задачи: preset/verbatim угол игнорирует (вариант 0),
 * custom-задача стартует с указанного угла (порядок TOPIC_ANGLE_IDS).
 */
function startVariantIndex(task: BlogScheduleRow): number {
  if (task.preset_key != null || !task.angle) return 0;
  const index = TOPIC_ANGLE_IDS.indexOf(task.angle);
  if (index < 0) throw new RangeError(`invalid angle: ${task.angle}`);
  return index;
}

/**
 * Generic one-off-путь не имеет per-task модели: фабрике клиента передаём
 * синтетическую строку с model=null (web: pickTaskLlmClient(null) → дефолт).
 */
function oneOffClientTask(slot: OneOffSlot): BlogScheduleRow {
  return {
    id: 0,
    blog_id: slot.blogId,
    day_of_week: 0,
    time_local: slot.oneOff.time_local,
    timezone: slot.oneOff.timezone,
    topic: slot.oneOff.topic,
    variants: slot.oneOff.variants,
    auto_publish: slot.oneOff.auto_publish,
    angle: slot.oneOff.angle,
    enabled: 1,
    title: '',
    instructions: '',
    model: null,
    preset_key: null,
    created_at: '',
    updated_at: '',
  };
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

  /**
   * Архив может включиться, пока идёт LLM-генерация. Перед реальной отправкой
   * перечитываем блог: «архив = полная пауза» не должен публиковать пост,
   * сгенерированный до паузы.
   */
  function assertStillActive(blogId: number): void {
    const fresh = opts.blogDb.getBlog(blogId);
    if (!fresh) throw new Error(`Блог ${blogId} не найден`);
    if (fresh.archived_at) {
      throw new Error(`Блог «${fresh.name}» в архиве — публикация отменена`);
    }
  }

  /**
   * Weekly-слот: prompt assembly (verbatim: календарь fail-closed + blessing +
   * validate/corrective-retry; default: clean с шапкой канала), insertPost с
   * verdict, setRunPost ДО публикации, затем единый publish-предикат.
   */
  async function runSlot(
    slot: ScheduleSlot,
    runId: number,
    profile: ProfileManager | null,
    blog: BlogRow,
    options: RunAttemptOptions = {},
  ): Promise<ScheduleRunOutcome> {
    const forceDraft = options.forceDraft ?? false;
    const startedAt = options.startedAt ?? null;
    let postId: number | null = null;
    const startedMs = Date.now();
    const task = slot.schedule;
    try {
      // Membership fail-closed: изменившийся allowlist → run=error, поста нет.
      if (task.model != null && !getLlmModelAllowlist().includes(task.model)) {
        throw new Error(`Модель задачи не в allowlist: ${task.model}`);
      }
      const client = resolveClient(task);
      const calendar = resolveCalendar();
      const start = startVariantIndex(task);
      const first = assembleSchedulePrompt(
        opts.blogDb,
        blog,
        task,
        { localDate: slot.localDate, seedKey: slot.slotKey, variantIndex: start },
        calendar,
        'run',
        profile,
      );
      const count = Math.min(Math.max(Math.trunc(task.variants), 1), TOPIC_VARIANTS.length);
      const generated: GeneratedPost[] = [];
      for (let i = 0; i < count; i++) {
        const variantIndex = (start + i) % TOPIC_VARIANTS.length;
        const assembled =
          i === 0
            ? first
            : assembleSchedulePrompt(
                opts.blogDb,
                blog,
                task,
                { localDate: slot.localDate, seedKey: slot.slotKey, variantIndex },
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
          // Custom schedule-задача: очистка без шапки канала (trunk 59e68a0:
          // посты расписания не дублируют название канала; одна подпись, если есть).
          content = cleanPost(content, assembled.channel, { header: false });
        }
        generated.push({
          content,
          variant: variantIndex,
          verdict: assembled.renderMode === 'verbatim' ? churchValidationVerdict(violations) : null,
          violations,
        });
      }
      const ids = generated.map((g) =>
        opts.blogDb.insertPost(g.content, null, g.verdict, blog.id, first.topic, g.variant),
      );
      postId = ids[0] ?? null;
      // Сохраняем сразу: crash после вставки/публикации не должен приводить к
      // генерации второго поста на retry — runner увидит post_id и опубликует
      // существующий черновик.
      if (postId !== null && !opts.store.setRunPost(runId, postId, startedAt)) {
        throw new Error('Прогон перехвачен: аренда попытки истекла');
      }

      const rule = opts.getRule(blog.id);
      const firstViolations = generated[0]?.violations ?? [];
      const warning = firstViolations.length > 0;
      let published = false;
      if (canPublish({ forceDraft, task, rule, warning })) {
        assertStillActive(blog.id);
        assertPublishableBlog(blog);
        const pub = await publish(generated[0].content, blog, ids[0]);
        if (!pub.ok) throw new Error(`Публикация не удалась: ${pub.error ?? 'unknown'}`);
        published = true;
      }

      const durationMs = Date.now() - startedMs;
      const base = `Создано вариантов: ${ids.length}${
        published ? '; первый опубликован в TG' : ' (черновики)'
      }`;
      const warn = warning ? `; warning: ${firstViolations.join(',')}` : '';
      const meta = `; model=${task.model ?? 'default'}; calendar=${first.calendarStatus}; instructions=${first.instructionsHash}; durationMs=${durationMs}`;
      const message = `${base}${warn}${meta}`.slice(0, 500);
      if (!opts.store.finish(runId, 'success', postId, message, now(), startedAt)) {
        return {
          kind: 'weekly',
          scheduleId: task.id,
          runId,
          blogId: slot.blogId,
          slotKey: slot.slotKey,
          status: 'error',
          postId,
          message: 'Прогон перехвачен другим процессом',
        };
      }
      return {
        kind: 'weekly',
        scheduleId: task.id,
        runId,
        blogId: slot.blogId,
        slotKey: slot.slotKey,
        status: 'success',
        postId,
        message,
      };
    } catch (e) {
      const message = (e instanceof Error ? e.message : String(e)).slice(0, 500);
      opts.store.finish(runId, 'error', postId, message, now(), startedAt);
      return {
        kind: 'weekly',
        scheduleId: task.id,
        runId,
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
    options: RunAttemptOptions = {},
  ): Promise<ScheduleRunOutcome> {
    const forceDraft = options.forceDraft ?? false;
    const startedAt = options.startedAt ?? null;
    try {
      const post = opts.blogDb.getPost(postId);
      if (!post) throw new Error('Ранее созданный пост не найден');
      const rule = opts.getRule(blog.id);
      const warning = isWarnedChurchVerdict(post.verdict);
      let published = false;
      if (canPublish({ forceDraft, task: slot.schedule, rule, warning })) {
        assertStillActive(blog.id);
        assertPublishableBlog(blog);
        const pub = await publish(post.content, blog, post.id);
        if (!pub.ok) throw new Error(`Публикация не удалась: ${pub.error ?? 'unknown'}`);
        published = true;
      }
      const message = published
        ? 'Ранее созданный вариант опубликован в TG'
        : warning
          ? 'Черновик уже создан (warning валидации, публикация заблокирована)'
          : 'Черновик уже создан (без автопубликации)';
      if (!opts.store.finish(runId, 'success', post.id, message, now(), startedAt)) {
        return {
          kind: 'weekly',
          scheduleId: slot.schedule.id,
          runId,
          blogId: slot.blogId,
          slotKey: slot.slotKey,
          status: 'error',
          postId: post.id,
          message: 'Прогон перехвачен другим процессом',
        };
      }
      return {
        kind: 'weekly',
        scheduleId: slot.schedule.id,
        runId,
        blogId: slot.blogId,
        slotKey: slot.slotKey,
        status: 'success',
        postId: post.id,
        message,
      };
    } catch (e) {
      const message = (e instanceof Error ? e.message : String(e)).slice(0, 500);
      opts.store.finish(runId, 'error', postId, message, now(), startedAt);
      return {
        kind: 'weekly',
        scheduleId: slot.schedule.id,
        runId,
        blogId: slot.blogId,
        slotKey: slot.slotKey,
        status: 'error',
        postId,
        message,
      };
    }
  }

  /** One-off: generic TopicPostWriter-путь без validator/calendar. */
  async function runOneOffSlot(
    slot: OneOffSlot,
    runId: number,
    profile: ProfileManager | null,
    blog: BlogRow,
    options: RunAttemptOptions = {},
  ): Promise<ScheduleRunOutcome> {
    const startedAt = options.startedAt ?? null;
    let postId: number | null = null;
    try {
      const writer = new TopicPostWriter(resolveClient(oneOffClientTask(slot)));
      const variants = await writer.writeMany(opts.blogDb, blog, {
        topic: slot.oneOff.topic,
        ...(slot.oneOff.comment ? { comment: slot.oneOff.comment } : {}),
        count: slot.oneOff.variants,
        profile: profile ?? undefined,
        startAngle: slot.oneOff.angle,
      });
      const ids = variants.map((v) =>
        opts.blogDb.insertPost(v.content, null, null, blog.id, slot.oneOff.topic, v.variant),
      );
      postId = ids[0] ?? null;
      if (postId !== null && !opts.store.setOneOffPost(runId, postId, startedAt)) {
        throw new Error('Прогон перехвачен: аренда попытки истекла');
      }

      let published = false;
      if (slot.oneOff.auto_publish === 1) {
        assertStillActive(blog.id);
        assertPublishableBlog(blog);
        const pub = await publish(variants[0].content, blog, ids[0]);
        if (!pub.ok) throw new Error(`Публикация не удалась: ${pub.error ?? 'unknown'}`);
        published = true;
      }

      const message = `Создано вариантов: ${ids.length}${
        published ? '; первый опубликован в TG' : ' (черновики)'
      }`;
      if (!opts.store.finishOneOff(runId, 'success', postId, message, now(), startedAt)) {
        return {
          kind: 'oneoff',
          scheduleId: 0,
          runId,
          oneOffId: slot.oneOff.id,
          blogId: slot.blogId,
          slotKey: slot.slotKey,
          status: 'error',
          postId,
          message: 'Прогон перехвачен другим процессом',
        };
      }
      return {
        kind: 'oneoff',
        scheduleId: 0,
        runId,
        oneOffId: slot.oneOff.id,
        blogId: slot.blogId,
        slotKey: slot.slotKey,
        status: 'success',
        postId,
        message,
      };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      opts.store.finishOneOff(runId, 'error', postId, message, now(), startedAt);
      return {
        kind: 'oneoff',
        scheduleId: 0,
        runId,
        oneOffId: slot.oneOff.id,
        blogId: slot.blogId,
        slotKey: slot.slotKey,
        status: 'error',
        postId,
        message,
      };
    }
  }

  async function retryExistingOneOff(
    slot: OneOffSlot,
    runId: number,
    postId: number,
    blog: BlogRow,
    options: RunAttemptOptions = {},
  ): Promise<ScheduleRunOutcome> {
    const startedAt = options.startedAt ?? null;
    try {
      const post = opts.blogDb.getPost(postId);
      if (!post) throw new Error('Ранее созданный пост не найден');
      let published = false;
      if (slot.oneOff.auto_publish === 1) {
        assertStillActive(blog.id);
        assertPublishableBlog(blog);
        const pub = await publish(post.content, blog, post.id);
        if (!pub.ok) throw new Error(`Публикация не удалась: ${pub.error ?? 'unknown'}`);
        published = true;
      }
      const message = published
        ? 'Ранее созданный вариант опубликован в TG'
        : 'Черновик уже создан (без автопубликации)';
      if (!opts.store.finishOneOff(runId, 'success', post.id, message, now(), startedAt)) {
        return {
          kind: 'oneoff',
          scheduleId: 0,
          runId,
          oneOffId: slot.oneOff.id,
          blogId: slot.blogId,
          slotKey: slot.slotKey,
          status: 'error',
          postId: post.id,
          message: 'Прогон перехвачен другим процессом',
        };
      }
      return {
        kind: 'oneoff',
        scheduleId: 0,
        runId,
        oneOffId: slot.oneOff.id,
        blogId: slot.blogId,
        slotKey: slot.slotKey,
        status: 'success',
        postId: post.id,
        message,
      };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      opts.store.finishOneOff(runId, 'error', postId, message, now(), startedAt);
      return {
        kind: 'oneoff',
        scheduleId: 0,
        runId,
        oneOffId: slot.oneOff.id,
        blogId: slot.blogId,
        slotKey: slot.slotKey,
        status: 'error',
        postId,
        message,
      };
    }
  }

  async function processOneOffSlot(slot: OneOffSlot): Promise<ScheduleRunOutcome | null> {
    const blog = opts.blogDb.getBlog(slot.blogId);
    // Архив — полная пауза: не claim-им и не пишем error-шум. Missed-watermark
    // уже сдвинут route'ом при archive/unarchive.
    if (blog?.archived_at) return null;
    const runId = opts.store.claimOneOff(slot, now());
    if (runId === null) return null;
    // Токен попытки: старый воркер после lease-перехвата не перезапишет статус.
    const claimed = opts.store.getOneOffRun(runId);
    const startedAt = claimed?.started_at ?? null;
    // Не теряем уже созданный черновик, если блог исчез/ушёл в архив между
    // попытками: иначе следующая попытка сгенерирует дубль.
    const previousPostId = claimed?.post_id ?? null;

    if (!blog) {
      const message = `Блог ${slot.blogId} не найден`;
      opts.store.finishOneOff(runId, 'error', previousPostId, message, now(), startedAt);
      return {
        kind: 'oneoff',
        scheduleId: 0,
        runId,
        oneOffId: slot.oneOff.id,
        blogId: slot.blogId,
        slotKey: slot.slotKey,
        status: 'error',
        postId: previousPostId,
        message,
      };
    }

    if (claimed?.post_id != null && opts.blogDb.getPost(claimed.post_id)) {
      return retryExistingOneOff(slot, runId, claimed.post_id, blog, { startedAt });
    }

    const profile = loadBlogProfile(opts.profileDir, blog);
    return runOneOffSlot(slot, runId, profile, blog, { startedAt });
  }

  return {
    async runDue(): Promise<ScheduleRunOutcome[]> {
      const windowMinutes = opts.windowMinutes ?? 180;
      const slots = opts.store.due(now(), windowMinutes);
      const out: ScheduleRunOutcome[] = [];
      for (const slot of slots) {
        const blog = opts.blogDb.getBlog(slot.blogId);
        // Архив — полная пауза: не claim-им и не пишем error за каждый слот.
        if (blog?.archived_at) continue;
        const runId = opts.store.claim(slot, now());
        if (runId === null) continue;
        // Токен попытки: старый воркер после lease-перехвата не перезапишет статус.
        const claimed = opts.store.getRun(runId);
        const startedAt = claimed?.started_at ?? null;

        if (!blog) {
          const message = `Блог ${slot.blogId} не найден`;
          opts.store.finish(runId, 'error', null, message, now(), startedAt);
          out.push({
            kind: 'weekly',
            scheduleId: slot.schedule.id,
            runId,
            blogId: slot.blogId,
            slotKey: slot.slotKey,
            status: 'error',
            postId: null,
            message,
          });
          continue;
        }

        if (claimed?.post_id != null && opts.blogDb.getPost(claimed.post_id)) {
          out.push(await retryExistingPost(slot, runId, claimed.post_id, blog, { startedAt }));
          continue;
        }

        const profile = loadBlogProfile(opts.profileDir, blog);
        out.push(await runSlot(slot, runId, profile, blog, { startedAt }));
      }
      for (const slot of opts.store.dueOneOff(now(), windowMinutes)) {
        const result = await processOneOffSlot(slot);
        if (result) out.push(result);
      }

      // После due: закрыть зависшие running вне окна и зафиксировать слоты,
      // которые так и не были запущены. Архивные/удалённые блоги не шумят missed.
      const scanNow = now();
      opts.store.releaseStaleRuns(scanNow);
      const activeBlogIds = new Set(
        opts.blogDb
          .listBlogs()
          .filter((b) => b.archived_at === null)
          .map((b) => b.id),
      );
      opts.store.recordMissed(scanNow, {
        windowMinutes,
        ...(opts.missedLookbackHours !== undefined
          ? { lookbackHours: opts.missedLookbackHours }
          : {}),
        allowedBlogIds: activeBlogIds,
      });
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
      // claimManual — exact-key: natural-key success календаря не блокирует.
      const at = now();
      const slot: ScheduleSlot = {
        schedule: task,
        blogId,
        slotKey: `manual:${scheduleId}:${at.getTime()}`,
        localDate: localClock(at, task.timezone).date,
      };
      const runId = opts.store.claimManual(slot, at);
      if (runId === null) {
        throw new ScheduleConflictError('Manual-слот уже выполняется или лимит попыток исчерпан');
      }
      const claimed = opts.store.getRun(runId);
      const startedAt = claimed?.started_at ?? null;
      const profile = loadBlogProfile(opts.profileDir, blog);
      // forceDraft=true: publish не вызывается никогда, независимо от task/rule.
      return runSlot(slot, runId, profile, blog, { forceDraft: true, startedAt });
    },
  };
}
