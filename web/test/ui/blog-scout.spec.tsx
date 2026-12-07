// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import BlogScoutPage from '../../app/blog/scout/page';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function blogsResponse(): Response {
  return new Response(JSON.stringify({ blogs: [{ slug: 'main', name: 'Главный' }] }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function sseResponse(events: unknown[]): Response {
  return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

describe('BlogScoutPage: примеры запросов', () => {
  it('клик по примеру подставляет запрос в поле', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => blogsResponse()));

    render(<BlogScoutPage />);
    const user = userEvent.setup();

    const input = screen.getByRole('textbox', { name: 'Запрос' });
    await user.click(
      screen.getByRole('button', { name: 'Футбольные новости мужского футбола АПЛ и Челси' }),
    );
    expect(input).toHaveValue('Футбольные новости мужского футбола АПЛ и Челси');

    await user.click(screen.getByRole('button', { name: 'Продвинутая статистика по Челси' }));
    expect(input).toHaveValue('Продвинутая статистика по Челси');
  });

  it('показывает источники Mastodon/Lemmy/Sports.ru и не упоминает Reddit', () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ blogs: [] }))));
    render(<BlogScoutPage />);

    expect(screen.getByText(/Mastodon \+ Lemmy \+ Sports\.ru/)).toBeInTheDocument();
    expect(screen.queryByText(/Reddit/i)).toBeNull();
  });

  it('Enter в «Запросе» запускает прогон (form submit, канон support-form.spec)', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/blogs') return blogsResponse();
      if (url === '/api/blog/scout') {
        bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return sseResponse([
          { type: 'stage', step: 'start' },
          { type: 'done', ranked: [], agents: [] },
        ]);
      }
      return new Response('{}', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<BlogScoutPage />);
    const user = userEvent.setup();
    const query = screen.getByRole('textbox', { name: 'Запрос' });
    await user.type(query, 'трансферы АПЛ');

    // Enter = submit формы (S4): без хендлеров на самом инпуте.
    fireEvent.submit(query.closest('form') as HTMLFormElement);

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toMatchObject({ hours: 24, topK: 3, query: 'трансферы АПЛ', llm: 'cloud' });
    expect(bodies[0]).not.toHaveProperty('twitterHandles');
  });
});

describe('BlogScoutPage: X (Twitter)', () => {
  it('включение X показывает поле handles; невалидный handle — ошибка и disabled', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => blogsResponse()));
    render(<BlogScoutPage />);
    const user = userEvent.setup();

    const submit = screen.getByRole('button', { name: 'Запустить' });
    expect(submit).toBeEnabled();

    await user.click(screen.getByRole('checkbox', { name: 'X (Twitter)' }));
    const handles = screen.getByRole('textbox', { name: 'Блогеры X через запятую' });
    expect(handles).toBeInTheDocument();
    // Пусто при включённом X — запуск заблокирован.
    expect(screen.getByText('Добавьте хотя бы одного блогера')).toBeInTheDocument();
    expect(submit).toBeDisabled();

    await user.type(handles, 'bad-handle');
    expect(screen.getByText(/bad-handle/)).toBeInTheDocument();
    expect(submit).toBeDisabled();
  });

  it('валидные handles нормализуются и уходят в body с authorHype/3 дня', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/blogs') return blogsResponse();
        if (url === '/api/blog/scout') {
          bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
          return sseResponse([
            { type: 'stage', step: 'twitter' },
            { type: 'done', ranked: [], agents: [] },
          ]);
        }
        return new Response('{}', { status: 200 });
      }),
    );

    render(<BlogScoutPage />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('checkbox', { name: 'X (Twitter)' }));
    await user.type(
      screen.getByRole('textbox', { name: 'Блогеры X через запятую' }),
      'markrstats, @FabrizioRomano',
    );

    const submit = screen.getByRole('button', { name: 'Запустить' });
    expect(submit).toBeEnabled();
    fireEvent.submit(screen.getByRole('textbox', { name: 'Запрос' }).closest('form') as HTMLFormElement);

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toMatchObject({
      enableTwitter: true,
      twitterHandles: ['markrstats', 'FabrizioRomano'],
      twitterRefresh: true,
      twitterRanking: 'authorHype',
      twitterWindowDays: 3,
    });
  });

  it('поле handles X стоит выше кнопки «Запустить» (ошибка рядом с CTA)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => blogsResponse()));
    render(<BlogScoutPage />);
    const user = userEvent.setup();

    await user.click(screen.getByRole('checkbox', { name: 'X (Twitter)' }));
    const handles = screen.getByRole('textbox', { name: 'Блогеры X через запятую' });
    const submit = screen.getByRole('button', { name: 'Запустить' });

    // compareDocumentPosition: handles идёт раньше submit в DOM.
    expect(
      handles.compareDocumentPosition(submit) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.getByText('Добавьте хотя бы одного блогера')).toBeInTheDocument();
    expect(submit).toBeDisabled();
  });
});

