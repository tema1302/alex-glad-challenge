// @vitest-environment jsdom
// I4 (issue #350): вкладка «Расписание» v2 — карточки задач, модалка
// ScheduleTaskDialog, PATCH по id / POST create, confirm run/delete,
// inline-ошибки (409/503), deep link ?tab=schedule, flag-off → legacy-редактор.
// fetch мокается глобально; сеть не используется.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { BlogDetail } from '../../app/blog/settings/[slug]/BlogDetail';
import type { ScheduleTask } from '../../app/blog/settings/[slug]/ScheduleTaskDialog';

let search = '';
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(search),
  usePathname: () => '/blog/settings/nevsky-hram',
  useRouter: () => ({ push: vi.fn(), back: vi.fn() }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  search = '';
});

const SLUG = 'nevsky-hram';
const BASE = `/api/blogs/${SLUG}`;

const SAT: ScheduleTask = {
  id: 11,
  title: 'Субботний пост для канала Невского храма',
  instructions: 'Субботние инструкции.',
  model: null,
  presetKey: 'temple-saturday',
  dayOfWeek: 6,
  timeLocal: '10:00',
  timezone: 'Europe/Moscow',
  topic: 'Субботняя заметка: жизнь прихода, люди и события',
  variants: 1,
  enabled: true,
  autoPublish: false,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
};

const SUN: ScheduleTask = {
  ...SAT,
  id: 12,
  title: 'Воскресный пост для канала Невского храма',
  instructions: 'Воскресные инструкции.',
  model: 'local:qwen2.5:7b',
  presetKey: 'temple-sunday',
  dayOfWeek: 0,
  enabled: false,
  autoPublish: null,
};

interface RunFixture {
  id: number;
  scheduleId: number;
  status: 'running' | 'success' | 'error';
  attempts: number;
  postId: number | null;
  message: string;
  startedAt: string;
  finishedAt: string | null;
}

// runs приходят id DESC: последний прогон субботней задачи — error (fail-closed
// календарь до #353 — ожидаемое видимое поведение).
const RUNS: RunFixture[] = [
  { id: 102, scheduleId: 11, status: 'error', attempts: 3, postId: null, message: 'calendar=pending; fail-closed', startedAt: '2026-12-06T10:00:00Z', finishedAt: '2026-12-06T10:00:04Z' },
  { id: 101, scheduleId: 11, status: 'success', attempts: 1, postId: 77, message: 'draft', startedAt: '2026-11-29T10:00:00Z', finishedAt: '2026-11-29T10:00:20Z' },
];

const BLOG = {
  id: 1,
  slug: SLUG,
  name: 'Невский храм на Доваторцев',
  profile: null,
  hasProfile: false,
  tgChatId: null,
  stylePreset: 'default',
  systemPrompt: null,
  contextPrompt: null,
  sources: [],
  sourcesCount: 0,
  status: 'active',
  counts: { posts: 0, news: 0, styleSamples: 0, postsLast7Days: 0, lastPostAt: null },
  lastPostAt: null,
  agentPromptsCount: 0,
  readyForNews: false,
  createdAt: '2026-01-01T00:00:00Z',
};

const PROMPTS = {
  prompts: [
    {
      agent: 'post.writer',
      label: 'Автор по теме',
      description: '',
      group: 'content',
      defaultPrompt: '',
      prompt: null,
      effectivePrompt: '',
      source: 'default',
      isOverridden: false,
      updatedAt: null,
      maxLength: 8000,
      editableScope: '',
    },
  ],
};

interface FailResponse {
  status: number;
  body: unknown;
}

interface MockOpts {
  tasksV2?: boolean;
  schedules?: ScheduleTask[];
  runs?: RunFixture[];
  models?: string[];
  defaultLabel?: string | null;
  patch?: FailResponse;
  create?: FailResponse;
  run?: FailResponse;
  del?: FailResponse;
}

