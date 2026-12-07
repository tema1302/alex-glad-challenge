// Rate-limit входа (админ /api/auth/login + мобильный /api/mobile/login).
// B11: per-IP окно 10 неудач / 15 мин + глобальный предохранитель 60 / 15 мин.
// Глобальный lockout на 10 попытках давал DoS владельцу: внешний бот закрывал вход
// со всех адресов. Теперь перебор с одного IP блокирует только его; глобальный
// порог высокий и нужен лишь как страховка от распределённого перебора.
// XFF подделываем за прокси — per-IP остаётся best-effort, глобальный — последний рубеж.
import 'server-only';

export const RATE_LIMIT = 10; // неудач с одного IP до блокировки
export const GLOBAL_RATE_LIMIT = 60; // суммарных неудач до глобального предохранителя
export const RATE_WINDOW_MS = 15 * 60 * 1000; // окно 15 минут
export const RETRY_AFTER_S = RATE_WINDOW_MS / 1000; // Retry-After у 429

interface Window {
  count: number;
  resetAt: number;
}

// Модульное состояние (globalThis — переживает HMR dev-сервера).
const g = globalThis as unknown as {
  __loginFails?: { global: Window; ips: Map<string, Window> };
};
const state = (g.__loginFails ??= {
  global: { count: 0, resetAt: 0 },
  ips: new Map<string, Window>(),
});

const UNKNOWN_IP = 'unknown';
const MAX_TRACKED_IPS = 10_000;

function rollWindow(w: Window, now: number): void {
  if (now >= w.resetAt) {
    w.count = 0;
    w.resetAt = now + RATE_WINDOW_MS;
  }
}

function ipWindow(ip: string, now: number): Window {
  let w = state.ips.get(ip);
  if (!w) {
    w = { count: 0, resetAt: now + RATE_WINDOW_MS };
    state.ips.set(ip, w);
    // Не даём карте расти без предела при распределённом переборе.
    if (state.ips.size > MAX_TRACKED_IPS) {
      for (const [key, value] of state.ips) {
        if (now >= value.resetAt) state.ips.delete(key);
      }
    }
  }
  rollWindow(w, now);
  return w;
}

export function isRateLimited(ip: string = UNKNOWN_IP): boolean {
  const now = Date.now();
  // B11: per-IP проверяем независимо от окна глобального счётчика.
  const w = state.ips.get(ip);
  if (w !== undefined && w.count >= RATE_LIMIT && now < w.resetAt) return true;
  return now < state.global.resetAt && state.global.count >= GLOBAL_RATE_LIMIT;
}

export function registerFailure(ip: string = UNKNOWN_IP): void {
  const now = Date.now();
  rollWindow(state.global, now);
  state.global.count += 1;
  ipWindow(ip, now).count += 1;
}

/** Успешный вход: сбрасываем окно IP; без аргумента — всё (тесты/рестарт логики). */
export function reset(ip?: string): void {
  if (ip === undefined) {
    state.global.count = 0;
    state.global.resetAt = 0;
    state.ips.clear();
    return;
  }
  state.ips.delete(ip);
}