describe('BlogScoutPage: стадии SSE', () => {
  it('sources показывает «Собираю RSS, форумы и Telegram…» вместо X', async () => {
    const holder: { controller?: ReadableStreamDefaultController<Uint8Array> } = {};
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/blogs') return blogsResponse();
        if (url === '/api/blog/scout') {
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                holder.controller = controller;
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        }
        return new Response('{}', { status: 200 });
      }),
    );

    const push = async (payload: unknown): Promise<void> => {
      const controller = holder.controller;
      if (!controller) throw new Error('stream not started');
      await act(async () => {
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`));
      });
    };

    render(<BlogScoutPage />);
    fireEvent.submit(
      screen.getByRole('textbox', { name: 'Запрос' }).closest('form') as HTMLFormElement,
    );
    await waitFor(() => expect(holder.controller).toBeDefined());

    await push({ type: 'stage', step: 'twitter' });
    expect(screen.getByText('Загружаю посты из X…')).toBeInTheDocument();

    await push({ type: 'stage', step: 'sources' });
    expect(screen.getByText('Собираю RSS, форумы и Telegram…')).toBeInTheDocument();
    expect(screen.queryByText('Загружаю посты из X…')).toBeNull();

    await act(async () => {
      holder.controller?.close();
    });
  });
});

describe('BlogScoutPage: агенты-источники', () => {
  it('done с topics рендерит details/темы, агент без topics не роняет страницу', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/blogs') return blogsResponse();
        if (url === '/api/blog/scout') {
          return sseResponse([
            { type: 'stage', step: 'start' },
            {
              type: 'done',
              ranked: [],
              agents: [
                {
                  agent: 'rss',
                  count: 2,
                  error: null,
                  topics: [
                    {
                      title: 'Челси обыграл Арсенал',
                      url: 'https://example.com/news/1',
                      source: 'rss',
                    },
                    { title: 'Без ссылки', url: null, source: 'rss' },
                  ],
                },
                { agent: 'forum', count: 0, error: 'timeout' },
              ],
            },
          ]);
        }
        return new Response('{}', { status: 200 });
      }),
    );

    render(<BlogScoutPage />);
    fireEvent.submit(
      screen.getByRole('textbox', { name: 'Запрос' }).closest('form') as HTMLFormElement,
    );

    expect(await screen.findByText('Агенты-источники (2)')).toBeInTheDocument();
    expect(
      screen.getByText('Кандидаты до оркестратора; кликните агента, чтобы увидеть темы.'),
    ).toBeInTheDocument();
    expect(screen.getByText('RSS')).toBeInTheDocument();
    expect(screen.getByText('кандидатов: 2')).toBeInTheDocument();
    expect(screen.getByText('Челси обыграл Арсенал')).toBeInTheDocument();
    expect(screen.getByText('Без ссылки')).toBeInTheDocument();
    expect(screen.getAllByText('(rss)')).toHaveLength(2);

    const links = screen.getAllByRole('link', { name: 'открыть ↗' });
    expect(links).toHaveLength(1);
    expect(links[0]).toHaveAttribute('href', 'https://example.com/news/1');
    expect(links[0]).toHaveAttribute('target', '_blank');

    expect(screen.getByText('кандидатов: 0')).toBeInTheDocument();
    expect(screen.getByText('ошибка: timeout')).toBeInTheDocument();
    expect(screen.getByText('темы не переданы')).toBeInTheDocument();
    // count == topics.length — подписи «показаны первые» нет.
    expect(screen.queryByText(/показаны первые/)).toBeNull();
  });

  it('count больше topics — «показаны первые N из count»', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/blogs') return blogsResponse();
        if (url === '/api/blog/scout') {
          return sseResponse([
            { type: 'stage', step: 'start' },
            {
              type: 'done',
              ranked: [],
              agents: [
                {
                  agent: 'rss',
                  count: 25,
                  error: null,
                  topics: [
                    { title: 'Тема 1', url: null, source: 'rss' },
                    { title: 'Тема 2', url: null, source: 'rss' },
                  ],
                },
              ],
            },
          ]);
        }
        return new Response('{}', { status: 200 });
      }),
    );

    render(<BlogScoutPage />);
    fireEvent.submit(
      screen.getByRole('textbox', { name: 'Запрос' }).closest('form') as HTMLFormElement,
    );

    expect(await screen.findByText('кандидатов: 25')).toBeInTheDocument();
    expect(screen.getByText('показаны первые 2 из 25')).toBeInTheDocument();
  });

  it('done без topics у агента показывает «темы не переданы»', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/blogs') return blogsResponse();
        if (url === '/api/blog/scout') {
          return sseResponse([
            { type: 'stage', step: 'start' },
            { type: 'done', ranked: [], agents: [{ agent: 'twitter', count: 0, error: null }] },
          ]);
        }
        return new Response('{}', { status: 200 });
      }),
    );

    render(<BlogScoutPage />);
    fireEvent.submit(
      screen.getByRole('textbox', { name: 'Запрос' }).closest('form') as HTMLFormElement,
    );

    expect(await screen.findByText('Агенты-источники (1)')).toBeInTheDocument();
    expect(screen.getByText('темы не переданы')).toBeInTheDocument();
  });
});
