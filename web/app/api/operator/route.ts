// /api/operator — чат-оператор расписания (plan-01 §5, JSON v1, не SSE).
// GET: без sessionId → список o-сессий; с sessionId → messages/state/pending (перепоказ).
// POST: text → tool-loop; confirmToken → confirm-путь; cancel → отмена pending.
// requireApiAuth в ОБОИХ методах (прецедент telegram/publish); /operator и /api/operator
// НЕ в PUBLIC_PATHS — middleware default-deny не меняется. OPERATOR_ENABLED=0 → 503;
// LLM не настроен → 503 (POST). Коды: 400/401/404/409/429(+retryAfter)/502/503.
import 'server-only';
import { NextRequest, NextResponse } from 'next/server';
import { createHash } from 'node:crypto';

import { requireApiAuth, SESSION_COOKIE } from '../../../lib/auth';
import { operatorRequestSchema } from '../../../lib/shared/operator';
import { getKeysStatus, isOperatorEnabled } from '../../../lib/server/env';
import { jsonError, jsonOk } from '../../../lib/server/http';
import { safeMessage } from '../../../lib/server/safe-message';
import {
  OperatorError,
  handleOperatorGet,
  handleOperatorPost,
  operatorRateLimit,
} from '../../../lib/server/operator-service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const SESSION_ID_RE = /^o-[0-9a-f-]{36}$/;

function operatorError(e: unknown): Response {
  if (e instanceof OperatorError) return jsonError(safeMessage(e.message), e.status);
  return jsonError(safeMessage(e instanceof Error ? e.message : 'operator request failed'), 502);
}

export async function GET(req: NextRequest): Promise<Response> {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  if (!isOperatorEnabled()) return jsonError('Оператор выключен (OPERATOR_ENABLED=0)', 503);

  const sessionId = req.nextUrl.searchParams.get('sessionId') ?? undefined;
  if (sessionId !== undefined && !SESSION_ID_RE.test(sessionId)) {
    return jsonError('Сессия не найдена', 404);
  }
  try {
    const data = await handleOperatorGet(sessionId);
    return jsonOk({ ...data });
  } catch (e) {
    return operatorError(e);
  }
}

export async function POST(req: NextRequest): Promise<Response> {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  if (!isOperatorEnabled()) return jsonError('Оператор выключен (OPERATOR_ENABLED=0)', 503);
  const keys = getKeysStatus();
  if (!keys.cloud.configured && !keys.local.configured) {
    return jsonError('LLM не настроен', 503);
  }

  // Rate-limit (§5.7): ключ — sha256(cookie ?? authorization), сырое значение не хранится.
  const rateKey = createHash('sha256')
    .update(req.cookies.get(SESSION_COOKIE)?.value ?? req.headers.get('authorization') ?? '')
    .digest('hex')
    .slice(0, 16);
  const rl = operatorRateLimit(rateKey);
  if (!rl.ok) {
    return NextResponse.json(
      {
        error: `Слишком много запросов. Подождите ${rl.retryAfterSec ?? '?'} с`,
        ...(rl.retryAfterSec !== undefined ? { retryAfter: rl.retryAfterSec } : {}),
      },
      { status: 429, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const parsed = operatorRequestSchema.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) {
    return jsonError(parsed.error.issues[0]?.message ?? 'invalid request', 400);
  }
  try {
    const result = await handleOperatorPost(parsed.data);
    return jsonOk({ ...result });
  } catch (e) {
    return operatorError(e);
  }
}
