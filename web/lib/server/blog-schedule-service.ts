// Расписание постов web: singleton BlogScheduleStore + runner поверх core.
// Хранилище отдельное (schedule.sqlite): календарные слоты живут независимо от
// интервальной автоматизации (automation.sqlite). При инициализации store
// безусловно выполняется идемпотентный seed v2 (core ensureTempleSchedulePresets:
// Сб+Вс 10:00 Europe/Moscow, черновики auto_publish=0; версия в blog_schedule_meta).
// Публикация — через publishToTelegram (outbox + человекочитаемые ошибки).
import 'server-only';

import {
  BlogScheduleStore,
  createBlogScheduleRunner,
  dataPath,
  ensureTempleSchedulePresets,
  type BlogScheduleRow,
  type BlogScheduleRunner,
} from './challenge';
import { getBlogDb } from './db';
import { pickTaskLlmClient } from './llm';
import { getAutomation } from './automation-service';
import { publishToTelegram } from './tg-publish';

const NEVSKY_SLUG = 'nevsky-hram';

let store: BlogScheduleStore | null = null;
let runner: BlogScheduleRunner | null = null;

// Seed v2 (план §3.5): блог отсутствует → пропуск БЕЗ записи версии (core-функция
// не вызывается); найден → ensure + automation-правило-if-missing (как раньше).
// Тексты/слоты пресетов и защита от воскрешения удалённых живут в core (I1).
function seedTemplePresets(target: BlogScheduleStore): void {
  const blog = getBlogDb().getBlogBySlug(NEVSKY_SLUG);
  if (!blog) return;
  ensureTempleSchedulePresets(target, blog.id);
  const automation = getAutomation();
  if (!automation.getRule(blog.id)) {
    // Правило создаём выключенным: публикация расписания управляется его
    // auto_publish, а interval-новости для храма не нужны.
    automation.upsertRule(blog.id, { enabled: false, autoPublish: false });
  }
}

export function getBlogScheduleStore(): BlogScheduleStore {
  if (!store) {
    store = new BlogScheduleStore(dataPath('schedule.sqlite'));
    seedTemplePresets(store);
  }
  return store;
}

export function getBlogScheduleRunner(): BlogScheduleRunner {
  if (!runner) {
    runner = createBlogScheduleRunner({
      blogDb: getBlogDb(),
      store: getBlogScheduleStore(),
      client: (task: BlogScheduleRow) => pickTaskLlmClient(task.model),
      getRule: (blogId) => getAutomation().getRule(blogId),
      publish: async (content, blog, postId) => {
        const outcome = await publishToTelegram(
          content,
          'blog',
          postId,
          'HTML',
          blog.tg_chat_id ?? undefined,
        );
        return { ok: outcome.ok, messageId: outcome.messageId, error: outcome.error };
      },
    });
  }
  return runner;
}

/**
 * Прогон due-слотов; ошибки слотов уже изолированы внутри runner.
 * Намеренно вне withDb (#356): тик длится минуты (LLM/TG), а withDb — глобальная
 * внутрипроцессная очередь web-БД; обёртка заблокировала бы route/UI. Store
 * синхронный и атомарный (BEGIN IMMEDIATE, UNIQUE(slot_key), lease 15 минут),
 * поэтому очередь не нужна. In-flight прогон не отменяется: удаление/правка/
 * выключение задачи применяются к следующим запускам, а уже начатый авто-прогон
 * может завершиться (создать пост/черновик); manual-run всегда черновик. Runs
 * остаются историей. Это известное поведение, отмена in-flight — отдельная
 * задача; контракт запинен core-тестом blogScheduleRun.test.ts.
 */
export async function runDueSchedules(): Promise<void> {
  await getBlogScheduleRunner().runDue();
}
