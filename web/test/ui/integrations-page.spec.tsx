// @vitest-environment jsdom
// UI: /integrations — mount-загрузка двух независимых списков (webhooks и
// входящие хуки) идёт параллельно: второй fetch уходит, не дожидаясь ответа
// первого. Prove-It: на последовательном await()-коде второй вызов появляется
// только после резолва первого, и первый ассерт «fetch вызван 2 раза» падает.
// Границы не мокаются: страница целиком клиентская, сеть — стаб fetch.
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import IntegrationsPage from '../../app/integrations/page';

function json(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as Response;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('IntegrationsPage: параллельная загрузка списков', () => {
  it('оба fetch уходят до резолва первого; данные обоих списков рендерятся', async () => {
    const webhooks = deferred<Response>();
    const inbound = deferred<Response>();
    const fetchMock = vi.fn((input: RequestInfo | URL) =>
      String(input) === '/api/integrations/webhooks' ? webhooks.promise : inbound.promise,
    );
    vi.stubGlobal('fetch', fetchMock);

    render(<IntegrationsPage />);
    // Только флаш микротасков: ни один из промисов ещё не резолвнут.
    await act(async () => {});

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.map(([input]) => String(input))).toEqual([
      '/api/integrations/webhooks',
      '/api/integrations/inbound',
    ]);

    await act(async () => {
      webhooks.resolve(
        json({
          webhooks: [
            {
              id: 1,
              name: 'CI hook',
              url: 'https://example.com/hook',
              hasSecret: true,
              events: ['post_published'],
              enabled: true,
            },
          ],
        }),
      );
      inbound.resolve(
        json({
          hooks: [
            {
              id: 2,
              name: 'От CI',
              target: 'notification',
              url: 'https://example.com/inbound',
              createdAt: '2026-01-01T00:00:00.000Z',
            },
          ],
        }),
      );
    });

    expect(screen.getByText('CI hook')).toBeInTheDocument();
    expect(screen.getByText('От CI')).toBeInTheDocument();
  });

  it('сбой второго запроса не роняет первый список и не даёт unhandled rejection', async () => {
    const fetchMock = vi.fn((input: RequestInfo | URL) =>
      String(input) === '/api/integrations/webhooks'
        ? Promise.resolve(
            json({
              webhooks: [
                {
                  id: 1,
                  name: 'CI hook',
                  url: 'https://example.com/hook',
                  hasSecret: true,
                  events: ['post_published'],
                  enabled: true,
                },
              ],
            }),
          )
        : Promise.reject(new Error('network down')),
    );
    vi.stubGlobal('fetch', fetchMock);

    render(<IntegrationsPage />);

    // Первый список отрисован, несмотря на reject второго запроса.
    expect(await screen.findByText('CI hook')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // Второй список деградировал до пустого состояния, страница жива.
    expect(screen.getByText('Входящих хуков нет')).toBeInTheDocument();
  });
});
