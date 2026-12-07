// B13: общий SSE-стрим с guard «закрыт» и cancel().
// ReadableStream после отмены клиентом бросает на enqueue; «сырые» route'ы ловили
// это в catch и снова писали в закрытый стрим (unhandled rejection). Здесь send
// после close/cancel — no-op, а cancel() освобождает генератор через onCancel.
import 'server-only';

export const SSE_HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
  // Анти-буферизация для nginx/reverse-proxy: SSE должен flush'ить по чанку.
  'X-Accel-Buffering': 'no',
} as const;

export interface SseStreamOptions {
  /** req.signal: при дисконнекте клиента закрываем стрим и зовём onCancel. */
  readonly signal?: AbortSignal;
  /** Освободить внешний генератор/LLM-запрос. */
  readonly onCancel?: () => void;
}

export function createSseStream<T>(
  handler: (send: (ev: T) => void) => Promise<void>,
  opts: SseStreamOptions = {},
): Response {
  const encoder = new TextEncoder();
  let closed = false;
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
  let onAbort: (() => void) | null = null;

  const close = (): void => {
    if (closed) return;
    closed = true;
    if (onAbort && opts.signal) opts.signal.removeEventListener('abort', onAbort);
    try {
      controllerRef?.close();
    } catch {
      // Стрим уже закрыт/отменён — повторный close не ошибка.
    }
  };

  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      controllerRef = controller;
      const send = (ev: T): void => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(ev)}\n\n`));
        } catch {
          // Клиент отменил чтение между проверкой и enqueue.
          closed = true;
        }
      };
      try {
        await handler(send);
      } finally {
        close();
      }
    },
    cancel() {
      if (closed) return;
      closed = true;
      opts.onCancel?.();
    },
  });

  let onAbortLocal: (() => void) | null = null;
  if (opts.signal) {
    if (opts.signal.aborted) {
      closed = true;
      opts.onCancel?.();
    } else {
      onAbortLocal = () => {
        if (closed) return;
        closed = true;
        opts.onCancel?.();
        try {
          controllerRef?.close();
        } catch {
          // уже закрыт
        }
      };
      onAbort = onAbortLocal;
      opts.signal.addEventListener('abort', onAbortLocal, { once: true });
    }
  }

  return new Response(body, { headers: SSE_HEADERS });
}
