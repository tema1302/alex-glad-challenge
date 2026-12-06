// Unit: общий in-memory rate-limit входа (lib/server/loginRateLimit.ts).
// Fixed-window: порог, истечение окна, новое окно после истечения, reset().
// Время — fake timers; состояние сбрасывается между тестами.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  GLOBAL_RATE_LIMIT,
  RATE_LIMIT,
  RATE_WINDOW_MS,
  isRateLimited,
  registerFailure,
  reset,
} from '../../lib/server/loginRateLimit';

beforeEach(() => {
  reset();
  vi.useRealTimers();
});

afterEach(() => {
  vi.useRealTimers();
  reset();
});

describe('loginRateLimit', () => {
  it('порог наступает после RATE_LIMIT неудач и держится до конца окна', () => {
    vi.useFakeTimers();
    const t0 = new Date('2026-10-25T00:00:00Z').getTime();
    vi.setSystemTime(t0);

    for (let i = 0; i < RATE_LIMIT - 1; i += 1) {
      registerFailure();
      expect(isRateLimited()).toBe(false);
    }
    registerFailure();
    expect(isRateLimited()).toBe(true);

    vi.setSystemTime(t0 + RATE_WINDOW_MS - 1);
    expect(isRateLimited()).toBe(true);

    vi.setSystemTime(t0 + RATE_WINDOW_MS + 1);
    expect(isRateLimited()).toBe(false);
  });

  it('reset() снимает блокировку', () => {
    for (let i = 0; i < RATE_LIMIT; i += 1) registerFailure();
    expect(isRateLimited()).toBe(true);
    reset();
    expect(isRateLimited()).toBe(false);
  });

  it('после истечения окна неудача открывает новое окно', () => {
    vi.useFakeTimers();
    const t0 = new Date('2026-10-25T00:00:00Z').getTime();
    vi.setSystemTime(t0);
    for (let i = 0; i < RATE_LIMIT; i += 1) registerFailure();
    expect(isRateLimited()).toBe(true);

    vi.setSystemTime(t0 + RATE_WINDOW_MS + 1);
    registerFailure();
    expect(isRateLimited()).toBe(false);

    for (let i = 1; i < RATE_LIMIT; i += 1) registerFailure();
    expect(isRateLimited()).toBe(true);
  });

  it('перебор с одного IP не блокирует другой IP (B11)', () => {
    for (let i = 0; i < RATE_LIMIT; i += 1) registerFailure('1.1.1.1');
    expect(isRateLimited('1.1.1.1')).toBe(true);
    expect(isRateLimited('2.2.2.2')).toBe(false);
  });

  it('глобальный предохранитель срабатывает только на высоком пороге', () => {
    // Много разных IP, каждый ниже своего лимита.
    for (let i = 0; i < GLOBAL_RATE_LIMIT; i += 1) {
      registerFailure(`10.0.0.${i % 200}:${i}`);
    }
    expect(isRateLimited('3.3.3.3')).toBe(true);
  });

  it('успех сбрасывает только окно своего IP', () => {
    for (let i = 0; i < RATE_LIMIT; i += 1) registerFailure('1.1.1.1');
    for (let i = 0; i < RATE_LIMIT; i += 1) registerFailure('2.2.2.2');
    reset('1.1.1.1');
    expect(isRateLimited('1.1.1.1')).toBe(false);
    expect(isRateLimited('2.2.2.2')).toBe(true);
  });
});
