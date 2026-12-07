// Unit: wiring seed v2 в blog-schedule-service (план §3.5/§6 I3).
// Границы замоканы: баррель core (store/ensure/runner), db, automation, llm,
// tg-publish. Проверяется: блог absent → ensure не вызван (версия не пишется);
// present → ensure(store, blog.id) + правило-if-missing (идемпотентно);
// seed выполняется безусловно при инициализации store (не только isNew);
// runner DI client(task) → pickTaskLlmClient(task.model).
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getBlogBySlug: vi.fn(),
  getRule: vi.fn(),
  upsertRule: vi.fn(),
  ensureTempleSchedulePresets: vi.fn(),
  createBlogScheduleRunner: vi.fn(),
  pickTaskLlmClient: vi.fn(),
  publishToTelegram: vi.fn(),
  stores: [] as Array<{ path: string; isNew: boolean; instance: unknown }>,
  runner: { runDue: vi.fn(async () => []), runNow: vi.fn() },
  runnerOpts: null as null | {
    client: (task: { model: string | null }) => unknown;
    publish: (content: string, blog: { tg_chat_id: string | null }, postId: number) => Promise<unknown>;
  },
}));

vi.mock('../../lib/server/challenge', () => ({
  BlogScheduleStore: class {
    readonly isNew = false;
    constructor(path: string) {
      mocks.stores.push({ path, isNew: this.isNew, instance: this });
    }
  },
  createBlogScheduleRunner: mocks.createBlogScheduleRunner,
  dataPath: (file: string) => `data/${file}`,
  ensureTempleSchedulePresets: mocks.ensureTempleSchedulePresets,
}));

vi.mock('../../lib/server/db', () => ({
  getBlogDb: vi.fn(() => ({ getBlogBySlug: mocks.getBlogBySlug })),
  withDb: vi.fn((fn: () => unknown) => fn()),
}));

vi.mock('../../lib/server/automation-service', () => ({
  getAutomation: vi.fn(() => ({ getRule: mocks.getRule, upsertRule: mocks.upsertRule })),
}));

vi.mock('../../lib/server/llm', () => ({
  pickTaskLlmClient: mocks.pickTaskLlmClient,
}));

vi.mock('../../lib/server/tg-publish', () => ({
  publishToTelegram: mocks.publishToTelegram,
}));

const BLOG = { id: 7, slug: 'nevsky-hram', name: 'Невский храм на Доваторцев' };

type Service = typeof import('../../lib/server/blog-schedule-service');
let service: Service;

beforeEach(async () => {
  vi.resetModules();
  mocks.getBlogBySlug.mockReset().mockReturnValue(BLOG);
  mocks.getRule.mockReset().mockReturnValue(null);
  mocks.upsertRule.mockReset();
  mocks.ensureTempleSchedulePresets.mockReset();
  mocks.pickTaskLlmClient.mockReset().mockReturnValue({ chat: vi.fn() });
  mocks.publishToTelegram.mockReset().mockResolvedValue({ ok: true, messageId: 1 });
  mocks.stores.length = 0;
  mocks.runner.runDue.mockClear();
  mocks.runner.runNow.mockClear();
  mocks.runnerOpts = null;
  mocks.createBlogScheduleRunner.mockReset().mockImplementation(
    (opts: {
      client: (task: { model: string | null }) => unknown;
      publish: (content: string, blog: { tg_chat_id: string | null }, postId: number) => Promise<unknown>;
    }) => {
      mocks.runnerOpts = opts;
      return mocks.runner;
    },
  );
  service = await import('../../lib/server/blog-schedule-service');
});

describe('seed v2 wiring', () => {
  it('блог отсутствует → ensure не вызван, версия не пишется, правило не создаётся', () => {
    mocks.getBlogBySlug.mockReturnValue(null);
    const store = service.getBlogScheduleStore();
    expect(store).toBeDefined();
    expect(mocks.stores).toHaveLength(1);
    expect(mocks.ensureTempleSchedulePresets).not.toHaveBeenCalled();
    expect(mocks.upsertRule).not.toHaveBeenCalled();
  });

  it('блог найден → ensure вызван с id блога; правило создаётся выключенным', () => {
    service.getBlogScheduleStore();
    expect(mocks.ensureTempleSchedulePresets).toHaveBeenCalledTimes(1);
    expect(mocks.ensureTempleSchedulePresets).toHaveBeenCalledWith(mocks.stores[0].instance, 7);
    expect(mocks.upsertRule).toHaveBeenCalledWith(7, { enabled: false, autoPublish: false });
  });

  it('правило уже есть → upsertRule не вызывается (идемпотентно)', () => {
    mocks.getRule.mockReturnValue({ id: 1, blog_id: 7, enabled: 0, auto_publish: 0 });
    service.getBlogScheduleStore();
    expect(mocks.ensureTempleSchedulePresets).toHaveBeenCalledTimes(1);
    expect(mocks.upsertRule).not.toHaveBeenCalled();
  });

  it('seed выполняется на не-новой БД (isNew=false), не только при создании', () => {
    service.getBlogScheduleStore();
    expect(mocks.stores[0].isNew).toBe(false);
    expect(mocks.ensureTempleSchedulePresets).toHaveBeenCalledTimes(1);
  });

  it('повторная инициализация ×3 → singleton store, ensure один раз', () => {
    service.getBlogScheduleStore();
    service.getBlogScheduleStore();
    service.getBlogScheduleStore();
    expect(mocks.stores).toHaveLength(1);
    expect(mocks.ensureTempleSchedulePresets).toHaveBeenCalledTimes(1);
    expect(mocks.upsertRule).toHaveBeenCalledTimes(1);
  });
});

describe('runner wiring', () => {
  it('client(task) → pickTaskLlmClient(task.model) (per-task модель, §4.7)', () => {
    service.getBlogScheduleRunner();
    expect(mocks.createBlogScheduleRunner).toHaveBeenCalledTimes(1);
    const opts = mocks.runnerOpts;
    expect(opts).not.toBeNull();
    opts?.client({ model: 'local:qwen3.5:4b' });
    expect(mocks.pickTaskLlmClient).toHaveBeenCalledWith('local:qwen3.5:4b');
    opts?.client({ model: null });
    expect(mocks.pickTaskLlmClient).toHaveBeenCalledWith(null);
  });

  it('publish делегирует publishToTelegram (outbox), tg_chat_id блога', async () => {
    service.getBlogScheduleRunner();
    await mocks.runnerOpts?.publish('текст', { tg_chat_id: '-100123' }, 55);
    expect(mocks.publishToTelegram).toHaveBeenCalledWith('текст', 'blog', 55, 'HTML', '-100123');
  });

  it('runner — singleton; runDueSchedules вызывает runDue', async () => {
    service.getBlogScheduleRunner();
    service.getBlogScheduleRunner();
    expect(mocks.createBlogScheduleRunner).toHaveBeenCalledTimes(1);
    await service.runDueSchedules();
    expect(mocks.runner.runDue).toHaveBeenCalledTimes(1);
  });
});
