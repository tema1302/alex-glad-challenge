// Страховка от утечки секрета/URL/пути через network-error в error-event'ах SSE
// и в Response.json({error}). Вырезает Bearer-токены, URL, Windows-пути.
// server-only: используется только в Route Handlers / server-модулях (P2b, DRY).
import 'server-only';

export function safeMessage(m: string): string {
  return m
    .replace(/Bearer\s+\S+/gi, 'Bearer ***')
    // «Голый» ключ без Bearer — тела ошибок провайдеров иногда эхоят ключ сам по себе.
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, 'sk-***')
    // Authorization с любой схемой (Basic/Digest/кастомной) — глотаем до конца
    // строки: в значении после схемы идут креды (Basic base64, токены).
    .replace(/Authorization:\s*[^\r\n]*/gi, 'Authorization: ***')
    .replace(/https?:\/\/\S+/gi, '<url>')
    .replace(/\b[A-Za-z]:\\[^\s"']*/g, '<path>')
    // Абсолютные POSIX-пути: деплой на Linux, ENOENT/EACCES/стек-трейсы
    // приходят с /root/<repo>/.data/... — наружу их отдавать нельзя.
    // Ограничение по известным корням не режет обычные маршруты вида /api/x.
    .replace(
      /(?<![\w.])\/(?:root|home|usr|var|tmp|opt|etc|srv|mnt|media|proc|dev|app|workspace|data)\/[^\s"'`;)]*/g,
      '<path>',
    );
}
