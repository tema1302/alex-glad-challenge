// Прогон календарного расписания блогов (Сб/Вс, фиксированное локальное время).
// Отличается от AutomationRunner: там свежие RSS-новости каждые N минут, здесь —
// пост по теме расписания независимо от новостей. Слоты идемпотентны: повторный
// тик не создаёт дубль, ошибка ретраится до MAX_ATTEMPTS (blogSchedule.ts).
// DI: blogDb/store/client/getRule/publish инжектятся — тесты без сети и TG.

import type { LlmClient } from '../client.js';
import type { AutomationRuleRow } from '../automation.js';
import type { BlogDb, BlogRow } from '../db.js';
import { assertPublishableBlog } from './blogChannel.js';
import type { ProfileManager } from '../profile.js';
import type {
  BlogScheduleRow,
  BlogScheduleStore,
  OneOffSlot,
  ScheduleSlot,
} from '../blogSchedule.js';
import { TopicPostWriter } from './topicWriter.js';
import { loadBlogProfile } from './automationRun.js';
import { publishPost, type PublishResult } from './telegram.js';

/** Публикация поста расписания: контент + блог + id созданного поста. */
export type SchedulePublish = (
  content: string,
  blog: BlogRow,
  postId: number,
) => Promise<PublishResult>;

export interface BlogScheduleRunnerOptions {
  readonly blogDb: BlogDb;
  readonly store: BlogScheduleStore;
  /** LLM-клиент или ленивый конструктор (web: ключей может не быть при старте). */
  readonly client: LlmClient | (() => LlmClient);
  readonly getRule: (blogId: number) => AutomationRuleRow | null;
  /** Публикация; по умолчанию publishPost(content, 'HTML', blogs.tg_chat_id). */
  readonly publish?: SchedulePublish;
  readonly profileDir?: string;
  readonly now?: () => Date;
  readonly windowMinutes?: number;
  /** Сколько часов после окна ещё фиксировать missed (по умолчанию 7 дней). */
  readonly missedLookbackHours?: number;
}

export interface ScheduleRunOutcome {
  readonly kind: 'weekly' | 'oneoff';
  /** id недельного слота; для oneoff — 0. */
  readonly scheduleId: number;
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
}

