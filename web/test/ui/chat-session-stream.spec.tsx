// @vitest-environment jsdom
// S? «SSE-проводка на странице чата»: хук useStreamBuffer покрыт изолированно
// (test/unit/use-stream-buffer.spec.ts), здесь — его проводка в /chat/[sessionId].
// Контракт страницы (app/chat/[sessionId]/page.tsx):
//  - token-дельты копятся в буфере и применяются кадром (rAF), а не на каждый чанк;
//  - done с answer — авторитетный финал: reset() выбрасывает недофлашенный хвост,
//    иначе finally.flush() допишет его поверх ответа (регрессия «hellol»);
//  - abort (кнопка «Отмена») сохраняет уже полученный частичный текст и пишет «Остановлено»;
//  - done без answer — flush() отдаёт накопленное в момент события, не дожидаясь finally.
// rAF в jsdom реальный (~16 мс/кадр) — тест не зависит от времени: кадры кладутся
// в очередь и прогоняются вручную (runFrame), поэтому «успел ли кадр» детерминирован.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

import ChatSessionPage from '../../app/chat/[sessionId]/page';
import { __testReset } from '../../lib/shared/spaHistory';

vi.mock('next/navigation', () => ({
  useParams: () => ({ sessionId: 's1' }),
  usePathname: () => '/chat/s1',
  useRouter: () => ({ back: vi.fn(), push: vi.fn() }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  __testReset();
  sessionStorage.clear();
});

// --- управляемый rAF: очередь кадров, без реального времени ---
let frames = new Map<number, FrameRequestCallback>();
let nextFrameId = 1;

function installRaf(): void {
  frames = new Map();
  nextFrameId = 1;
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback): number => {
    const id = nextFrameId++;
    frames.set(id, cb);
    return id;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number): void => {
    frames.delete(id);
  });
}

/** Прогнать все отложенные кадры (ровно один «тик» батчинга). */
async function runFrame(): Promise<void> {
  const pending = [...frames.values()];
  frames.clear();
  await act(async () => {
    for (const cb of pending) cb(0);
  });
}

function json(data: unknown): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

interface StreamHolder {
  controller?: ReadableStreamDefaultController<Uint8Array>;
}

/** GET сессии / PATCH / POST-SSE; abort сигнала рвёт поток ошибкой AbortError. */
function stubFetch(): StreamHolder {
  const holder: StreamHolder = {};
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === '/api/settings') return json({ modelPref: 'local' });
      if (url === '/api/chat/s1' && method === 'GET') {
        return json({
          session: {
            id: 's1',
            strategy: 'full',
            system: '',
            memoryEnabled: true,
            windowSize: 10,
            messages: [],
            usage: null,
          },
        });
      }
      if (url === '/api/chat/s1' && method === 'PATCH') {
        return json({ session: { strategy: 'full', system: '', memoryEnabled: true, windowSize: 10 } });
      }
      if (url === '/api/chat/s1' && method === 'POST') {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            holder.controller = controller;
            const signal = init?.signal;
            if (!signal) return;
            const onAbort = (): void => {
              try {
                controller.error(new DOMException('The operation was aborted.', 'AbortError'));
              } catch {
                /* поток уже закрыт/эррорнут — abort после финала не ошибка */
              }
            };
            if (signal.aborted) onAbort();
            else signal.addEventListener('abort', onAbort, { once: true });
          },
        });
        return new Response(body, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      return json({});
    }),
  );
  return holder;
}

async function push(holder: StreamHolder, payload: unknown): Promise<void> {
  const controller = holder.controller;
  if (!controller) throw new Error('stream not started');
  await act(async () => {
    controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`));
  });
}

async function closeStream(holder: StreamHolder): Promise<void> {
  await act(async () => {
    try {
      holder.controller?.close();
    } catch {
      /* уже эррорнут (abort) — закрывать нечего */
    }
  });
}

/** Дождаться загрузки сессии (кнопка отправки есть только в основном рендере). */
async function renderLoaded(): Promise<void> {
  render(<ChatSessionPage />);
  await screen.findByRole('button', { name: 'Отправить' });
}

async function sendMessage(holder: StreamHolder, text: string): Promise<void> {
  fireEvent.change(screen.getByPlaceholderText(/Сообщение/), { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: 'Отправить' }));
  await waitFor(() => expect(holder.controller).toBeDefined());
}

describe('ChatSessionPage: SSE-проводка стрима', () => {
  it('token "lo"/"l" → done.answer "hello": в логе ровно hello (reset перед ответом)', async () => {
    installRaf();
    const holder = stubFetch();
    await renderLoaded();
    await sendMessage(holder, 'привет');

    // Первый кадр применяет первую дельту: «lo» реально в баббле.
    await push(holder, { type: 'token', delta: 'lo' });
    await runFrame();
    expect(screen.getByText('lo')).toBeInTheDocument();

    // «l» остаётся в буфере (кадр не прогнан) — это и есть недофлашенный хвост.
    await push(holder, { type: 'token', delta: 'l' });
    await push(holder, {
      type: 'done',
      answer: 'hello',
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
    await closeStream(holder);

    // finally.flush() уже отработал: без reset() хвост «l» дописался бы в «hellol».
    await waitFor(() => expect(screen.getByText('hello')).toBeInTheDocument());
    expect(screen.queryByText('hellol')).toBeNull();
    expect(screen.getAllByText('hello')).toHaveLength(1);
    expect(screen.getByText(/Σ 2/)).toBeInTheDocument();
  });

  it('token "par" → «Отмена»: частичный текст сохранён, статус «Остановлено»', async () => {
    installRaf();
    const holder = stubFetch();
    await renderLoaded();
    await sendMessage(holder, 'привет');

    // Дельта в буфере, кадр не прогнан — текст ещё не в баббле.
    await push(holder, { type: 'token', delta: 'par' });
    expect(screen.queryByText('par')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Отмена' }));

    // abort → catch(AbortError) → flushStream(): буфер отдан, нейтральный статус отмены.
    await waitFor(() => expect(screen.getByText('par')).toBeInTheDocument());
    expect(screen.getByText('Остановлено')).toBeInTheDocument();
    // Стрим заново не открывался и текст не задублирован.
    expect(screen.getAllByText('par')).toHaveLength(1);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Отправить' })).toBeDisabled());
  });

  it('token "hello" → done без answer: текст отдан flush-путём события done', async () => {
    installRaf();
    const holder = stubFetch();
    await renderLoaded();
    await sendMessage(holder, 'привет');

    await push(holder, { type: 'token', delta: 'hello' });
    await push(holder, { type: 'done' }); // авторитетного answer нет

    // Поток ещё открыт (running=true): «hello» может появиться только из flush()
    // обработчика done, а не из finally после закрытия стрима.
    expect(screen.getByRole('button', { name: '…' })).toBeDisabled();
    await waitFor(() => expect(screen.getByText('hello')).toBeInTheDocument());
    expect(screen.getAllByText('hello')).toHaveLength(1);

    await closeStream(holder);
  });
});
