// @vitest-environment jsdom
// UI: missed-слот в истории расписания — русская подпись «пропущен», warn-тон,
// без сырого `missed`; one-off строка тоже показывает подпись, не статус-код.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('next/navigation', () => ({
  usePathname: () => '/blog/settings/lookatfacts',
  useRouter: () => ({ push: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

import { BlogDetail } from '../../app/blog/settings/[slug]/BlogDetail';
import { ToastProvider } from '../../app/components/ui/Toast';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function json(data: unknown): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

const BLOG = {
  id: 1,
  slug: 'lookatfacts',
  name: 'Иди на факты глянь',
  profile: 'default',
  hasProfile: true,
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

const MISSED_MESSAGE =
  'Слот 2026-10-24 10:00 (Europe/Moscow) пропущен: окно 180 мин истекло, запуска не было';

describe('BlogDetail: missed-статус в истории расписания', () => {
  it('показывает «пропущен» и не показывает attempts=0', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/blogs/lookatfacts') return json({ blog: BLOG });
        if (url === '/api/blogs/lookatfacts/agent-prompts') return json({ prompts: [], customCount: 0 });
        if (url === '/api/blogs/lookatfacts/schedule') {
          return json({
            schedules: [
              {
                dayOfWeek: 6,
                timeLocal: '10:00',
                timezone: 'Europe/Moscow',
                topic: 'субботний сбор',
                variants: 1,
                enabled: true,
              },
            ],
            runs: [
              {
                id: 11,
                status: 'success',
                attempts: 1,
                postId: 55,
                message: 'Пост создан и опубликован',
                startedAt: '2026-10-17T07:00:00.000Z',
              },
              {
                id: 12,
                status: 'missed',
                attempts: 0,
                postId: null,
                message: MISSED_MESSAGE,
                startedAt: '2026-10-24T10:01:00.000Z',
              },
              {
                id: 13,
                status: 'paused',
                attempts: 0,
                postId: null,
                message: 'Неизвестный статус',
                startedAt: '2026-10-24T11:01:00.000Z',
              },
            ],
          });
        }
        if (url === '/api/blogs/lookatfacts/one-off-posts') return json({ oneOffs: [], runs: [] });
        if (url === '/api/blog/posts?limit=5&blog=lookatfacts') return json({ posts: [] });
        return json({});
      }),
    );

    render(
      <ToastProvider>
        <BlogDetail slug="lookatfacts" />
      </ToastProvider>,
    );

    await screen.findByText('последние запуски расписания');
    expect(screen.getByText('пропущен')).toBeInTheDocument();
    expect(screen.getByText('пропущен')).toHaveClass('text-warn');
    expect(screen.queryByText('missed')).toBeNull();
    expect(screen.getByText(MISSED_MESSAGE)).toBeInTheDocument();
    expect(screen.queryByText('попыток: 0')).toBeNull();
    expect(screen.getByText('paused')).toBeInTheDocument();
    expect(screen.getByText('paused')).toHaveClass('text-dim');
  });

  it('в разовом посте показывает «пропущен», не сырой статус', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/blogs/lookatfacts') return json({ blog: BLOG });
        if (url === '/api/blogs/lookatfacts/agent-prompts') return json({ prompts: [], customCount: 0 });
        if (url === '/api/blogs/lookatfacts/schedule') return json({ schedules: [], runs: [] });
        if (url === '/api/blogs/lookatfacts/one-off-posts') {
          return json({
            oneOffs: [
              {
                id: 5,
                runDate: '2026-12-25',
                timeLocal: '10:00',
                timezone: 'Europe/Moscow',
                topic: 'Рождество',
                comment: '',
                variants: 1,
                autoPublish: true,
                enabled: true,
                createdAt: '2026-12-01T00:00:00.000Z',
                updatedAt: '2026-12-01T00:00:00.000Z',
              },
            ],
            runs: [
              {
                id: 8,
                oneOffId: 5,
                status: 'missed',
                attempts: 0,
                postId: null,
                message: MISSED_MESSAGE,
                startedAt: '2026-12-25T10:01:00.000Z',
                finishedAt: '2026-12-25T10:01:00.000Z',
              },
            ],
          });
        }
        if (url === '/api/blog/posts?limit=5&blog=lookatfacts') return json({ posts: [] });
        if (url === '/api/automation') return json({ rules: [] });
        return json({});
      }),
    );

    render(
      <ToastProvider>
        <BlogDetail slug="lookatfacts" />
      </ToastProvider>,
    );
    const user = userEvent.setup();
    await screen.findByRole('tablist', { name: 'Разделы блога' });
    await user.click(screen.getByRole('tab', { name: 'Расписание' }));

    expect(await screen.findByText(/пропущен:/)).toBeInTheDocument();
    expect(screen.queryByText(/missed:/)).toBeNull();
  });
});
