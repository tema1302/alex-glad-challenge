// B25: единое человеческое форматирование дат/времени для UI.
// ISO из БД (UTC, `YYYY-MM-DD HH:MM:SS` или `...T...Z`) → локальная дата/время.
// Невалидное значение возвращаем как есть, чтобы не терять данные.

function toDate(value: string): Date | null {
  if (!value) return null;
  // SQLite datetime(): 'YYYY-MM-DD HH:MM:SS' — трактуем как UTC.
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(value)
    ? `${value.replace(' ', 'T')}Z`
    : value;
  const date = new Date(normalized);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function formatDate(value: string | null | undefined): string {
  if (!value) return '—';
  const date = toDate(value);
  if (!date) return value;
  return new Intl.DateTimeFormat('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).format(date);
}

export function formatDateTime(value: string | null | undefined): string {
  if (!value) return '—';
  const date = toDate(value);
  if (!date) return value;
  return new Intl.DateTimeFormat('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}