function defaultTopic(blog: BlogRow, schedule: BlogScheduleRow): string {
  return schedule.topic.trim() || `Регулярный пост блога «${blog.name}»`;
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

export function createBlogScheduleRunner(
  opts: BlogScheduleRunnerOptions,
): BlogScheduleRunner {
  const now = opts.now ?? (() => new Date());
  const resolveClient = (): LlmClient =>
    typeof opts.client === 'function' ? opts.client() : opts.client;
  const publish: SchedulePublish =
    opts.publish ??
    ((content, blog) => publishPost(content, 'HTML', blog.tg_chat_id ?? undefined));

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

  async function runSlot(
    slot: ScheduleSlot,
    runId: number,
    profile: ProfileManager | null,
    blog: BlogRow,
    startedAt: string | null,
  ): Promise<ScheduleRunOutcome> {
    let postId: number | null = null;
    try {
      const writer = new TopicPostWriter(resolveClient());
      const topic = defaultTopic(blog, slot.schedule);
      const variants = await writer.writeMany(opts.blogDb, blog, {
        topic,
        count: slot.schedule.variants,
        profile: profile ?? undefined,
        startAngle: slot.schedule.angle,
      });
      const ids = variants.map((v) =>
        opts.blogDb.insertPost(v.content, null, null, blog.id, topic, v.variant),
      );
      postId = ids[0] ?? null;
      // Сохраняем сразу: crash после вставки/публикации не должен приводить к
      // генерации второго поста на retry — runner увидит post_id и опубликует
      // существующий черновик.
      if (postId !== null && !opts.store.setRunPost(runId, postId, startedAt)) {
        throw new Error('Прогон перехвачен: аренда попытки истекла');
      }

      const rule = opts.getRule(blog.id);
      let published = false;
      if (shouldPublishSlot(slot.schedule, rule)) {
        assertStillActive(blog.id);
        assertPublishableBlog(blog);
        const pub = await publish(variants[0].content, blog, ids[0]);
        if (!pub.ok) throw new Error(`Публикация не удалась: ${pub.error ?? 'unknown'}`);
        published = true;
      }

      const message = `Создано вариантов: ${ids.length}${
        published ? '; первый опубликован в TG' : ' (черновики)'
      }`;
      if (!opts.store.finish(runId, 'success', postId, message, now(), startedAt)) {
        return {
          kind: 'weekly',
          scheduleId: slot.schedule.id,
          blogId: slot.blogId,
          slotKey: slot.slotKey,
          status: 'error',
          postId,
          message: 'Прогон перехвачен другим процессом',
        };
      }
      return {
        kind: 'weekly',
        scheduleId: slot.schedule.id,
        blogId: slot.blogId,
        slotKey: slot.slotKey,
        status: 'success',
        postId,
        message,
      };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      opts.store.finish(runId, 'error', postId, message, now(), startedAt);
      return {
        kind: 'weekly',
        scheduleId: slot.schedule.id,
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
   */
  async function retryExistingPost(
    slot: ScheduleSlot,
    runId: number,
    postId: number,
    blog: BlogRow,
    startedAt: string | null,
  ): Promise<ScheduleRunOutcome> {
    try {
      const post = opts.blogDb.getPost(postId);
      if (!post) throw new Error('Ранее созданный пост не найден');
      const rule = opts.getRule(blog.id);
      let published = false;
      if (shouldPublishSlot(slot.schedule, rule)) {
        assertStillActive(blog.id);
        assertPublishableBlog(blog);
        const pub = await publish(post.content, blog, post.id);
        if (!pub.ok) throw new Error(`Публикация не удалась: ${pub.error ?? 'unknown'}`);
        published = true;
      }
      const message = published
        ? 'Ранее созданный вариант опубликован в TG'
        : 'Черновик уже создан (без автопубликации)';
      if (!opts.store.finish(runId, 'success', post.id, message, now(), startedAt)) {
        return {
          kind: 'weekly',
          scheduleId: slot.schedule.id,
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
        blogId: slot.blogId,
        slotKey: slot.slotKey,
        status: 'success',
        postId: post.id,
        message,
      };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      opts.store.finish(runId, 'error', postId, message, now(), startedAt);
      return {
        kind: 'weekly',
        scheduleId: slot.schedule.id,
        blogId: slot.blogId,
        slotKey: slot.slotKey,
        status: 'error',
        postId,
        message,
      };
    }
  }

  async function runOneOffSlot(
    slot: OneOffSlot,
    runId: number,
    profile: ProfileManager | null,
    blog: BlogRow,
    startedAt: string | null,
  ): Promise<ScheduleRunOutcome> {
    let postId: number | null = null;
    try {
      const writer = new TopicPostWriter(resolveClient());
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
    startedAt: string | null,
  ): Promise<ScheduleRunOutcome> {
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
        oneOffId: slot.oneOff.id,
        blogId: slot.blogId,
        slotKey: slot.slotKey,
        status: 'error',
        postId: previousPostId,
        message,
      };
    }

    if (claimed?.post_id != null && opts.blogDb.getPost(claimed.post_id)) {
      return retryExistingOneOff(slot, runId, claimed.post_id, blog, startedAt);
    }

    const profile = loadBlogProfile(opts.profileDir, blog);
    return runOneOffSlot(slot, runId, profile, blog, startedAt);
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
        const claimed = opts.store.getRun(runId);
        const startedAt = claimed?.started_at ?? null;

        if (!blog) {
          const message = `Блог ${slot.blogId} не найден`;
          opts.store.finish(runId, 'error', null, message, now(), startedAt);
          out.push({
            kind: 'weekly',
            scheduleId: slot.schedule.id,
            blogId: slot.blogId,
            slotKey: slot.slotKey,
            status: 'error',
            postId: null,
            message,
          });
          continue;
        }

        if (claimed?.post_id != null && opts.blogDb.getPost(claimed.post_id)) {
          out.push(await retryExistingPost(slot, runId, claimed.post_id, blog, startedAt));
          continue;
        }

        const profile = loadBlogProfile(opts.profileDir, blog);
        out.push(await runSlot(slot, runId, profile, blog, startedAt));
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
  };
}
