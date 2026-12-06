// Unit: createSseStream (B13) — отмена reader'а не даёт unhandled rejection,
// поздний send после cancel — no-op, onCancel вызывается один раз.
import { describe, expect, it, vi } from 'vitest';

import { createSseStream } from '../../lib/server/sse';

async function readAll(res: Response): Promise<string> {
  return await res.text();
}

describe('createSseStream (B13)', () => {
  it('отправляет события и закрывает стрим', async () => {
    const res = createSseStream<{ type: string; value: number }>(async (send) => {
      send({ type: 'token', value: 1 });
      send({ type: 'done', value: 2 });
    });
    const text = await readAll(res);
    expect(text).toContain('"type":"token"');
    expect(text).toContain('"type":"done"');
  });

  it('cancel reader → поздний send не бросает и не пишет', async () => {
    let sendLate: ((ev: { type: string }) => void) | null = null;
    let resolveHandler: (() => void) | null = null;
    const waitHandler = new Promise<void>((resolve) => {
      resolveHandler = resolve;
    });
    const onCancel = vi.fn();

    const res = createSseStream<{ type: string }>(
      async (send) => {
        sendLate = send;
        send({ type: 'token' });
        await waitHandler;
        // После cancel() клиентом это должно быть no-op, а не throw.
        send({ type: 'done' });
      },
      { onCancel },
    );

    const reader = res.body!.getReader();
    await reader.read();
    await reader.cancel();
    expect(onCancel).toHaveBeenCalledTimes(1);
    resolveHandler!();
    await Promise.resolve();
    expect(() => sendLate!({ type: 'done' })).not.toThrow();
  });

  it('abort signal закрывает стрим и зовёт onCancel', async () => {
    const ac = new AbortController();
    const onCancel = vi.fn();
    let release: (() => void) | null = null;
    const res = createSseStream<{ type: string }>(
      async (send) => {
        send({ type: 'token' });
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      },
      { signal: ac.signal, onCancel },
    );

    const reader = res.body!.getReader();
    await reader.read();
    ac.abort();
    expect(onCancel).toHaveBeenCalledTimes(1);
    release!();
    // После abort стрим закрыт: следующее чтение — done, а не вечное ожидание.
    await expect(reader.read()).resolves.toEqual({ done: true, value: undefined });
  });
});
