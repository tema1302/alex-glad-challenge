import { describe, expect, it } from 'vitest';
import { JOKER_FALLBACK } from '../../lib/server/joke-guard';
import { hasJokerMarker } from '../../lib/shared/joker-marker';

describe('joke-guard fallback', () => {
  it('не выдаёт себя за фильм: нет 🎬, года и валидного маркера', () => {
    expect(JOKER_FALLBACK).not.toContain('🎬');
    expect(JOKER_FALLBACK).not.toMatch(/\(\d{4}\)/);
    expect(hasJokerMarker(JOKER_FALLBACK)).toBe(false);
  });
});
