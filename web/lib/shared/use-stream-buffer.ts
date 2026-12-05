// useStreamBuffer — батчинг SSE-дельт до одного state-апдейта на кадр.
// 'use client': хук для client-страниц стрима (/chat, /joker, /rag/chat, /evolute).
//
// Зачем: каждый token-эвент раньше делал setMessages → ре-рендер всего списка
// бабблов + автоскролл (forced layout). Здесь дельты копятся в буфере, а append
// страницы вызывается не чаще одного раза за animation frame. flush() синхронно
// отдаёт остаток (done/error/abort/finally), reset() выбрасывает буфер и
// отменяет отложенный кадр. dispose() помечает буфер мёртвым: после него push
// не планирует кадр и не вызывает append (unmount посреди стрима).
//
// Ядро (createStreamBuffer) не зависит от React и тестируется в node-окружении:
// планировщик кадров инжектится, дефолтный обращается к requestAnimationFrame
// только в момент вызова, не на import-time.
'use client';

import { useCallback, useEffect, useMemo, useRef } from 'react';

/** Планировщик кадров: браузерный rAF или управляемый fake в тестах. */
export interface StreamScheduler {
  raf(cb: FrameRequestCallback): number;
  cancel(id: number): void;
}

/** Публичный API хука: то, что нужно странице стрима. */
export interface StreamBufferHandle {
  /** Добавить дельту в буфер; append вызывается один раз на кадр. */
  push: (delta: string) => void;
  /** Синхронно отдать накопленное; отложенный кадр отменяется. */
  flush: () => void;
  /** Выбросить накопленное и отменить отложенный кадр. */
  reset: () => void;
}

/** Буфер без React: то же поведение, что у хука, плюс явный dispose. */
export interface StreamBuffer extends StreamBufferHandle {
  /** Пометить буфер мёртвым: отменить кадр, выбросить накопленное. */
  dispose: () => void;
}

function defaultScheduler(): StreamScheduler {
  return {
    raf: (cb) => requestAnimationFrame(cb),
    cancel: (id) => cancelAnimationFrame(id),
  };
}

/**
 * Чистая фабрика батчера дельт (без React, без I/O).
 * @param append получатель пачки дельт (страница → setMessages).
 * @param scheduler инжектируемый планировщик кадров; по умолчанию rAF браузера.
 */
export function createStreamBuffer(
  append: (chunk: string) => void,
  scheduler?: StreamScheduler,
): StreamBuffer {
  const sched = scheduler ?? defaultScheduler();
  let buf = '';
  let frame: number | null = null;
  let disposed = false;

  const cancelFrame = (): void => {
    if (frame !== null) {
      sched.cancel(frame);
      frame = null;
    }
  };

  const deliver = (): void => {
    const chunk = buf;
    buf = '';
    if (chunk) append(chunk);
  };

  const flush = (): void => {
    if (disposed) return;
    cancelFrame();
    deliver();
  };

  const push = (delta: string): void => {
    if (disposed || !delta) return;
    buf += delta;
    if (frame !== null) return;
    frame = sched.raf(() => {
      frame = null;
      if (!disposed) deliver();
    });
  };

  const reset = (): void => {
    cancelFrame();
    buf = '';
  };

  const dispose = (): void => {
    disposed = true;
    cancelFrame();
    buf = '';
  };

  return { push, flush, reset, dispose };
}

/**
 * @param append колбэк страницы: получить пачку дельт.
 *   Хук держит последнюю версию через ref и не перезапускает кадр при её смене.
 */
export function useStreamBuffer(append: (chunk: string) => void): StreamBufferHandle {
  const appendRef = useRef(append);
  const bufRef = useRef<StreamBuffer | null>(null);

  useEffect(() => {
    appendRef.current = append;
  }, [append]);

  // Буфер живёт в эффекте: на unmount он dispose'ится и обнуляется, поэтому
  // push после ухода со страницы — no-op (а не новый кадр). На StrictMode
  // remount эффект создаёт свежий буфер.
  useEffect(() => {
    const buffer = createStreamBuffer((chunk) => appendRef.current(chunk));
    bufRef.current = buffer;
    return () => {
      buffer.dispose();
      if (bufRef.current === buffer) bufRef.current = null;
    };
  }, []);

  const push = useCallback((delta: string): void => { bufRef.current?.push(delta); }, []);
  const flush = useCallback((): void => { bufRef.current?.flush(); }, []);
  const reset = useCallback((): void => { bufRef.current?.reset(); }, []);

  return useMemo(() => ({ push, flush, reset }), [push, flush, reset]);
}
