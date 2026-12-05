// TG-раннер блог-автоматизации (#58): тонкая обёртка над общей фабрикой
// createAutomationRunner (#78) — pipeline + профиль голоса + публикация в TG
// по auto_publish живут в ядре (core/agents/automationRun.ts), здесь только
// сборка BlogDb + LlmClient + BlogAutomation поверх .data/*.sqlite.
// Пресет стиля применяется в ядре (blogs.style_preset → PostWriter по blogId) —
// стиль вручную не трогаем. Ошибка публикации пробрасывается фабрикой, чтобы
// BlogAutomation зафиксировал failed run (паритет с web-адаптером).
// Единственное место TG-бота, знающее про LLM/TG-публикацию (тесты — без сети).

import type { BlogRow } from '../db.js';
import { BlogDb } from '../db.js';
import { LlmClient } from '../client.js';
import { BlogAutomation } from '../automation.js';
import { createAutomationRunner, loadBlogProfile } from '../agents/automationRun.js';
import { assertPublishableBlog } from '../agents/blogChannel.js';
import { publishPost } from '../agents/telegram.js';
import { TopicPostWriter } from '../agents/topicWriter.js';
import { BlogScheduleStore } from '../blogSchedule.js';
import type { ScheduleTopicPost, WriteTopicPost } from './botAutomation.js';
import { dataPath } from '../paths.js';

export interface TgAutomationRunner {
  readonly automation: BlogAutomation;
  readonly blogs: BlogDb;
  /** /пост: тот же BlogDb/LlmClient, что и автоматизация (без второго клиента). */
  readonly writeTopicPost: WriteTopicPost;
  /** /отложить: разовый пост в общем schedule.sqlite (web-планировщик подхватит). */
  readonly scheduleTopicPost: ScheduleTopicPost;
  close(): void;
}

/** Фабрика: BlogDb + LlmClient + BlogAutomation поверх .data/*.sqlite. */
export function createTgAutomationRunner(): TgAutomationRunner {
  const blogs = new BlogDb(dataPath('blog.sqlite'));
  const schedule = new BlogScheduleStore(dataPath('schedule.sqlite'));
  const client = new LlmClient();
  let automation: BlogAutomation;
  const runner = createAutomationRunner({
    blogDb: blogs,
    client,
    getRule: (blogId) => automation.getRule(blogId),
  });
  automation = new BlogAutomation(dataPath('automation.sqlite'), {
    runBlog: (blogId) => runner.runBlog(blogId),
    blogExists: (id) => blogs.getBlog(id) !== null,
    owner: 'tg',
  });

  let topicWriter: TopicPostWriter | null = null;
  const writeTopicPost: WriteTopicPost = async (blog: BlogRow, req) => {
    if (req.publish) assertPublishableBlog(blog);
    if (!topicWriter) topicWriter = new TopicPostWriter(client);
    const profile = loadBlogProfile(undefined, blog);
    const posts = await topicWriter.writeMany(blogs, blog, {
      topic: req.topic,
      comment: req.comment,
      count: req.variants,
      profile: profile ?? undefined,
    });
    const ids = posts.map((p) =>
      blogs.insertPost(p.content, null, null, blog.id, req.topic, p.variant),
    );
    if (req.publish) {
      const pub = await publishPost(posts[0].content, 'HTML', blog.tg_chat_id ?? undefined);
      if (!pub.ok) throw new Error(`Публикация не удалась: ${pub.error ?? 'unknown'}`);
    }
    return {
      ids,
      published: req.publish,
      message: req.publish
        ? 'Пост создан и опубликован в TG'
        : 'Пост создан (без публикации)',
    };
  };

  const scheduleTopicPost: ScheduleTopicPost = async (blog: BlogRow, req) => {
    const fresh = blogs.getBlog(blog.id) ?? blog;
    if (fresh.archived_at) {
      throw new Error(`Блог «${fresh.name}» в архиве — планирование остановлено`);
    }
    if (req.autoPublish) assertPublishableBlog(fresh);
    const timezone = schedule.list(fresh.id)[0]?.timezone ?? 'Europe/Moscow';
    const row = schedule.createOneOff(fresh.id, {
      runDate: req.runDate,
      timeLocal: req.timeLocal,
      timezone,
      topic: req.topic,
      ...(req.comment ? { comment: req.comment } : {}),
      variants: req.variants,
      autoPublish: req.autoPublish,
    });
    return {
      id: row.id,
      runDate: row.run_date_local,
      timeLocal: row.time_local,
      autoPublish: row.auto_publish === 1,
    };
  };

  return {
    automation,
    blogs,
    writeTopicPost,
    scheduleTopicPost,
    close(): void {
      automation.close();
      blogs.close();
      schedule.close();
    },
  };
}
