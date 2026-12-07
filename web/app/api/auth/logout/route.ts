// Route Handler: /api/auth/logout — снятие сессии админа (день 36).
// POST, не GET-линк: мутация состояния = POST (анти-CSRF-гигиена + канон web/).
// Cookie обнуляется (maxAge:0) — stateless-сессии в БД нет. B5: чистим и новое
// (`__Host-` в prod), и старое имя, иначе legacy-cookie продолжает жить.
import 'server-only';
import { NextResponse } from 'next/server';

import { SESSION_COOKIE, SESSION_COOKIE_LEGACY, isSecureCookieEnabled } from '../../../../lib/auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(): Promise<Response> {
  const res = NextResponse.json({ ok: true });
  for (const name of new Set([SESSION_COOKIE, SESSION_COOKIE_LEGACY])) {
    res.cookies.set(name, '', {
      maxAge: 0,
      httpOnly: true,
      sameSite: 'lax',
      secure: isSecureCookieEnabled(),
      path: '/',
    });
  }
  return res;
}