function mockFetch(opts: MockOpts = {}) {
  const state = {
    tasksV2: opts.tasksV2 ?? true,
    schedules: [...(opts.schedules ?? [SAT, SUN])],
    runs: [...(opts.runs ?? RUNS)],
  };
  const models = opts.models ?? ['cloud:deepseek-chat', 'local:qwen2.5:7b'];
  const defaultLabel = opts.defaultLabel === undefined ? 'deepseek-chat' : opts.defaultLabel;
  const json = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  const fn = vi.fn(async (url: string | URL, init?: RequestInit): Promise<Response> => {
    const href = String(url);
    const method = init?.method ?? 'GET';
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};

    if (href === `${BASE}/schedule` && method === 'GET') {
      return json({
        ok: true,
        blog: { id: 1, slug: SLUG, name: BLOG.name },
        schedules: state.schedules,
        runs: state.runs,
        features: { tasksV2: state.tasksV2 },
      });
    }
    if (href === `${BASE}/schedule` && method === 'POST') {
      if (opts.create) return json(opts.create.body, opts.create.status);
      const created: ScheduleTask = {
        ...SAT,
        ...(body as Partial<ScheduleTask>),
        id: 99,
        presetKey: null,
        topic: '',
        createdAt: '2026-12-07T00:00:00Z',
        updatedAt: '2026-12-07T00:00:00Z',
      };
      state.schedules = [...state.schedules, created];
      return json({ ok: true, schedule: created }, 201);
    }
    if (href === `${BASE}/schedule` && method === 'PUT') {
      return json({ ok: true, schedules: state.schedules });
    }
    const m = href.match(/^\/api\/blogs\/nevsky-hram\/schedule\/(\d+)(\/run)?$/);
    if (m) {
      const id = Number(m[1]);
      if (m[2] === '/run' && method === 'POST') {
        if (opts.run) return json(opts.run.body, opts.run.status);
        const run: RunFixture = { id: 200, scheduleId: id, status: 'success', attempts: 1, postId: 88, message: 'draft created', startedAt: '2026-12-07T12:00:00Z', finishedAt: '2026-12-07T12:00:30Z' };
        state.runs = [run, ...state.runs];
        return json({ ok: true, runId: 200, status: 'success', postId: 88, message: 'draft created' }, 202);
      }
      if (method === 'PATCH') {
        if (opts.patch) return json(opts.patch.body, opts.patch.status);
        state.schedules = state.schedules.map((t) =>
          t.id === id ? { ...t, ...(body as Partial<ScheduleTask>), updatedAt: '2026-12-07T00:00:00Z' } : t,
        );
        return json({ ok: true, schedule: state.schedules.find((t) => t.id === id) });
      }
      if (method === 'DELETE') {
        if (opts.del) return json(opts.del.body, opts.del.status);
        state.schedules = state.schedules.filter((t) => t.id !== id);
        return json({ ok: true });
      }
    }
    if (href === '/api/models') return json({ ok: true, models, defaultLabel });
    if (href === `${BASE}/agent-prompts`) return json(PROMPTS);
    if (href === BASE) return json({ ok: true, blog: BLOG });
    if (href.startsWith('/api/blog/posts')) return json({ posts: [] });
    return json({ ok: true });
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

function callsTo(fn: ReturnType<typeof mockFetch>, url: string, method?: string) {
  return fn.mock.calls.filter(
    ([u, init]) => String(u) === url && (method === undefined || (init?.method ?? 'GET') === method),
  );
}

function bodyOf(call: [string | URL, RequestInit?]): Record<string, unknown> {
  return JSON.parse(String(call[1]?.body)) as Record<string, unknown>;
}

async function openScheduleTab(): Promise<void> {
  const user = userEvent.setup();
  await screen.findByRole('tab', { name: 'Расписание' });
  await user.click(screen.getByRole('tab', { name: 'Расписание' }));
}

describe('Расписание v2 — карточки задач', () => {
  it('рендерит title, день/время/timezone, модель, enabled и last-run по schedule_id', async () => {
    mockFetch();
    render(<BlogDetail slug={SLUG} />);
    await openScheduleTab();

    expect(await screen.findByText(SAT.title)).toBeInTheDocument();
    expect(screen.getByText(SUN.title)).toBeInTheDocument();
    expect(screen.getByText('Суббота · 10:00 · Europe/Moscow')).toBeInTheDocument();
    expect(screen.getByText('Воскресенье · 10:00 · Europe/Moscow')).toBeInTheDocument();
    expect(screen.getByText('модель: По умолчанию')).toBeInTheDocument();
    expect(screen.getByText('модель: local:qwen2.5:7b')).toBeInTheDocument();

    const sat = within(screen.getByTestId('schedule-task-11'));
    const sun = within(screen.getByTestId('schedule-task-12'));
    expect(sat.getByText('включена')).toBeInTheDocument();
    expect(sun.getByText('выключена')).toBeInTheDocument();
    expect(sat.getAllByText('храмовый пресет')).toHaveLength(1);
    // Последний прогон (id DESC) — error (main RUN_STATUS_META: «ошибка» в
    // локальном времени, без сырого кода/UTC ISO); старый success не показывается.
    expect(sat.getByText('ошибка')).toBeInTheDocument();
    expect(sat.queryByText('success')).toBeNull();
    expect(sat.queryByText('2026-12-06T10:00:00Z')).toBeNull();
    expect(sun.getByText('запусков не было')).toBeInTheDocument();
    expect(sun.getByRole('button', { name: 'Выполнить сейчас' })).toBeDisabled();
  });
});

describe('Deep link ?tab=schedule', () => {
  it('открывает вкладку расписания сразу, без клика', async () => {
    search = '?tab=schedule';
    mockFetch();
    render(<BlogDetail slug={SLUG} />);
    expect(await screen.findByText('задачи по расписанию')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Расписание' })).toHaveAttribute('aria-selected', 'true');
  });

  it('неизвестное значение tab откатывается к обзору', async () => {
    search = '?tab=unknown';
    mockFetch();
    render(<BlogDetail slug={SLUG} />);
    expect(await screen.findByRole('tab', { name: 'Обзор' })).toHaveAttribute('aria-selected', 'true');
  });
});

describe('Модалка задачи', () => {
  it('поля скриншота: счётчики 50/8000, model select, collapsible «Дополнительно»', async () => {
    const user = userEvent.setup();
    const fn = mockFetch();
    render(<BlogDetail slug={SLUG} />);
    await openScheduleTab();
    await screen.findByTestId('schedule-task-12');
    await user.click(within(screen.getByTestId('schedule-task-12')).getByRole('button', { name: 'Изменить' }));

    const dialog = await screen.findByRole('dialog', { name: 'Изменить задачу по расписанию' });
    const d = within(dialog);
    expect(d.getByLabelText('Название задачи')).toHaveValue(SUN.title);
    expect(d.getByText('41 / 50')).toBeInTheDocument();
    expect(d.getByLabelText('Инструкции')).toHaveValue(SUN.instructions);
    expect(d.getByText(`${SUN.instructions.length} / 8000`)).toBeInTheDocument();
    expect(d.getByLabelText('Модель')).toHaveValue('local:qwen2.5:7b');
    expect(d.getByRole('option', { name: 'По умолчанию (deepseek-chat)' })).toBeInTheDocument();
    expect(d.getByLabelText('День недели')).toHaveValue('0');
    expect(d.getByLabelText('Время')).toHaveValue('10:00');
    expect(d.getByText('храмовый пресет')).toBeInTheDocument();
    expect(d.getByText(/Инструкции выполняются дословно/)).toBeInTheDocument();
    expect(d.getByText('Еженедельно')).toBeInTheDocument();

    // «Дополнительно» свёрнуто: полей нет; раскрытие показывает tri-state autoPublish.
    expect(d.queryByLabelText('Таймзона (IANA)')).toBeNull();
    await user.click(d.getByRole('button', { name: 'Дополнительно' }));
    expect(d.getByLabelText('Таймзона (IANA)')).toHaveValue('Europe/Moscow');
    // R13: у храмового пресета variants зафиксирован 1, контрол disabled.
    expect(d.getByLabelText('Вариантов поста')).toHaveValue('1');
    expect(d.getByLabelText('Вариантов поста')).toBeDisabled();
    expect(d.getByLabelText('Задача включена')).not.toBeChecked();
    expect(d.getByLabelText('Автопубликация')).toHaveValue('');
    expect(d.getByRole('option', { name: 'Наследовать правило блога' })).toBeInTheDocument();

    await user.click(d.getByRole('button', { name: 'Отмена' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(callsTo(fn, `${BASE}/schedule/12`, 'PATCH')).toHaveLength(0);
  });

  it('пустой allowlist: в select только «По умолчанию»', async () => {
    const user = userEvent.setup();
    mockFetch({ models: [], defaultLabel: null });
    render(<BlogDetail slug={SLUG} />);
    await openScheduleTab();
    await user.click(await screen.findByRole('button', { name: 'Добавить задачу' }));
    const dialog = await screen.findByRole('dialog', { name: 'Новая задача по расписанию' });
    const options = within(within(dialog).getByLabelText('Модель')).getAllByRole('option');
    expect(options).toHaveLength(1);
    expect(options[0]).toHaveTextContent('По умолчанию');
  });

  it('пустой title: inline-ошибка, запрос не уходит', async () => {
    const user = userEvent.setup();
    const fn = mockFetch();
    render(<BlogDetail slug={SLUG} />);
    await openScheduleTab();
    await user.click(await screen.findByRole('button', { name: 'Добавить задачу' }));
    const dialog = await screen.findByRole('dialog', { name: 'Новая задача по расписанию' });
    await user.click(within(dialog).getByRole('button', { name: 'Готово' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Название обязательно');
    expect(callsTo(fn, `${BASE}/schedule`, 'POST')).toHaveLength(0);
  });

  it('409: ошибка inline в модалке, диалог остаётся открытым', async () => {
    const user = userEvent.setup();
    mockFetch({ patch: { status: 409, body: { error: 'Слот Суббота 10:00 уже занят' } } });
    render(<BlogDetail slug={SLUG} />);
    await openScheduleTab();
    await screen.findByTestId('schedule-task-11');
    await user.click(within(screen.getByTestId('schedule-task-11')).getByRole('button', { name: 'Изменить' }));
    const dialog = await screen.findByRole('dialog', { name: 'Изменить задачу по расписанию' });
    await user.click(within(dialog).getByRole('button', { name: 'Готово' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Слот Суббота 10:00 уже занят');
    expect(screen.getByRole('dialog', { name: 'Изменить задачу по расписанию' })).toBeInTheDocument();
  });

  it('503 (flag выключен на сервере): ошибка inline в модалке', async () => {
    const user = userEvent.setup();
    mockFetch({ patch: { status: 503, body: { error: 'Задачи v2 выключены (BLOG_TASKS_V2=0)' } } });
    render(<BlogDetail slug={SLUG} />);
    await openScheduleTab();
    await screen.findByTestId('schedule-task-11');
    await user.click(within(screen.getByTestId('schedule-task-11')).getByRole('button', { name: 'Изменить' }));
    const dialog = await screen.findByRole('dialog', { name: 'Изменить задачу по расписанию' });
    await user.click(within(dialog).getByRole('button', { name: 'Готово' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Задачи v2 выключены (BLOG_TASKS_V2=0)');
  });
});

describe('Сохранение задачи', () => {
  it('PATCH по id (не PUT): тело и URL, без presetKey/topic/id; список обновляется', async () => {
    const user = userEvent.setup();
    const fn = mockFetch();
    render(<BlogDetail slug={SLUG} />);
    await openScheduleTab();
    await screen.findByTestId('schedule-task-11');
    await user.click(within(screen.getByTestId('schedule-task-11')).getByRole('button', { name: 'Изменить' }));
    const dialog = await screen.findByRole('dialog', { name: 'Изменить задачу по расписанию' });
    const titleInput = within(dialog).getByLabelText('Название задачи');
    await user.clear(titleInput);
    await user.type(titleInput, 'Новое название');
    await user.click(within(dialog).getByRole('button', { name: 'Готово' }));

    await waitFor(() => {
      const calls = callsTo(fn, `${BASE}/schedule/11`, 'PATCH');
      expect(calls).toHaveLength(1);
      expect(bodyOf(calls[0])).toMatchObject({
        title: 'Новое название',
        instructions: SAT.instructions,
        dayOfWeek: 6,
        timeLocal: '10:00',
        timezone: 'Europe/Moscow',
        model: null,
        variants: 1,
        enabled: true,
        autoPublish: false,
      });
      expect(bodyOf(calls[0])).not.toHaveProperty('presetKey');
      expect(bodyOf(calls[0])).not.toHaveProperty('topic');
      expect(bodyOf(calls[0])).not.toHaveProperty('id');
    });
    expect(callsTo(fn, `${BASE}/schedule`, 'PUT')).toHaveLength(0);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(await screen.findByText('Новое название')).toBeInTheDocument();
  });

  it('«По умолчанию» в select уходит как model: null', async () => {
    const user = userEvent.setup();
    const fn = mockFetch();
    render(<BlogDetail slug={SLUG} />);
    await openScheduleTab();
    await screen.findByTestId('schedule-task-12');
    await user.click(within(screen.getByTestId('schedule-task-12')).getByRole('button', { name: 'Изменить' }));
    const dialog = await screen.findByRole('dialog', { name: 'Изменить задачу по расписанию' });
    await user.selectOptions(within(dialog).getByLabelText('Модель'), '');
    await user.click(within(dialog).getByRole('button', { name: 'Готово' }));
    await waitFor(() => {
      const calls = callsTo(fn, `${BASE}/schedule/12`, 'PATCH');
      expect(calls).toHaveLength(1);
      expect(bodyOf(calls[0])).toMatchObject({ model: null, autoPublish: null, enabled: false });
    });
  });

  it('«Добавить задачу»: POST create с пустыми полями модалки', async () => {
    const user = userEvent.setup();
    const fn = mockFetch();
    render(<BlogDetail slug={SLUG} />);
    await openScheduleTab();
    await user.click(await screen.findByRole('button', { name: 'Добавить задачу' }));
    const dialog = await screen.findByRole('dialog', { name: 'Новая задача по расписанию' });
    const d = within(dialog);
    expect(d.getByLabelText('Название задачи')).toHaveValue('');
    expect(d.getByLabelText('Инструкции')).toHaveValue('');
    expect(d.getByLabelText('Модель')).toHaveValue('');
    await user.type(d.getByLabelText('Название задачи'), 'Утренняя заметка');
    await user.click(d.getByRole('button', { name: 'Готово' }));

    await waitFor(() => {
      const calls = callsTo(fn, `${BASE}/schedule`, 'POST');
      expect(calls).toHaveLength(1);
      expect(bodyOf(calls[0])).toMatchObject({
        title: 'Утренняя заметка',
        instructions: '',
        dayOfWeek: 6,
        timeLocal: '10:00',
        timezone: 'Europe/Moscow',
        model: null,
        variants: 1,
        enabled: true,
        autoPublish: null,
      });
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});

describe('Выполнить сейчас / Удалить', () => {
  it('run: ConfirmDialog про черновик → POST {} → 202, статус и runs обновлены', async () => {
    const user = userEvent.setup();
    const fn = mockFetch();
    render(<BlogDetail slug={SLUG} />);
    await openScheduleTab();
    await screen.findByTestId('schedule-task-11');
    await user.click(within(screen.getByTestId('schedule-task-11')).getByRole('button', { name: 'Выполнить сейчас' }));

    const confirm = await screen.findByRole('dialog', { name: 'Выполнить задачу сейчас?' });
    expect(within(confirm).getByText(/создастся черновик поста, без публикации/)).toBeInTheDocument();
    await user.click(within(confirm).getByRole('button', { name: 'Выполнить' }));

    await waitFor(() => {
      const calls = callsTo(fn, `${BASE}/schedule/11/run`, 'POST');
      expect(calls).toHaveLength(1);
      expect(bodyOf(calls[0])).toEqual({});
    });
    expect(await screen.findByText(/создан черновик/)).toBeInTheDocument();
    // Ссылка на пост есть и в outcome-баннере, и в last-run карточки (merged):
    // проверяем, что обе ведут на созданный пост, не фиксируя количество.
    const postLinks = screen.getAllByRole('link', { name: 'пост #88' });
    expect(postLinks.length).toBeGreaterThanOrEqual(1);
    expect(postLinks.every((a) => a.getAttribute('href') === '/blog/posts/88')).toBe(true);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    // runs обновлены повторным GET расписания (первичный load + refresh).
    expect(callsTo(fn, `${BASE}/schedule`, 'GET').length).toBeGreaterThanOrEqual(2);
    expect(within(screen.getByTestId('schedule-task-11')).getByText('готово')).toBeInTheDocument();
  });

  it('error-run (fail-closed календарь) виден честно, без поста', async () => {
    const user = userEvent.setup();
    mockFetch({ run: { status: 202, body: { ok: true, runId: 201, status: 'error', postId: null, message: 'church calendar fail-closed' } } });
    render(<BlogDetail slug={SLUG} />);
    await openScheduleTab();
    await screen.findByTestId('schedule-task-11');
    await user.click(within(screen.getByTestId('schedule-task-11')).getByRole('button', { name: 'Выполнить сейчас' }));
    const confirm = await screen.findByRole('dialog', { name: 'Выполнить задачу сейчас?' });
    await user.click(within(confirm).getByRole('button', { name: 'Выполнить' }));
    expect(await screen.findByText(/прогон завершился ошибкой/)).toBeInTheDocument();
    expect(screen.getByText('church calendar fail-closed')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /пост #/ })).toBeNull();
  });

  it('delete: ConfirmDialog → DELETE по id, карточка исчезает', async () => {
    const user = userEvent.setup();
    const fn = mockFetch();
    render(<BlogDetail slug={SLUG} />);
    await openScheduleTab();
    await screen.findByTestId('schedule-task-12');
    await user.click(within(screen.getByTestId('schedule-task-12')).getByRole('button', { name: 'Удалить' }));
    const confirm = await screen.findByRole('dialog', { name: 'Удалить задачу?' });
    await user.click(within(confirm).getByRole('button', { name: 'Удалить' }));
    await waitFor(() => expect(callsTo(fn, `${BASE}/schedule/12`, 'DELETE')).toHaveLength(1));
    await waitFor(() => expect(screen.queryByTestId('schedule-task-12')).toBeNull());
    expect(screen.getByTestId('schedule-task-11')).toBeInTheDocument();
  });
});

describe('Flag-off: legacy-редактор', () => {
  it('tasksV2=false: слоты и PUT сохранены, v2-кнопок нет', async () => {
    const user = userEvent.setup();
    const fn = mockFetch({ tasksV2: false });
    render(<BlogDetail slug={SLUG} />);
    await openScheduleTab();
    expect(await screen.findByRole('button', { name: 'Добавить слот' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Сохранить расписание' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Добавить задачу' })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Добавить слот' }));
    await user.click(screen.getByRole('button', { name: 'Сохранить расписание' }));
    await waitFor(() => {
      const calls = callsTo(fn, `${BASE}/schedule`, 'PUT');
      expect(calls).toHaveLength(1);
      const body = bodyOf(calls[0]) as { entries?: unknown[] };
      expect(body.entries).toHaveLength(3);
    });
  });
});
