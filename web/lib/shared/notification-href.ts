// Безопасный href уведомления — общий для колокольчика и страницы /notifications.
// Внешний контент (webhook/LLM) может положить в href `javascript:` — рендерим
// ссылкой только внутренний путь или http(s), остальное отдаём как текст.
export function safeNotificationHref(href: string | null | undefined): string | null {
  const value = href?.trim();
  if (!value) return null;
  // Внутренний путь: один ведущий слэш; `//host` — протокол-относительный URL,
  // `/\host` браузер нормализует в `//host` — не пускаем.
  if (value.startsWith('/') && !value.startsWith('//') && !value.includes('\\')) return value;
  if (/^https?:\/\//i.test(value)) return value;
  return null;
}
