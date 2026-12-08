// Резка текста по графемам, а не UTF-16 code units: иначе эмодзи ZWJ-семей
// теряют половину и Telegram отвечает 400. Кнопки дополнительно капятся по
// UTF-8 байтам (лимит inline-кнопки считает байты, не символы).

const segmenter = new Intl.Segmenter('ru', { granularity: 'grapheme' });
const encoder = new TextEncoder();

function graphemes(s: string): string[] {
  return [...segmenter.segment(s)].map((x) => x.segment);
}

/** Оставить max графем + многоточие (как прежний truncate: max видимых знаков). */
export function truncateGraphemes(s: string, max: number): string {
  const parts = graphemes(s);
  if (parts.length <= max) return s;
  return `${parts.slice(0, Math.max(0, max)).join('').trimEnd()}…`;
}

/** Срез по графемам с лимитом в UTF-16 code units (лимит Bot API 4096). */
export function sliceGraphemes(s: string, maxCodeUnits: number): string {
  if (s.length <= maxCodeUnits) return s;
  let out = '';
  for (const part of graphemes(s)) {
    if (out.length + part.length > maxCodeUnits) break;
    out += part;
  }
  return out;
}

/** Байтовый кап (UTF-8); многоточие входит в лимит. */
export function truncateBytes(s: string, maxBytes: number): string {
  if (encoder.encode(s).length <= maxBytes) return s;
  let out = '';
  for (const part of graphemes(s)) {
    if (encoder.encode(`${out}${part}…`).length > maxBytes) break;
    out += part;
  }
  return `${out.trimEnd()}…`;
}
