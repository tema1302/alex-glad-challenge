// Инвариант SSE + origin-compression (next.config.ts: compress:true): каждый
// route, отдающий text/event-stream, обязан ставить 'no-transform' в
// Cache-Control — только тогда Next пропускает сжатие и не буферизует поток.
// Сканируем исходники app/**/route.ts; пустой результат сканирования — провал
// (защита от «обход сломался и тест позеленел вхолостую»).
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const WEB_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const APP_DIR = join(WEB_ROOT, 'app');
const NO_TRANSFORM = 'no-transform';

/** Все route.ts под app/ — рекурсивно, без симлинков. */
function listRouteFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listRouteFiles(full));
    else if (entry.isFile() && entry.name === 'route.ts') files.push(full);
  }
  return files;
}

const STATIC_SSE_MARKER = 'text/event-stream';
const SHARED_SSE_MARKER = 'createSseStream';
const routeFiles = listRouteFiles(APP_DIR);
const sseRoutes = routeFiles.filter((file) => {
  const src = readFileSync(file, 'utf8');
  return src.includes(SHARED_SSE_MARKER) || src.includes(STATIC_SSE_MARKER);
});
const SHARED_SSE_HELPER = join(WEB_ROOT, 'lib/server/sse.ts');

describe('SSE routes: Cache-Control no-transform', () => {
  it('сканирование находит потоковые route.ts', () => {
    expect(sseRoutes.length).toBeGreaterThan(0);
  });

  it('каждый SSE-route ставит no-transform (иначе Next сожмёт и забуферизует поток)', () => {
    const sharedNoTransform = readFileSync(SHARED_SSE_HELPER, 'utf8').includes(NO_TRANSFORM);
    const offenders = sseRoutes
      .filter((file) => {
        const src = readFileSync(file, 'utf8');
        // B13: route на общем helper'е наследует заголовки из lib/server/sse.ts.
        if (src.includes(SHARED_SSE_MARKER)) return !sharedNoTransform;
        return !src.includes(NO_TRANSFORM);
      })
      .map((file) => relative(WEB_ROOT, file));
    expect(
      offenders,
      `SSE-route без 'no-transform' в Cache-Control: ${offenders.join(', ')}`,
    ).toEqual([]);
  });
});
