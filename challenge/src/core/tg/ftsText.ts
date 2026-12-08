// Единый нормализатор текста для FTS: индекс и запрос должны видеть одно и то же.
// NFKC → lower → ё→е → пунктуация в пробел. Без него «ёлка» не находится по
// «елка», а «парковки» — по «парковка» (префикс работает только вперёд).

export function normalizeFtsText(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replaceAll('ё', 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}
