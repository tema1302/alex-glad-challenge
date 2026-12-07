// scripts/send-apk-telegram.mts — доставка собранного APK в Telegram.
//
// Правило проекта (AGENTS.md §14): пуш в `main` завершается отправкой свежего
// debug-APK в чат «ЧЕЛСИ черновик». Скрипт — только доставка готового файла:
// сборка отдельным шагом, ошибки доставки не смешиваются с ошибками сборки.
//
// Секреты (STRICT): TG_BOT_TOKEN / TG_APK_CHAT_ID (fallback TG_CHAT_ID) читаются
// только из окружения или gitignored `.env` через core/env; в код, логи и
// коммиты не попадают.
//
// Использование:
//   pnpm apk:send                     — отправить текущий APK
//   pnpm apk:send -- --force          — отправить, даже если SHA уже доставлен
//   pnpm apk:send -- --check          — проверить бота и чат, ничего не отправляя
//   pnpm apk:send -- --apk <path> --caption "<текст>"
//
// Коды выхода: 0 — отправлено/пропущен дубль; 1 — нет APK или креденшалов;
// 2 — Telegram отклонил отправку / сеть.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { openAsBlob, createReadStream, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { getTgApkDeliveryConfig, loadEnvUpward } from '../challenge/src/core/env.js';
import { netFetch } from '../challenge/src/core/net.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(repoRoot);
loadEnvUpward();

const args = process.argv.slice(2);
const argValue = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const hasFlag = (name: string): boolean => args.includes(name);

const apkPath = path.resolve(
  argValue('--apk') ?? 'android/app/build/outputs/apk/debug/app-debug.apk',
);
const checkOnly = hasFlag('--check');
const force = hasFlag('--force');

/** Токен не должен утечь в лог даже из текста сетевой ошибки. */
function sanitize(message: string): string {
  return message.replace(/bot\d+:[A-Za-z0-9_-]+/g, 'bot<скрыт>');
}

function fail(code: number, message: string): never {
  console.error(sanitize(message));
  process.exit(code);
}

const cfg = getTgApkDeliveryConfig();
if (!cfg) {
  fail(1, 'Нет TG_BOT_TOKEN / TG_APK_CHAT_ID (или TG_CHAT_ID): заполните .env или окружение');
}

