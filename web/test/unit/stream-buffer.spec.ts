// createStreamBuffer: дельты копятся, append вызывается максимум раз за кадр;
// flush отдаёт остаток синхронно, reset/dispose отменяют отложенный кадр.
// Планировщик кадров — управляемый fake (Map id→cb): реальных таймеров нет.
// Окружение — node по умолчанию (vitest.config.ts), React/DOM не нужны.
import { describe, expect, it } from 'vitest';

import { createStreamBuffer, type StreamScheduler } from '../../lib/shared/use-stream-buffer';

interface FakeFrames {
  readonly scheduler: StreamScheduler;
  readonly frames: Map<number, FrameRequestCallback>;
  readonly cancelled: number[];
  /** Выполнить все запланированные кадры, как это сделал бы браузер. */
  runFrames: () => void;
}

function makeScheduler(): FakeFrames {
  const frames = new Map<number, FrameRequestCallback>();
  const cancelled: number[] = [];
  let nextId = 1;
  return {
    frames,
    cancelled,
    scheduler: {
      raf(cb: FrameRequestCallback): number {
        const id = nextId++;
        frames.set(id, cb);
        return id;
      },
      cancel(id: number): void {
        cancelled.push(id);
        frames.delete(id);
      },
    },
    runFrames(): void {
      const pending = [...frames.values()];
      frames.clear();
      for (const cb of pending) cb(0);
    },
  };
}

/** Собирает append-вызовы в массив, чтобы проверять конкатенацию и число вызовов. */
function makeAppend(): { chunks: string[]; append: (chunk: string) => void } {
  const chunks: string[] = [];
  return { chunks, append: (chunk: string): void => { chunks.push(chunk); } };
}

describe('createStreamBuffer', () => {
  it('три push в одном кадре → один append с конкатенацией', () => {
    const fake = makeScheduler();
    const { chunks, append } = makeAppend();
    const buffer = createStreamBuffer(append, fake.scheduler);

    buffer.push('a');
    buffer.push('b');
    buffer.push('c');

    expect(chunks).toEqual([]);
    expect(fake.frames.size).toBe(1);

    fake.runFrames();

    expect(chunks).toEqual(['abc']);
    expect(fake.frames.size).toBe(0);
  });

  it('flush до кадра отдаёт накопленное сразу, кадр не дублирует', () => {
    const fake = makeScheduler();
    const { chunks, append } = makeAppend();
    const buffer = createStreamBuffer(append, fake.scheduler);

    buffer.push('ab');
    buffer.flush();

    expect(chunks).toEqual(['ab']);
    expect(fake.frames.size).toBe(0);
    expect(fake.cancelled).toHaveLength(1);

    fake.runFrames();

    expect(chunks).toEqual(['ab']);
  });

  it('reset отменяет кадр и очищает буфер', () => {
    const fake = makeScheduler();
    const { chunks, append } = makeAppend();
    const buffer = createStreamBuffer(append, fake.scheduler);

    buffer.push('lost');
    buffer.reset();

    expect(fake.frames.size).toBe(0);
    fake.runFrames();
    expect(chunks).toEqual([]);

    // после reset буфер работает как обычно
    buffer.push('next');
    fake.runFrames();
    expect(chunks).toEqual(['next']);
  });

  it('dispose → push не планирует кадр и не вызывает append', () => {
    const fake = makeScheduler();
    const { chunks, append } = makeAppend();
    const buffer = createStreamBuffer(append, fake.scheduler);

    buffer.push('tail');
    expect(fake.frames.size).toBe(1);

    buffer.dispose();

    expect(fake.frames.size).toBe(0);
    expect(fake.cancelled).toHaveLength(1);

    buffer.push('after');
    expect(fake.frames.size).toBe(0);

    fake.runFrames();

    expect(chunks).toEqual([]);
    expect(fake.frames.size).toBe(0);
  });

  it('пустая дельта не планирует кадр', () => {
    const fake = makeScheduler();
    const { chunks, append } = makeAppend();
    const buffer = createStreamBuffer(append, fake.scheduler);

    buffer.push('');

    expect(fake.frames.size).toBe(0);
    fake.runFrames();
    expect(chunks).toEqual([]);
  });

  it('flush без накопленного ничего не вызывает', () => {
    const fake = makeScheduler();
    const { chunks, append } = makeAppend();
    const buffer = createStreamBuffer(append, fake.scheduler);

    buffer.flush();

    expect(chunks).toEqual([]);
    expect(fake.frames.size).toBe(0);
    expect(fake.cancelled).toEqual([]);
  });
});
