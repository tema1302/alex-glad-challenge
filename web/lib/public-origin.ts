// B27: один источник публичного origin для metadata/robots/sitemap/middleware.
// Не server-only: используется и в middleware-бандле, где server-only пакет
// лишний. Значение не секрет — это публичный адрес сайта.
export const DEFAULT_PUBLIC_ORIGIN = 'http://127.0.0.1:3000';

export function getConfiguredPublicOrigin(): string | null {
  return process.env.WEB_PUBLIC_ORIGIN?.trim() || null;
}

export function getPublicOrigin(): string {
  return getConfiguredPublicOrigin() ?? DEFAULT_PUBLIC_ORIGIN;
}
