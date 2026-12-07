// Классификация сбоя чата: отмена — нормальное действие пользователя, а не
// ошибка. Возвращает нейтральный текст для отмены и безопасное короткое
// сообщение для реального сбоя (без URL/ключей/тел провайдера).

export type ChatFailure = {
  readonly cancelled: boolean;
  readonly message: string;
};

export const CANCEL_NOTICE = 'Остановлено';

export function isAbortError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error as { name?: unknown }).name === 'AbortError'
  );
}

export function classifyChatFailure(error: unknown): ChatFailure {
  if (isAbortError(error)) return { cancelled: true, message: CANCEL_NOTICE };
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const message = raw.trim().slice(0, 200) || 'Не удалось получить ответ';
  return { cancelled: false, message };
}
