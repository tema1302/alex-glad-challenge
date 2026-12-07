// Unit: человеческое форматирование даты/времени (B25).
import { describe, expect, it } from 'vitest';

import { formatDate, formatDateTime } from '../../lib/shared/format';

describe('format', () => {
  it('форматирует ISO и SQLite datetime без сырых строк', () => {
    expect(formatDate('2026-12-06T10:30:00.000Z')).toMatch(/06\.12\.2026/);
    expect(formatDateTime('2026-12-06 10:30:00')).toMatch(/06\.12\.2026/);
  });

  it('null/пусто → прочерк, невалидное значение не теряется', () => {
    expect(formatDate(null)).toBe('—');
    expect(formatDateTime('')).toBe('—');
    expect(formatDate('не дата')).toBe('не дата');
  });
});
