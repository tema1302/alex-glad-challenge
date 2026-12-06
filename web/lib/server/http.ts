// Общие JSON-хелперы Route Handlers: единый error/ok envelope + no-store.
// `error` наружу — человекочитаемое, без секретов (значения чистятся вызывающим).
import { NextResponse, type NextRequest } from 'next/server';

const NO_STORE = { 'Cache-Control': 'no-store' };

// B6: единый кап JSON-тела до zod. Без него гигабайтное тело съедает память/CPU
// ещё до валидации. 64 KiB хватает всем текстовым формам; файлы идут multipart
// отдельным путём со своим лимитом.
export const DEFAULT_JSON_BODY_LIMIT = 64 * 1024;

export type CappedJsonResult =
  | { readonly ok: true; readonly data: unknown }
  | { readonly ok: false; readonly status: 400 | 413; readonly error: string };

export async function readCappedJson(
  req: NextRequest,
  maxBytes = DEFAULT_JSON_BODY_LIMIT,
): Promise<CappedJsonResult> {
  const declared = Number(req.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    return { ok: false, status: 413, error: 'request body too large' };
  }
  if (!req.body) return { ok: true, data: {} };

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let len = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (len + value.byteLength > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, status: 413, error: 'request body too large' };
      }
      chunks.push(value);
      len += value.byteLength;
    }
  } catch {
    return { ok: false, status: 400, error: 'invalid request body' };
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }

  const text = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
  if (text.trim().length === 0) return { ok: true, data: {} };
  try {
    return { ok: true, data: JSON.parse(text) };
  } catch {
    return { ok: false, status: 400, error: 'invalid JSON body' };
  }
}

export function jsonError(message: string, status: number): NextResponse {
  return NextResponse.json({ error: message }, { status, headers: NO_STORE });
}

export function jsonOk(data: Record<string, unknown>, status = 200): NextResponse {
  return NextResponse.json({ ok: true, ...data }, { status, headers: NO_STORE });
}
