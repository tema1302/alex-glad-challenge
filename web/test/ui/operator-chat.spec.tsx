// @vitest-environment jsdom
// UI: чат оператора (план §8, AC10/AC11). История, chips, diff-карточка «было→станет»,
// Подтвердить/Отмена (confirmToken/cancel), awaiting_instructions, inline-ошибки
// 409/429 (+retryAfter), ссылка ?tab=schedule, XSS (текст как текст), flag-off заглушка
// server-страницы. fetch мокается, сети нет.
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { OperatorChat } from '../../app/operator/OperatorChat';
import OperatorPage from '../../app/operator/page';

// Флаг OPERATOR_ENABLED: server-страница читает isOperatorEnabled() из env-модуля.
// Модуль мокается целиком (реальный env тянет core/server-only — в UI-тесте не нужен).
const envMock = vi.hoisted(() => ({ enabled: true }));
vi.mock('../../lib/server/env', () => ({
  isOperatorEnabled: () => envMock.enabled,
}));

const SESSION_ID = 'o-123e4567-e89b-12d3-a456-426614174000';
const TOKEN = 'a'.repeat(64);
const EXPIRES_AT = '2026-12-07T12:10:00.000Z';

// TaskDto (§3.3) — воскресная preset-задача; after отличается только enabled.
const TASK_BEFORE = {
  id: 2,
  title: 'Воскресный пост для канала Невского храма',
  instructions: 'x'.repeat(2733),
  model: null,
  presetKey: 'temple-sunday',
  dayOfWeek: 0,
  timeLocal: '10:00',
  timezone: 'Europe/Moscow',
  topic: 'Воскресная заметка: служба, Евангелие дня, мысли настоятеля',
  variants: 1,
  enabled: true,
  autoPublish: false,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
};
const TASK_AFTER = { ...TASK_BEFORE, enabled: false };

const PENDING_DISABLE = {
  token: TOKEN,
  tool: 'schedule_set_enabled',
  args: { slug: 'nevsky-hram', id: 2, enabled: false },
  diff: { before: TASK_BEFORE, after: TASK_AFTER },
  expiresAt: EXPIRES_AT,
};

function jsonResponse(status: number, body: unknown): Response {
  const ok = status >= 200 && status < 300;
  return { ok, status, json: async () => body } as Response;
}

function okResponse(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { ok: true, sessionId: SESSION_ID, answer: 'Готово.', actions: [], state: 'idle', ...overrides };
}

let fetchMock: ReturnType<typeof vi.fn>;

// POST /api/operator → один фиксированный ответ; прочие URL — 404 (страховка от сети).
function stubPost(status: number, body: unknown): void {
  fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === '/api/operator' && init?.method === 'POST') return jsonResponse(status, body);
    return jsonResponse(404, { error: 'unexpected fetch in test' });
  });
}

function postBodies(): Array<Record<string, unknown>> {
  return fetchMock.mock.calls
    .filter(([url, init]) => String(url) === '/api/operator' && (init as RequestInit | undefined)?.method === 'POST')
    .map(([, init]) => JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>);
}

