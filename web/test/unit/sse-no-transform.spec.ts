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
const SSE_MARKER = 'text/event-stream';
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

const routeFiles = listRouteFiles(APP_DIR);
const sseRoutes = routeFiles.filter((file) =>
  readFileSync(file, 'utf8').includes(SSE_MARKER),
);

describe('SSE routes: Cache-Control no-transform', () => {
  it('сканирование находит потоковые route.ts', () => {
    expect(sseRoutes.length).toBeGreaterThan(0);
  });

  it('каждый SSE-route ставит no-transform (иначе Next сожмёт и забуферизует поток)', () => {
    const offenders = sseRoutes
      .filter((file) => !readFileSync(file, 'utf8').includes(NO_TRANSFORM))
      .map((file) => relative(WEB_ROOT, file));
    expect(
      offenders,
      `SSE-route без 'no-transform' в Cache-Control: ${offenders.join(', ')}`,
    ).toEqual([]);
  });
});
