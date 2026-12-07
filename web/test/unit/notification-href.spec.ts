// Unit: safeNotificationHref — только внутренний путь или http(s).
import { describe, expect, it } from 'vitest';
import { safeNotificationHref } from '../../lib/shared/notification-href';

describe('safeNotificationHref', () => {
  it('пропускает внутренние пути', () => {
    expect(safeNotificationHref('/telegram/history')).toBe('/telegram/history');
    expect(safeNotificationHref('  /blog  ')).toBe('/blog');
  });

  it('пропускает http(s) и не пускает прочие схемы', () => {
    expect(safeNotificationHref('https://example.com/x')).toBe('https://example.com/x');
    expect(safeNotificationHref('javascript:alert(1)')).toBeNull();
    expect(safeNotificationHref('data:text/html,x')).toBeNull();
    expect(safeNotificationHref('//evil.example')).toBeNull();
  });

  it('пустое значение — null', () => {
    expect(safeNotificationHref(null)).toBeNull();
    expect(safeNotificationHref('   ')).toBeNull();
  });
});