beforeEach(() => {
  localStorage.clear();
  envMock.enabled = true;
  fetchMock = vi.fn(async () => jsonResponse(404, { error: 'unexpected fetch in test' }));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('OperatorChat: отправка и история', () => {
  it('chip отправляет текст примера дословно; ответ рендерится; сессия сохраняется', async () => {
    stubPost(200, okResponse({ answer: 'Показываю задачи храма.' }));
    const user = userEvent.setup();
    render(<OperatorChat />);

    await user.click(screen.getByRole('button', { name: 'Покажи регулярные задачи храма' }));
    await screen.findByText('Показываю задачи храма.');

    const bodies = postBodies();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toEqual({ text: 'Покажи регулярные задачи храма' }); // без sessionId — сервер создаст
    expect(localStorage.getItem('operator-session-id')).toBe(SESSION_ID);
    // Реплика пользователя осталась в истории (chip + bubble).
    expect(screen.getAllByText('Покажи регулярные задачи храма').length).toBeGreaterThanOrEqual(2);
    // Focus-management: после ответа без pending фокус вернулся в композер.
    expect(screen.getByLabelText('Сообщение оператору')).toHaveFocus();
  });

  it('Enter отправляет сообщение из композера', async () => {
    stubPost(200, okResponse({ answer: 'Ответ оператора.' }));
    const user = userEvent.setup();
    render(<OperatorChat />);

    await user.type(screen.getByLabelText('Сообщение оператору'), 'Покажи задачи{Enter}');
    await screen.findByText('Ответ оператора.');
    expect(postBodies()[0]).toMatchObject({ text: 'Покажи задачи' });
  });

  it('после reload история и pending восстанавливаются GET по сохранённому sessionId', async () => {
    localStorage.setItem('operator-session-id', SESSION_ID);
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      if (String(input) === `/api/operator?sessionId=${SESSION_ID}`) {
        return jsonResponse(200, {
          ok: true,
          sessionId: SESSION_ID,
          messages: [
            { role: 'user', content: 'Удали субботнюю', ts: '2026-12-07T12:00:00Z' },
            { role: 'assistant', content: 'Подтвердите удаление.', ts: '2026-12-07T12:00:01Z' },
          ],
          state: 'awaiting_confirmation',
          pending: {
            token: TOKEN,
            tool: 'schedule_delete',
            args: { slug: 'nevsky-hram', id: 1 },
            diff: { before: { ...TASK_BEFORE, id: 1, dayOfWeek: 6 }, after: null },
            expiresAt: EXPIRES_AT,
          },
        });
      }
      return jsonResponse(404, { error: 'unexpected fetch in test' });
    });
    render(<OperatorChat />);

    expect(await screen.findByText('Удали субботнюю')).toBeInTheDocument();
    expect(screen.getByText('Подтвердите удаление.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Подтвердить' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Отмена' })).toBeInTheDocument();
  });
});

describe('OperatorChat: pending-карточка и confirm', () => {
  // Первый POST (text) → pending; POST с confirmToken/cancel → финальный ответ.
  function stubConfirmFlow(finalBody: Record<string, unknown>): void {
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === '/api/operator' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        if (body.confirmToken || body.cancel) return jsonResponse(200, okResponse(finalBody));
        return jsonResponse(200, okResponse({
          answer: 'Подтвердите выключение.',
          state: 'awaiting_confirmation',
          pending: PENDING_DISABLE,
        }));
      }
      return jsonResponse(404, { error: 'unexpected fetch in test' });
    });
  }

  it('diff «было → станет» по полям задачи; Подтвердить шлёт confirmToken', async () => {
    stubConfirmFlow({
      answer: 'Задача выключена.',
      actions: [{ tool: 'schedule_set_enabled', status: 'done', result: 'updated id=2' }],
    });
    const user = userEvent.setup();
    render(<OperatorChat />);

    await user.click(screen.getByRole('button', { name: 'Выключи воскресную' }));
    await screen.findByText('Подтвердите выключение.');

    // Колонки diff и значения полей TaskDto.
    expect(screen.getByText('Было')).toBeInTheDocument();
    expect(screen.getByText('Станет')).toBeInTheDocument();
    expect(screen.getByText('вкл')).toBeInTheDocument();
    expect(screen.getByText('выкл')).toBeInTheDocument();
    expect(screen.getAllByText('2733 симв.')).toHaveLength(2); // instructions — только длина
    expect(screen.getAllByText('по умолчанию')).toHaveLength(2); // model null
    expect(screen.getAllByText('воскресенье')).toHaveLength(2);
    expect(screen.getAllByText('10:00')).toHaveLength(2);
    expect(screen.getByText('schedule_set_enabled')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Подтвердить' }));
    await screen.findByText('Задача выключена.');

    const bodies = postBodies();
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toEqual({ sessionId: SESSION_ID, confirmToken: TOKEN });
    // Карточка ушла, бейдж действия виден.
    expect(screen.queryByRole('button', { name: 'Подтвердить' })).not.toBeInTheDocument();
    expect(screen.getByText('schedule_set_enabled · done')).toBeInTheDocument();
    expect(screen.getByText('updated id=2')).toBeInTheDocument();
  });

  it('Отмена шлёт {sessionId, cancel:true} и снимает карточку', async () => {
    stubConfirmFlow({ answer: 'Действие отменено.' });
    const user = userEvent.setup();
    render(<OperatorChat />);

    await user.click(screen.getByRole('button', { name: 'Выключи воскресную' }));
    await screen.findByText('Подтвердите выключение.');
    await user.click(screen.getByRole('button', { name: 'Отмена' }));
    await screen.findByText('Действие отменено.');

    expect(postBodies()[1]).toEqual({ sessionId: SESSION_ID, cancel: true });
    expect(screen.queryByRole('button', { name: 'Подтвердить' })).not.toBeInTheDocument();
  });

  it('ссылка на задачи ведёт в /blog/settings/<slug>?tab=schedule', async () => {
    stubPost(200, okResponse({
      answer: 'Подтвердите выключение.',
      state: 'awaiting_confirmation',
      pending: PENDING_DISABLE,
    }));
    const user = userEvent.setup();
    render(<OperatorChat />);

    await user.click(screen.getByRole('button', { name: 'Выключи воскресную' }));
    await screen.findByText('Подтвердите выключение.');

    const link = screen.getByRole('link', { name: 'Расписание блога nevsky-hram' });
    expect(link).toHaveAttribute('href', '/blog/settings/nevsky-hram?tab=schedule');
  });
});

