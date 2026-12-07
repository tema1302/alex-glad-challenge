import { describe, expect, it } from 'vitest';

import { CANCEL_NOTICE, classifyChatFailure, isAbortError } from '../../lib/shared/chat-feedback';

describe('chat-feedback', () => {
  it('отмена — нейтральное «Остановлено», не ошибка', () => {
    const abort = new DOMException('aborted', 'AbortError');
    expect(isAbortError(abort)).toBe(true);
    expect(classifyChatFailure(abort)).toEqual({ cancelled: true, message: CANCEL_NOTICE });
  });

  it('реальный сбой остаётся ошибкой и обрезается до 200 символов', () => {
    const long = new Error('x'.repeat(500));
    const res = classifyChatFailure(long);
    expect(res.cancelled).toBe(false);
    expect(res.message).toHaveLength(200);
  });

  it('пустая ошибка даёт человеческий текст по умолчанию', () => {
    expect(classifyChatFailure(null)).toEqual({
      cancelled: false,
      message: 'Не удалось получить ответ',
    });
  });

  it('строка-ошибка сохраняется как сообщение', () => {
    expect(classifyChatFailure('HTTP 500').message).toBe('HTTP 500');
  });
});
