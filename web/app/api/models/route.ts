// GET /api/models — allowlist моделей для задач расписания + метка активной
// модели («По умолчанию (<label>)» в select). Наружу только имена (cloud:<id>/
// local:<id>) и defaultLabel — никогда значения ключей. requireApiAuth;
// не в PUBLIC_PATHS (middleware default-deny).
import 'server-only';
import { NextRequest } from 'next/server';

import { requireApiAuth } from '../../../lib/auth';
import { getDefaultModelLabel, getModelAllowlist } from '../../../lib/server/env';
import { jsonOk } from '../../../lib/server/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest): Promise<Response> {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  return jsonOk({ models: getModelAllowlist(), defaultLabel: getDefaultModelLabel() });
}