describe('OperatorChat: состояния и ошибки', () => {
  it('awaiting_instructions показывает подсказку про текст инструкций', async () => {
    stubPost(200, okResponse({ answer: 'Задача почти создана.', state: 'awaiting_instructions' }));
    const user = userEvent.setup();
    render(<OperatorChat />);

    await user.click(screen.getByRole('button', { name: 'Добавь воскресную задачу на 10:00' }));
    expect(await screen.findByText('Пришлите текст инструкций одним сообщением')).toBeInTheDocument();
  });

  it('409 показывается inline из {error}', async () => {
    stubPost(409, { error: 'diff устарел, запросите заново' });
    const user = userEvent.setup();
    render(<OperatorChat />);

    await user.click(screen.getByRole('button', { name: 'Удали субботнюю' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('diff устарел, запросите заново');
  });

  it('429 показывает retryAfter из ответа', async () => {
    stubPost(429, { error: 'слишком много запросов', retryAfter: 42 });
    const user = userEvent.setup();
    render(<OperatorChat />);

    await user.click(screen.getByRole('button', { name: 'Покажи регулярные задачи храма' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('слишком много запросов');
    expect(screen.getByText('Повторите через 42 с.')).toBeInTheDocument();
  });

  it('loading: кнопка отправки заблокирована и aria-busy, пока запрос в полёте', async () => {
    let resolvePost: ((r: Response) => void) | undefined;
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === '/api/operator' && init?.method === 'POST') {
        return new Promise<Response>((resolve) => { resolvePost = resolve; });
      }
      return Promise.resolve(jsonResponse(404, { error: 'unexpected fetch in test' }));
    });
    const user = userEvent.setup();
    render(<OperatorChat />);

    await user.click(screen.getByRole('button', { name: 'Покажи регулярные задачи храма' }));
    const sendButton = screen.getByRole('button', { name: 'Отправить' });
    await waitFor(() => expect(sendButton).toBeDisabled());
    expect(sendButton).toHaveAttribute('aria-busy', 'true');

    await act(async () => {
      resolvePost?.(jsonResponse(200, okResponse({ answer: 'Готово после ожидания.' })));
    });
    await screen.findByText('Готово после ожидания.');
    expect(sendButton).not.toHaveAttribute('aria-busy');
  });

  it('XSS: текст ответа с <script> рендерится как текст, не как разметка', async () => {
    const evil = '<script>alert("xss")</script> и <b>жирный</b>';
    stubPost(200, okResponse({ answer: evil }));
    const user = userEvent.setup();
    const { container } = render(<OperatorChat />);

    await user.click(screen.getByRole('button', { name: 'Покажи регулярные задачи храма' }));
    expect(await screen.findByText(evil)).toBeInTheDocument();
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('b')).toBeNull();
  });
});

describe('OperatorPage: флаг OPERATOR_ENABLED', () => {
  it('flag-off: server-страница показывает заглушку, чата нет', () => {
    envMock.enabled = false;
    render(<OperatorPage />);
    expect(screen.getByText('Оператор выключен (OPERATOR_ENABLED=0)')).toBeInTheDocument();
    expect(screen.queryByLabelText('Сообщение оператору')).not.toBeInTheDocument();
  });

  it('flag-on: server-страница рендерит чат', () => {
    envMock.enabled = true;
    render(<OperatorPage />);
    expect(screen.getByRole('heading', { name: 'Оператор расписания' })).toBeInTheDocument();
    expect(screen.getByLabelText('Сообщение оператору')).toBeInTheDocument();
  });
});