async function api<T>(method: string, payload: Record<string, unknown>): Promise<T> {
  const res = await netFetch(`https://api.telegram.org/bot${cfg.botToken}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    timeoutMs: 30_000,
    label: 'Telegram Bot API',
  });
  const data = (await res.json().catch(() => null)) as
    | { ok?: boolean; description?: string; result?: T }
    | null;
  if (!res.ok || !data?.ok) {
    fail(2, `Telegram ${method}: ${data?.description ?? `HTTP ${res.status}`}`);
  }
  return data.result as T;
}

if (checkOnly) {
  const me = await api<{ id: number; username?: string; first_name?: string }>('getMe', {});
  const chat = await api<{ id: number; type: string; title?: string; username?: string }>(
    'getChat',
    { chat_id: cfg.chatId },
  );
  console.log(
    `bot: @${me.username ?? me.first_name ?? me.id}; ` +
      `chat: ${chat.type} ${chat.title ?? chat.username ?? chat.id}`,
  );
  process.exit(0);
}

if (process.env.TG_DELIVER_SKIP === '1') {
  console.log('APK delivery skipped: TG_DELIVER_SKIP=1 (явная команда владельца)');
  process.exit(0);
}

const stat = statSync(apkPath, { throwIfNoEntry: false });
if (!stat) fail(1, `APK не найден: ${apkPath}\nСначала соберите: android\\gradlew.bat :app:assembleDebug`);

// B38: не держим APK в памяти дважды — hash читаем потоком, тело отдаём openAsBlob.
async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

const sha = await sha256File(apkPath);
const sizeMb = (stat.size / (1024 * 1024)).toFixed(1);

/** Каталог git (в worktree `.git` — файл, поэтому спрашиваем git). */
function gitDir(): string {
  try {
    const out = execFileSync('git', ['rev-parse', '--git-dir'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return path.resolve(repoRoot, out);
  } catch {
    return path.join(repoRoot, '.git');
  }
}

const deliveredMarker = path.join(gitDir(), 'tg-delivered-sha');
const deliveryClaim = `${deliveredMarker}.claim`;
const CLAIM_TTL_MS = 10 * 60 * 1000;

function readTrimmed(file: string): string {
  try {
    return readFileSync(file, 'utf8').trim();
  } catch {
    return '';
  }
}

/**
 * Атомарный захват доставки: claim-файл одновременно и лок, и write-ahead-маркер.
 * Пока claim жив, второй процесс не отправит тот же APK, даже если ответ Telegram
 * первого процесса потерян и обычный маркер ещё не записан.
 */
function claimDelivery(): boolean {
  try {
    if (Date.now() - statSync(deliveryClaim).mtimeMs > CLAIM_TTL_MS) unlinkSync(deliveryClaim);
  } catch {
    // claim ещё нет — это нормально
  }
  try {
    const owner = readTrimmed(deliveryClaim);
    // B38: claim от другого APK (новый коммит) не должен блокировать доставку;
    // --force переотправляет и тот же sha.
    if (owner && owner !== sha) unlinkSync(deliveryClaim);
    else if (owner === sha && force) unlinkSync(deliveryClaim);
  } catch {
    // claim исчез между stat/read — ниже попробуем захватить заново
  }
  try {
    writeFileSync(deliveryClaim, sha, { flag: 'wx' });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  }
}

function releaseClaim(): void {
  try {
    unlinkSync(deliveryClaim);
  } catch {
    // уже освобождён
  }
}

if (!force && readTrimmed(deliveredMarker) === sha) {
  console.log(`APK уже доставлен: sha256=${sha.slice(0, 12)}… (--force — отправить заново)`);
  process.exit(0);
}

if (!claimDelivery()) {
  console.log(`APK уже доставляется другим процессом: sha256=${sha.slice(0, 12)}… — пропуск`);
  process.exit(0);
}

// Маркер мог появиться между чтением и захватом claim — перепроверяем.
if (!force && readTrimmed(deliveredMarker) === sha) {
  releaseClaim();
  console.log(`APK уже доставлен: sha256=${sha.slice(0, 12)}… — пропуск`);
  process.exit(0);
}

function gitSummary(): string {
  try {
    const shaShort = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const subject = execFileSync('git', ['log', '-1', '--pretty=%s'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return `${shaShort} · ${subject}`;
  } catch {
    return 'without-git';
  }
}

function apkVersion(file: string): string {
  try {
    // AGP кладёт фактические versionCode/versionName рядом с APK; при --apk
    // читаем metadata из каталога этого APK, а не всегда debug.
    const meta = JSON.parse(
      readFileSync(path.join(path.dirname(file), 'output-metadata.json'), 'utf8'),
    ) as { elements?: Array<{ versionCode?: number; versionName?: string }> };
    const element = meta.elements?.[0];
    return (
      [element?.versionName, element?.versionCode ? `(${element.versionCode})` : undefined]
        .filter(Boolean)
        .join(' ') || 'unknown'
    );
  } catch {
    return 'unknown';
  }
}

const caption =
  argValue('--caption') ??
  [
    `«Артель» ${apkVersion(apkPath)} · debug APK`,
    `alex-glad-challenge · ${gitSummary()}`,
    `${sizeMb} МБ · sha256 ${sha.slice(0, 12)}…`,
    `Собрано ${new Date().toISOString().slice(0, 10)}`,
  ].join('\n');

const form = new FormData();
form.append('chat_id', cfg.chatId);
form.append('caption', caption);
form.append(
  'document',
  await openAsBlob(apkPath, { type: 'application/vnd.android.package-archive' }),
  path.basename(apkPath),
);

let res: Response;
try {
  res = await netFetch(`https://api.telegram.org/bot${cfg.botToken}/sendDocument`, {
    method: 'POST',
    body: form,
    timeoutMs: 120_000,
    label: 'Telegram Bot API',
    // sendDocument неидемпотентен: повтор через второй канал создаст второе сообщение.
    retryOnNetworkError: false,
  });
} catch (err) {
  // B38: таймаут/обрыв не доказывает, что Telegram не принял файл. claim НЕ
  // освобождаем: повтор в пределах TTL пропустится, владелец решит по --force.
  fail(
    2,
    `Telegram sendDocument: результат неизвестен (${err instanceof Error ? err.message : String(err)}); ` +
      'claim оставлен, повтор в течение 10 минут будет пропущен',
  );
}
const data = (await res.json().catch(() => null)) as
  | { ok?: boolean; description?: string; result?: { message_id?: number } }
  | null;
if (!res.ok || !data?.ok) {
  releaseClaim();
  fail(2, `Telegram sendDocument: ${data?.description ?? `HTTP ${res.status}`}`);
}

// Атомарный переход claim → delivered: после этого повторный запуск всегда пропустит.
renameSync(deliveryClaim, deliveredMarker);
console.log(
  `APK отправлен: message_id=${data.result?.message_id ?? '?'}, ` +
    `${sizeMb} МБ, ${path.basename(apkPath)}, sha256=${sha}`,
);
