// @vitest-environment jsdom
// UI: разовый праздничный пост на вкладке «Расписание» — POST и появление в списке.
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  usePathname: () => '/blog/settings/nevsky-hram',
  useRouter: () => ({ push: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

import { ToastProvider } from '../../app/components/ui/Toast';
import { BlogDetail } from '../../app/blog/settings/[slug]/BlogDetail';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const BLOG = {
  id: 3,
  slug: 'nevsky-hram',
  name: 'Невский храм',
  profile: 'default',
  hasProfile: true,
  tgChatId: '-100777',
  tgChatIdSet: true,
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

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('BlogDetail: разовый праздничный пост', () => {
  it('POST с датой/временем и autoPublish, затем строка в списке', async () => {
    const created = {
      id: 5,
      runDate: '2027-01-07',
      timeLocal: '09:00',
      timezone: 'Europe/Moscow',
      topic: 'Рождество',
      comment: 'служба в 9:00',
      variants: 1,
      autoPublish: true,
      enabled: true,
      createdAt: '2026-12-01 10:00:00',
      updatedAt: '2026-12-01 10:00:00',
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === '/api/blogs/nevsky-hram' && method === 'GET') return json({ blog: BLOG });
      if (url === '/api/blogs/nevsky-hram/agent-prompts') return json({ prompts: [], customCount: 0 });
      if (url === '/api/blogs/nevsky-hram/schedule') return json({ schedules: [], runs: [] });
      if (url === '/api/blogs/nevsky-hram/one-off-posts' && method === 'GET') {
        return json({ oneOffs: [], runs: [] });
      }
      if (url === '/api/blogs/nevsky-hram/one-off-posts' && method === 'POST') {
        return json({ ok: true, oneOff: created }, 201);
      }
      if (url === '/api/blog/posts?limit=5&blog=nevsky-hram') return json({ posts: [] });
      return json({});
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <ToastProvider>
        <BlogDetail slug="nevsky-hram" />
      </ToastProvider>,
    );
    const user = userEvent.setup();
    await screen.findByRole('tablist', { name: 'Разделы блога' });
    await user.click(screen.getByRole('tab', { name: 'Расписание' }));

    await user.type(screen.getByLabelText('тема / фокус'), 'Рождество');
    await user.type(screen.getByLabelText('комментарий автора (необязательно)'), 'служба в 9:00');
    await user.click(screen.getByRole('button', { name: 'Запланировать пост' }));

    await screen.findByText('Рождество');
    const postCall = fetchMock.mock.calls.find(
      ([url, init]) =>
        String(url) === '/api/blogs/nevsky-hram/one-off-posts' &&
        (init as RequestInit | undefined)?.method === 'POST',
    );
    expect(postCall).toBeTruthy();
    const body = JSON.parse(String((postCall?.[1] as RequestInit).body)) as Record<string, unknown>;
    expect(body).toMatchObject({
      runDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      timeLocal: '09:00',
      timezone: 'Europe/Moscow',
      topic: 'Рождество',
      comment: 'служба в 9:00',
      variants: 1,
      autoPublish: true,
    });
    await waitFor(() => {
      expect(screen.getByText(/ещё не запускался/)).toBeTruthy();
    });
  });
});
