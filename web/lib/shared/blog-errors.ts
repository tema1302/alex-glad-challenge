// Человекочитаемые ошибки блог-расписания. Core бросает короткие английские
// RangeError (валидация — источник истины), граница/UI переводит известные
// случаи; неизвестное возвращаем как есть (safeMessage уже применён выше).

const RULES: ReadonlyArray<readonly [RegExp, (m: RegExpMatchArray) => string]> = [
  [/duplicate schedule slot:\s*(.+)/i, () => 'Такой слот уже есть: день и время повторяются'],
  [/duplicate one-off slot/i, () => 'Разовый пост на эту дату и время уже запланирован'],
  [/runDate must not be in the past/i, () => 'Дата уже прошла — выберите будущую'],
  [/topic must be at least 3 characters/i, () => 'Тема: минимум 3 символа'],
  [/too many schedule entries/i, () => 'В расписании не больше 14 слотов'],
  [/too many one-off posts/i, () => 'Слишком много запланированных разовых постов (максимум 14)'],
  [/one-off already started/i, () => 'Пост уже запускался — удалить его нельзя'],
  [/invalid timezone:\s*(.+)/i, (m) => `Неизвестная таймзона: ${m[1] ?? ''}`.trim()],
  [/invalid angle:\s*(.+)/i, (m) => `Неизвестный угол подачи: ${m[1] ?? ''}`.trim()],
  [/blog not found/i, () => 'Блог не найден'],
];

export function humanizeBlogError(message: string): string {
  for (const [re, fn] of RULES) {
    const match = message.match(re);
    if (match) return fn(match);
  }
  return message;
}
